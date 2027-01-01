// Without this Windows opens a console next to the window.
#![windows_subsystem = "windows"]

#[cfg(windows)]
fn main() -> anyhow::Result<()> {
    infrapilot_desktop::app::run()
}

#[cfg(not(windows))]
fn main() {
    eprintln!(
        "InfraPilot for the desktop runs on Windows. The control plane itself runs anywhere: see docs/DEPLOYMENT.md."
    );
    std::process::exit(1);
}
