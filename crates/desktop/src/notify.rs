//! Notifications of Windows. Their text comes from servers and is only ever set as text.

use std::{fs, path::Path};

use anyhow::Context;
use tauri_winrt_notification::Toast;
use windows_registry::CURRENT_USER;

use crate::alerts::Note;

const ICON: &[u8] = include_bytes!("../icons/icon.png");

/// Tells Windows the name and the icon to show. Without an installer nobody else does.
pub fn register(app: &str, folder: &Path) -> anyhow::Result<()> {
    let icon = folder.join("icon.png");
    fs::write(&icon, ICON).with_context(|| format!("cannot write {}", icon.display()))?;
    let key = CURRENT_USER.create(format!(r"SOFTWARE\Classes\AppUserModelId\{app}"))?;
    key.set_string("DisplayName", "InfraPilot")?;
    key.set_hstring("IconUri", &icon.as_path().into())?;
    Ok(())
}

pub fn show(app: &str, note: &Note, clicked: impl Fn() + Send + 'static) -> anyhow::Result<()> {
    Toast::new(app)
        .title(&note.title)
        .text1(&note.text)
        .on_activated(move |_| {
            clicked();
            Ok(())
        })
        .show()?;
    Ok(())
}
