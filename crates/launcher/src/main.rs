//! Runs InfraPilot on a personal computer and connects servers to it over SSH.
//!
//! The control plane still never logs in anywhere. This program does, as the person who started it, with
//! their own SSH keys and only after they confirmed what will happen on the server.

mod api;
mod control;
mod remote;
mod tunnel;

use std::io::{BufRead, Write};

use anyhow::Context;

use crate::{api::Api, control::Control, remote::Connection, tunnel::Tunnel};

/// Asks a question; an empty answer gives `fallback`. The end of the input counts as leaving.
pub fn ask(question: &str, fallback: &str) -> anyhow::Result<String> {
    if fallback.is_empty() {
        print!("{question}: ");
    } else {
        print!("{question} [{fallback}]: ");
    }
    std::io::stdout().flush()?;
    let mut line = String::new();
    let read = std::io::stdin().lock().read_line(&mut line)?;
    anyhow::ensure!(read > 0, "no more input");
    let line = line.trim();
    Ok(if line.is_empty() { fallback } else { line }.to_owned())
}

pub fn confirm(question: &str) -> anyhow::Result<bool> {
    Ok(matches!(
        ask(&format!("{question} (yes/no)"), "no")?.as_str(),
        "y" | "yes"
    ))
}

fn main() {
    println!("InfraPilot {}\n", env!("CARGO_PKG_VERSION"));
    if let Err(error) = run() {
        println!("\nThis did not work: {error:#}");
        // Started with a double click, the window would close before anyone could read this.
        print!("\nPress Enter to close.");
        std::io::stdout().flush().ok();
        std::io::stdin().lock().read_line(&mut String::new()).ok();
        std::process::exit(1);
    }
}

fn run() -> anyhow::Result<()> {
    let control = Control::prepare()?;
    control.start()?;
    let _runner = control.start_runner();
    let mut api = Api::new(control.url());
    let mut tunnels: Vec<(Connection, Tunnel)> = remote::load(control.dir())?
        .into_iter()
        .map(|connection| {
            let tunnel = Tunnel::open(&connection.target, control.agent_port());
            (connection, tunnel)
        })
        .collect();
    control.open_browser();

    loop {
        println!("\n  Dashboard  {}", control.url());
        println!("  E-mail     {}", control::OWNER);
        println!(
            "  Password   {}",
            control.password().context("cannot read the password")?
        );
        println!(
            "             (the first one; it stays valid until you change it in the dashboard)"
        );
        if tunnels.is_empty() {
            println!("  Servers    none yet");
        }
        for (connection, tunnel) in &tunnels {
            println!("  Server     {}: {}", connection.target, tunnel.state());
        }
        println!(
            "\n  1  Open the dashboard\n  2  Connect a server over SSH\n  3  Remove the agent from a server\n  4  Refresh\n  0  Stop InfraPilot and quit"
        );
        let result = match ask("\nChoose", "4")?.as_str() {
            "1" => {
                control.open_browser();
                Ok(())
            }
            "2" => remote::connect(&control, &mut api, &mut tunnels),
            "3" => remote::remove(&control, &mut api, &mut tunnels),
            "0" => break,
            _ => Ok(()),
        };
        if let Err(error) = result {
            println!("\nThis did not work: {error:#}");
        }
    }
    drop(tunnels);
    println!("Stopping. Agents keep their data and send it next time.");
    control.stop()
}
