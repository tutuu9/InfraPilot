fn main() {
    #[cfg(windows)]
    windows();
}

/// Lists the commands of the window. Without this list every window could call them; with it, only those that
/// `capabilities/main.json` names. The dashboard window shows a web page and gets none.
#[cfg(windows)]
fn windows() {
    let commands = tauri_build::AppManifest::new().commands(&[
        "overview",
        "details",
        "ssh_choices",
        "check_server",
        "trust_host",
        "add_server",
        "edit_server",
        "forget_server",
        "inspect_server",
        "install_agent",
        "update_agent",
        "remove_agent",
        "start_monitoring",
        "stop_monitoring",
        "sign_in",
        "open_dashboard",
        "open_terminal",
        "write_terminal",
        "ack_terminal",
        "resize_terminal",
        "close_terminal",
        "history",
        "remember_command",
        "forget_commands",
        "server_history",
        "hide_window",
        "quit",
    ]);
    if let Err(error) =
        tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
    {
        println!("cargo::error={error:#}");
    }
}
