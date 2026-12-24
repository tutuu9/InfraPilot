//! Read-only looks at processes, sockets and directories for diagnostics.

use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    time::{Duration, Instant},
};

use anyhow::Context;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Sort {
    Cpu,
    Memory,
}

/// Only the short kernel name: full command lines often contain secrets.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Process {
    pub pid: u32,
    pub name: String,
    pub state: String,
    pub cpu_percent: f64,
    pub memory_bytes: u64,
}

struct Sample {
    name: String,
    state: String,
    ticks: u64,
    rss_pages: u64,
}

fn parse_stat(text: &str) -> Option<Sample> {
    // The name is in parentheses and may itself contain spaces and parentheses.
    let (head, tail) = text.rsplit_once(')')?;
    let name = head.split_once('(')?.1.to_owned();
    let f: Vec<&str> = tail.split_whitespace().collect();
    Some(Sample {
        name,
        state: (*f.first()?).to_owned(),
        ticks: f.get(11)?.parse::<u64>().ok()? + f.get(12)?.parse::<u64>().ok()?,
        rss_pages: f.get(21)?.parse().ok()?,
    })
}

fn sample(proc_root: &Path) -> anyhow::Result<HashMap<u32, Sample>> {
    Ok(std::fs::read_dir(proc_root)
        .with_context(|| format!("cannot read {}", proc_root.display()))?
        .flatten()
        .filter_map(|entry| {
            let pid = entry.file_name().to_str()?.parse().ok()?;
            let stat = std::fs::read_to_string(entry.path().join("stat")).ok()?;
            Some((pid, parse_stat(&stat)?))
        })
        .collect())
}

#[cfg(unix)]
fn units() -> (f64, u64) {
    (
        rustix::param::clock_ticks_per_second() as f64,
        rustix::param::page_size() as u64,
    )
}

#[cfg(not(unix))]
fn units() -> (f64, u64) {
    (100.0, 4096)
}

pub fn top(proc_root: &Path, sort: Sort, limit: usize) -> anyhow::Result<Vec<Process>> {
    let (ticks_per_second, page_size) = units();
    let before = sample(proc_root)?;
    let started = Instant::now();
    std::thread::sleep(Duration::from_millis(500));
    let after = sample(proc_root)?;
    let seconds = started.elapsed().as_secs_f64();

    let mut list: Vec<Process> = after
        .into_iter()
        .map(|(pid, now)| {
            let used = before
                .get(&pid)
                .map_or(0, |b| now.ticks.saturating_sub(b.ticks));
            Process {
                pid,
                name: now.name,
                state: now.state,
                cpu_percent: used as f64 / ticks_per_second / seconds * 100.0,
                memory_bytes: now.rss_pages * page_size,
            }
        })
        .collect();
    match sort {
        Sort::Cpu => list.sort_by(|a, b| b.cpu_percent.total_cmp(&a.cpu_percent)),
        Sort::Memory => list.sort_by_key(|p| std::cmp::Reverse(p.memory_bytes)),
    }
    list.truncate(limit);
    Ok(list)
}

pub fn socket_states(proc_root: &Path) -> anyhow::Result<BTreeMap<&'static str, u64>> {
    const STATES: [&str; 11] = [
        "established",
        "syn_sent",
        "syn_recv",
        "fin_wait1",
        "fin_wait2",
        "time_wait",
        "close",
        "close_wait",
        "last_ack",
        "listen",
        "closing",
    ];
    let mut counts = BTreeMap::new();
    let mut readable = false;
    for file in ["tcp", "tcp6"] {
        let text = std::fs::read_to_string(proc_root.join("1/net").join(file))
            .or_else(|_| std::fs::read_to_string(proc_root.join("net").join(file)));
        let Ok(text) = text else { continue };
        readable = true;
        for line in text.lines().skip(1) {
            let state = line
                .split_whitespace()
                .nth(3)
                .and_then(|s| usize::from_str_radix(s, 16).ok())
                .and_then(|i| STATES.get(i.checked_sub(1)?));
            if let Some(state) = state {
                *counts.entry(*state).or_default() += 1;
            }
        }
    }
    anyhow::ensure!(readable, "cannot read socket tables");
    Ok(counts)
}

#[derive(Debug, Serialize)]
pub struct DirectoryEntry {
    pub name: String,
    pub bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryReport {
    pub total_bytes: u64,
    /// The scan stopped at its limit, so sizes are lower bounds.
    pub truncated: bool,
    pub entries: Vec<DirectoryEntry>,
}

pub fn directory_sizes(root: &Path) -> anyhow::Result<DirectoryReport> {
    const MAX_ENTRIES: u32 = 200_000;
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut visited = 0;
    let mut truncated = false;
    let mut entries = Vec::new();

    for child in std::fs::read_dir(root)
        .context("cannot read directory")?
        .flatten()
    {
        let mut bytes = 0;
        let mut stack = vec![child.path()];
        while let Some(path) = stack.pop() {
            visited += 1;
            if visited > MAX_ENTRIES || Instant::now() > deadline {
                truncated = true;
                break;
            }
            // Never follows symlinks, so the scan cannot leave the configured directory.
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.is_dir() {
                stack.extend(
                    std::fs::read_dir(&path)
                        .into_iter()
                        .flatten()
                        .flatten()
                        .map(|e| e.path()),
                );
            } else if meta.is_file() {
                bytes += meta.len();
            }
        }
        entries.push(DirectoryEntry {
            name: child.file_name().to_string_lossy().into_owned(),
            bytes,
        });
    }
    entries.sort_by_key(|e| std::cmp::Reverse(e.bytes));
    let total_bytes = entries.iter().map(|e| e.bytes).sum();
    entries.truncate(20);
    Ok(DirectoryReport {
        total_bytes,
        truncated,
        entries,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn process_names_with_parentheses_parse() {
        let s = parse_stat("12 (a (b) c) S 1 1 1 0 -1 4 1 1 1 1 7 5 0 0 20 0 1 0 99 1000 42 0")
            .unwrap();
        assert_eq!((s.name.as_str(), s.ticks, s.rss_pages), ("a (b) c", 12, 42));
    }

    #[test]
    fn directory_sizes_are_summed_per_child() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("a/deep")).unwrap();
        std::fs::write(dir.path().join("a/deep/f"), [0; 300]).unwrap();
        std::fs::write(dir.path().join("b"), [0; 100]).unwrap();
        let report = directory_sizes(dir.path()).unwrap();
        assert_eq!((report.total_bytes, report.truncated), (400, false));
        assert_eq!(
            (report.entries[0].name.as_str(), report.entries[0].bytes),
            ("a", 300)
        );
    }

    #[test]
    fn socket_table_is_counted_by_state() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("1/net")).unwrap();
        std::fs::write(
            dir.path().join("1/net/tcp"),
            "sl local rem st\n0: a b 0A x\n1: a b 01 x\n2: a b 01 x\n",
        )
        .unwrap();
        let counts = socket_states(dir.path()).unwrap();
        assert_eq!((counts["listen"], counts["established"]), (1, 2));
    }
}
