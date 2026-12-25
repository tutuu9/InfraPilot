use std::path::PathBuf;

use clap::Parser;

#[derive(Parser)]
#[command(
    version,
    about = "Restricted gateway between the InfraPilot agent and docker.sock"
)]
struct Args {
    #[arg(
        long,
        env = "INFRAPILOT_CONFIG",
        default_value = "/etc/infrapilot/agent.toml"
    )]
    config: PathBuf,
    /// Exit successfully if a running guard answers on its socket.
    #[arg(long)]
    healthcheck: bool,
    /// Group id that may use the guard socket.
    #[arg(long, env = "INFRAPILOT_GUARD_GID")]
    socket_gid: Option<u32>,
}

#[cfg(unix)]
#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    use infrapilot_docker_guard::{api::Guard, server};
    use std::sync::Arc;

    tracing_subscriber::fmt().json().init();
    let args = Args::parse();
    let config = infrapilot_config::Config::load(&args.config)?;
    let socket = &config.docker.guard_socket;

    if args.healthcheck {
        let request = infrapilot_udshttp::UdsRequest::get("/v1/health");
        let response = infrapilot_udshttp::send(socket, request).await?;
        anyhow::ensure!(response.status == 200, "guard answered {}", response.status);
        return Ok(());
    }
    anyhow::ensure!(
        config.docker.enabled,
        "docker.enabled is false; nothing to guard"
    );

    let listener = server::bind(socket)?;
    if let Some(gid) = args.socket_gid {
        std::os::unix::fs::chown(socket, None, Some(gid))?;
    }
    tracing::info!(socket = %socket.display(), "docker-guard is ready");
    let guard = Arc::new(Guard::new(&config));
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        () = server::serve(listener, guard) => {}
        _ = tokio::signal::ctrl_c() => {}
        _ = terminate.recv() => {}
    }
    std::fs::remove_file(socket).ok();
    Ok(())
}

#[cfg(not(unix))]
fn main() {
    let _ = Args::parse();
    eprintln!("docker-guard runs on Linux only");
    std::process::exit(1);
}
