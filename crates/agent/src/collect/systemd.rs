//! systemd unit state through `systemctl show` with fixed arguments and no shell.

use std::time::Duration;

use anyhow::Context;
use infrapilot_protocol::UnitStatus;

fn parse(output: &str) -> Vec<UnitStatus> {
    output
        .split("\n\n")
        .filter_map(|block| {
            let get = |key: &str| {
                block
                    .lines()
                    .find_map(|l| l.strip_prefix(key)?.strip_prefix('='))
                    .map(str::to_owned)
            };
            Some(UnitStatus {
                name: get("Id")?,
                active_state: get("ActiveState")?,
                sub_state: get("SubState").unwrap_or_default(),
                restarts: get("NRestarts").and_then(|v| v.parse().ok()).unwrap_or(0),
            })
        })
        .collect()
}

pub async fn collect(units: &[String]) -> anyhow::Result<Vec<UnitStatus>> {
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::process::Command::new("systemctl")
            .args(["show", "--property=Id,ActiveState,SubState,NRestarts", "--"])
            .args(units)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .context("systemctl did not answer")?
    .context("cannot run systemctl")?;
    anyhow::ensure!(
        output.status.success(),
        "systemctl failed: {}",
        output.status
    );
    Ok(parse(&String::from_utf8_lossy(&output.stdout)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_blocks() {
        let units = parse(
            "Id=a.service\nActiveState=active\nSubState=running\nNRestarts=2\n\nId=b.service\nActiveState=failed\nSubState=failed\n",
        );
        assert_eq!(units.len(), 2);
        assert_eq!(
            (units[0].restarts, units[1].active_state.as_str()),
            (2, "failed")
        );
    }
}
