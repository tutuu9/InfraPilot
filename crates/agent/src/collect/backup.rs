//! Backup freshness: either the newest file matching a glob or a status file written by the backup job.

use std::time::UNIX_EPOCH;

use anyhow::Context;
use infrapilot_config::BackupConfig;
use infrapilot_protocol::BackupStatus;
use serde::Deserialize;

use crate::clock::rfc3339_ms;

#[derive(Deserialize)]
struct StatusFile {
    finished_at: String,
    ok: bool,
    size_bytes: Option<u64>,
}

struct Found {
    at: i64,
    size: Option<u64>,
    reported_ok: bool,
}

fn newest_file(pattern: &str) -> anyhow::Result<Option<Found>> {
    let mut newest: Option<Found> = None;
    for path in glob::glob(pattern).context("invalid pattern")?.flatten() {
        let Ok(meta) = path.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as i64);
        if newest.as_ref().is_none_or(|n| modified > n.at) {
            newest = Some(Found {
                at: modified,
                size: Some(meta.len()),
                reported_ok: true,
            });
        }
    }
    Ok(newest)
}

fn find(config: &BackupConfig) -> anyhow::Result<Option<Found>> {
    if let Some(pattern) = &config.pattern {
        return newest_file(pattern);
    }
    let Some(path) = &config.status_file else {
        return Ok(None);
    };
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).context("cannot read status file"),
    };
    let status: StatusFile = serde_json::from_str(&raw).context("invalid status file")?;
    Ok(Some(Found {
        at: rfc3339_ms(&status.finished_at).context("finished_at is not RFC 3339")?,
        size: status.size_bytes,
        reported_ok: status.ok,
    }))
}

pub fn check(config: &BackupConfig, now_ms: i64) -> BackupStatus {
    let max_age_seconds = (config.max_age_hours * 3600.0) as u64;
    let (ok, message, found) = match find(config) {
        Err(e) => (false, format!("{e:#}"), None),
        Ok(None) => (false, "no backup found".to_owned(), None),
        Ok(Some(f)) => {
            let age = (now_ms - f.at).max(0) as u64 / 1000;
            let small = f.size.is_some_and(|s| s < config.min_size_bytes);
            let (ok, message) = if !f.reported_ok {
                (false, "the last backup job reported a failure".to_owned())
            } else if age > max_age_seconds {
                (
                    false,
                    format!(
                        "last backup is {:.1} h old, limit is {:.1} h",
                        age as f64 / 3600.0,
                        config.max_age_hours
                    ),
                )
            } else if small {
                (
                    false,
                    format!(
                        "last backup is {} bytes, expected at least {}",
                        f.size.unwrap_or(0),
                        config.min_size_bytes
                    ),
                )
            } else {
                (
                    true,
                    format!("last backup is {:.1} h old", age as f64 / 3600.0),
                )
            };
            (ok, message, Some(f))
        }
    };
    BackupStatus {
        id: config.id.clone(),
        ts: now_ms,
        ok,
        last_at: found.as_ref().map(|f| f.at),
        size_bytes: found.and_then(|f| f.size),
        max_age_seconds,
        message,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::clock::now_ms;

    fn config(pattern: Option<String>, status_file: Option<std::path::PathBuf>) -> BackupConfig {
        BackupConfig {
            id: "pg".into(),
            pattern,
            status_file,
            max_age_hours: 1.0,
            min_size_bytes: 4,
        }
    }

    #[test]
    fn newest_file_decides() {
        let dir = tempfile::tempdir().unwrap();
        let c = config(Some(dir.path().join("*.dump").display().to_string()), None);
        assert_eq!(check(&c, now_ms()).message, "no backup found");

        std::fs::write(dir.path().join("a.dump"), "data").unwrap();
        assert!(check(&c, now_ms()).ok);
        let late = check(&c, now_ms() + 2 * 3_600_000);
        assert!(
            !late.ok && late.message.contains("2.0 h old"),
            "{}",
            late.message
        );
    }

    #[test]
    fn suspiciously_small_backup_fails() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.dump"), "x").unwrap();
        let c = config(Some(dir.path().join("*.dump").display().to_string()), None);
        assert!(!check(&c, now_ms()).ok);
    }

    #[test]
    fn status_file_reports_failure() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.json");
        let c = config(None, Some(path.clone()));
        let now = rfc3339_ms("2026-01-01T00:30:00Z").unwrap();
        std::fs::write(
            &path,
            r#"{"finished_at":"2026-01-01T00:00:00Z","ok":true,"size_bytes":10}"#,
        )
        .unwrap();
        assert!(check(&c, now).ok);
        std::fs::write(
            &path,
            r#"{"finished_at":"2026-01-01T00:00:00Z","ok":false}"#,
        )
        .unwrap();
        assert!(!check(&c, now).ok);
        std::fs::write(&path, "garbage").unwrap();
        assert!(check(&c, now).message.contains("invalid status file"));
    }
}
