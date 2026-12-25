use std::{io::Write, path::PathBuf};

use anyhow::Context;
use clap::{Args, Parser, Subcommand};
use infrapilot_agent::{
    buffer::Buffer,
    clock::now_ms,
    identity,
    runtime::{self, STATE_LAST_TICK, State},
    transport::Transport,
};
use infrapilot_config::Config;
use infrapilot_protocol::{EnrollRequest, EnrollResponse, Keypair};
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(version, about = "InfraPilot collector agent")]
struct Cli {
    #[arg(
        long,
        global = true,
        env = "INFRAPILOT_CONFIG",
        default_value = "/etc/infrapilot/agent.toml"
    )]
    config: PathBuf,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Collect and send data. Enrolls first if a token is given and no identity exists.
    Run(EnrollArgs),
    /// Register this server with a one-time token, from a file or typed in.
    Enroll(EnrollArgs),
    /// Validate the configuration file and exit.
    CheckConfig,
    /// Exit successfully if the agent collected data recently.
    Healthcheck,
}

#[derive(Args)]
struct EnrollArgs {
    /// File with the one-time token, so that it does not appear in the process list.
    #[arg(long, env = "INFRAPILOT_ENROLL_TOKEN_FILE")]
    token_file: Option<PathBuf>,
}

/// Asks for the token when there is no file, so that it never has to touch the disk.
fn read_token(args: &EnrollArgs) -> anyhow::Result<String> {
    let text = match &args.token_file {
        Some(path) => std::fs::read_to_string(path)
            .with_context(|| format!("cannot read {}", path.display()))?,
        None => {
            eprint!("One-time token: ");
            std::io::stderr().flush()?;
            let mut line = String::new();
            std::io::stdin().read_line(&mut line)?;
            line
        }
    };
    Ok(text.trim().to_owned())
}

async fn enroll(config: &Config, transport: &Transport, args: &EnrollArgs) -> anyhow::Result<()> {
    let token = read_token(args)?;
    anyhow::ensure!(!token.is_empty(), "no token was given");
    let seed = identity::generate_seed()?;
    let hostname = config.host.hostname.clone().unwrap_or_else(|| {
        std::fs::read_to_string("/proc/sys/kernel/hostname")
            .map(|s| s.trim().to_owned())
            .unwrap_or_default()
    });
    let request = EnrollRequest {
        token,
        public_key: Keypair::from_seed(seed).public_key_base64(),
        agent_version: env!("CARGO_PKG_VERSION").to_owned(),
        hostname,
    };
    let response: EnrollResponse = transport.post_plain("/agent/v1/enroll", &request).await?;
    std::fs::create_dir_all(&config.agent.state_dir)?;
    identity::save(&config.agent.state_dir, &seed, &response)?;
    tracing::info!(
        agent = response.agent_id,
        server = response.server_id,
        "enrolled"
    );
    Ok(())
}

fn healthcheck(config: &Config) -> anyhow::Result<()> {
    let path = config.agent.state_dir.join("buffer.db");
    anyhow::ensure!(path.exists(), "the agent has not started yet");
    let buffer = Buffer::open(&path, 1, 1)?;
    let last: i64 = buffer
        .get_state(STATE_LAST_TICK)?
        .and_then(|v| v.parse().ok())
        .context("no data collected yet")?;
    let age = (now_ms() - last) / 1000;
    let limit = config.agent.interval_seconds as i64 * 4;
    anyhow::ensure!(age <= limit, "last collection was {age} s ago");
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();
    // Fails only if a provider is already installed, which is just as good.
    rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .ok();

    let cli = Cli::parse();
    let config = Config::load(&cli.config)?;
    match cli.command {
        Command::CheckConfig => println!("configuration is valid"),
        Command::Healthcheck => healthcheck(&config)?,
        Command::Enroll(args) => enroll(&config, &Transport::new(&config.server)?, &args).await?,
        Command::Run(args) => {
            let transport = Transport::new(&config.server)?;
            let state_dir = config.agent.state_dir.clone();
            if identity::load(&state_dir)?.is_none() {
                // A service has nobody to ask.
                anyhow::ensure!(
                    args.token_file.is_some(),
                    "this server is not enrolled; run \"infrapilot-agent enroll\" first"
                );
                enroll(&config, &transport, &args).await?;
            }
            let identity =
                identity::load(&state_dir)?.context("enrollment did not produce an identity")?;
            runtime::run(State::new(config)?, transport, identity).await?;
        }
    }
    Ok(())
}
