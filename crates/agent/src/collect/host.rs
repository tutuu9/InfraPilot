//! Host metrics parsed from procfs.

use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    time::Instant,
};

use infrapilot_config::HostConfig;
use infrapilot_protocol::{HostInfo, Metric};

const SECTOR_BYTES: f64 = 512.0;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct CpuTimes {
    total: u64,
    idle: u64,
    iowait: u64,
    steal: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct DiskIo {
    read_sectors: u64,
    written_sectors: u64,
    busy_ms: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct NetIo {
    rx_bytes: u64,
    tx_bytes: u64,
    errors: u64,
}

struct Previous {
    at: Instant,
    cpu: CpuTimes,
    disks: HashMap<String, DiskIo>,
    net: HashMap<String, NetIo>,
}

pub struct HostCollector {
    config: HostConfig,
    previous: Option<Previous>,
}

pub struct HostSnapshot {
    pub info: HostInfo,
    pub metrics: Vec<Metric>,
    pub warnings: Vec<String>,
}

pub fn parse_cpu(stat: &str) -> Option<(CpuTimes, u32, i64)> {
    let line = stat.lines().find(|l| l.starts_with("cpu "))?;
    let v: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .filter_map(|f| f.parse().ok())
        .collect();
    let at = |i: usize| v.get(i).copied().unwrap_or(0);
    let times = CpuTimes {
        // guest time is already included in user time
        total: v.iter().take(8).sum(),
        idle: at(3),
        iowait: at(4),
        steal: at(7),
    };
    let count = stat
        .lines()
        .filter(|l| l.starts_with("cpu") && !l.starts_with("cpu "))
        .count() as u32;
    let boot = stat
        .lines()
        .find_map(|l| l.strip_prefix("btime ")?.trim().parse().ok())
        .unwrap_or(0);
    Some((times, count, boot))
}

fn cpu_metrics(before: &CpuTimes, now: &CpuTimes) -> Vec<Metric> {
    let total = now.total.saturating_sub(before.total);
    if total == 0 {
        return Vec::new();
    }
    let percent = |a: u64, b: u64| a.saturating_sub(b) as f64 / total as f64 * 100.0;
    let idle = percent(now.idle, before.idle);
    let iowait = percent(now.iowait, before.iowait);
    vec![
        Metric::new(
            "cpu.usage_percent",
            (100.0 - idle - iowait).clamp(0.0, 100.0),
        ),
        Metric::new("cpu.iowait_percent", iowait),
        Metric::new("cpu.steal_percent", percent(now.steal, before.steal)),
    ]
}

pub fn parse_meminfo(text: &str) -> BTreeMap<String, u64> {
    text.lines()
        .filter_map(|line| {
            let (key, rest) = line.split_once(':')?;
            let kib: u64 = rest.split_whitespace().next()?.parse().ok()?;
            Some((key.to_owned(), kib * 1024))
        })
        .collect()
}

fn memory_metrics(info: &BTreeMap<String, u64>) -> Vec<Metric> {
    let get = |key: &str| info.get(key).copied().unwrap_or(0) as f64;
    let (total, available) = (get("MemTotal"), get("MemAvailable"));
    let (swap_total, swap_free) = (get("SwapTotal"), get("SwapFree"));
    if total == 0.0 {
        return Vec::new();
    }
    let mut out = vec![
        Metric::new("mem.total_bytes", total),
        Metric::new("mem.available_bytes", available),
        Metric::new("mem.used_bytes", total - available),
        Metric::new("mem.used_percent", (total - available) / total * 100.0),
    ];
    if swap_total > 0.0 {
        out.push(Metric::new("swap.used_bytes", swap_total - swap_free));
        out.push(Metric::new(
            "swap.used_percent",
            (swap_total - swap_free) / swap_total * 100.0,
        ));
    }
    out
}

/// Whole physical or virtual disks; partitions and device-mapper targets would count I/O twice.
fn is_whole_disk(name: &str) -> bool {
    let letters_only = |prefix: &str| {
        name.strip_prefix(prefix)
            .is_some_and(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_lowercase()))
    };
    let nvme = name.starts_with("nvme") && name.contains('n') && !name[4..].contains('p');
    let mmc = name.starts_with("mmcblk") && !name[6..].contains('p');
    letters_only("sd") || letters_only("vd") || letters_only("xvd") || nvme || mmc
}

fn parse_diskstats(text: &str) -> HashMap<String, DiskIo> {
    text.lines()
        .filter_map(|line| {
            let f: Vec<&str> = line.split_whitespace().collect();
            let name = f.get(2).filter(|n| is_whole_disk(n))?;
            Some((
                (*name).to_owned(),
                DiskIo {
                    read_sectors: f.get(5)?.parse().ok()?,
                    written_sectors: f.get(9)?.parse().ok()?,
                    busy_ms: f.get(12)?.parse().ok()?,
                },
            ))
        })
        .collect()
}

fn is_physical_interface(name: &str) -> bool {
    const VIRTUAL: [&str; 9] = [
        "lo", "veth", "docker", "br-", "virbr", "cali", "flannel", "cni", "dummy",
    ];
    !VIRTUAL.iter().any(|prefix| name.starts_with(prefix))
}

fn parse_net_dev(text: &str, only: &[String]) -> HashMap<String, NetIo> {
    text.lines()
        .filter_map(|line| {
            let (name, rest) = line.split_once(':')?;
            let name = name.trim();
            let wanted = if only.is_empty() {
                is_physical_interface(name)
            } else {
                only.iter().any(|i| i == name)
            };
            let f: Vec<u64> = rest
                .split_whitespace()
                .filter_map(|v| v.parse().ok())
                .collect();
            (wanted && f.len() >= 11).then(|| {
                (
                    name.to_owned(),
                    NetIo {
                        rx_bytes: f[0],
                        tx_bytes: f[8],
                        errors: f[2] + f[10],
                    },
                )
            })
        })
        .collect()
}

fn parse_pretty_name(os_release: &str) -> Option<String> {
    os_release.lines().find_map(|l| {
        l.strip_prefix("PRETTY_NAME=")
            .map(|v| v.trim_matches('"').to_owned())
    })
}

/// A counter that went backwards means the device or the host restarted.
fn rate(now: u64, before: u64, seconds: f64) -> f64 {
    now.saturating_sub(before) as f64 / seconds
}

impl HostCollector {
    pub fn new(config: HostConfig) -> Self {
        Self {
            config,
            previous: None,
        }
    }

    fn proc_path(&self, relative: &str) -> PathBuf {
        self.config.proc_root.join(relative)
    }

    fn read(&self, relative: &str, warnings: &mut Vec<String>) -> String {
        read_file(&self.proc_path(relative), warnings)
    }

    pub fn collect(&mut self) -> HostSnapshot {
        let mut warnings = Vec::new();
        let now = Instant::now();
        let stat = self.read("stat", &mut warnings);
        let meminfo = parse_meminfo(&self.read("meminfo", &mut warnings));
        let loadavg = self.read("loadavg", &mut warnings);
        let uptime = self.read("uptime", &mut warnings);
        let disks = parse_diskstats(&self.read("diskstats", &mut warnings));
        // PID 1 lives in the host's network namespace even when the agent does not.
        let net_text = std::fs::read_to_string(self.proc_path("1/net/dev"))
            .unwrap_or_else(|_| self.read("net/dev", &mut warnings));
        let net = parse_net_dev(&net_text, &self.config.interfaces);

        let (cpu, cpu_count, boot_time) = parse_cpu(&stat).unwrap_or_default();
        let mut metrics = memory_metrics(&meminfo);

        let loads: Vec<f64> = loadavg
            .split_whitespace()
            .take(3)
            .filter_map(|v| v.parse().ok())
            .collect();
        if let [one, five, fifteen] = loads[..] {
            metrics.push(Metric::new("load.1m", one));
            metrics.push(Metric::new("load.5m", five));
            metrics.push(Metric::new("load.15m", fifteen));
            metrics.push(Metric::new(
                "load.per_core",
                five / f64::from(cpu_count.max(1)),
            ));
        }
        if let Some(seconds) = uptime
            .split_whitespace()
            .next()
            .and_then(|v| v.parse().ok())
        {
            metrics.push(Metric::new("uptime.seconds", seconds));
        }

        if let Some(before) = &self.previous {
            let seconds = now.duration_since(before.at).as_secs_f64().max(0.001);
            metrics.extend(cpu_metrics(&before.cpu, &cpu));
            for (name, io) in &disks {
                let Some(old) = before.disks.get(name) else {
                    continue;
                };
                let bytes = |now, old| rate(now, old, seconds) * SECTOR_BYTES;
                let metric = |n: &str, v| Metric::labelled(n, "device", name, v);
                metrics.push(metric(
                    "diskio.read_bytes_per_sec",
                    bytes(io.read_sectors, old.read_sectors),
                ));
                metrics.push(metric(
                    "diskio.write_bytes_per_sec",
                    bytes(io.written_sectors, old.written_sectors),
                ));
                metrics.push(metric(
                    "diskio.busy_percent",
                    (rate(io.busy_ms, old.busy_ms, seconds) / 10.0).min(100.0),
                ));
            }
            for (name, io) in &net {
                let Some(old) = before.net.get(name) else {
                    continue;
                };
                let metric = |n: &str, v| Metric::labelled(n, "interface", name, v);
                metrics.push(metric(
                    "net.rx_bytes_per_sec",
                    rate(io.rx_bytes, old.rx_bytes, seconds),
                ));
                metrics.push(metric(
                    "net.tx_bytes_per_sec",
                    rate(io.tx_bytes, old.tx_bytes, seconds),
                ));
                metrics.push(metric(
                    "net.errors_per_sec",
                    rate(io.errors, old.errors, seconds),
                ));
            }
        }
        for disk in &self.config.disks {
            match disk_usage(&disk.path) {
                Ok(usage) => metrics.extend(usage.metrics(&disk.name)),
                Err(e) => warnings.push(format!("disk {}: {e}", disk.name)),
            }
        }

        let trimmed = |path: &str| {
            std::fs::read_to_string(self.proc_path(path))
                .map(|s| s.trim().to_owned())
                .unwrap_or_default()
        };
        let info = HostInfo {
            hostname: self
                .config
                .hostname
                .clone()
                .unwrap_or_else(|| trimmed("sys/kernel/hostname")),
            os: std::fs::read_to_string(&self.config.os_release)
                .ok()
                .and_then(|s| parse_pretty_name(&s))
                .unwrap_or_else(|| "Linux".into()),
            kernel: trimmed("sys/kernel/osrelease"),
            arch: std::env::consts::ARCH.to_owned(),
            cpu_count,
            memory_bytes: meminfo.get("MemTotal").copied().unwrap_or(0),
            boot_time: boot_time * 1000,
        };
        self.previous = Some(Previous {
            at: now,
            cpu,
            disks,
            net,
        });
        HostSnapshot {
            info,
            metrics,
            warnings,
        }
    }
}

fn read_file(path: &Path, warnings: &mut Vec<String>) -> String {
    std::fs::read_to_string(path).unwrap_or_else(|e| {
        warnings.push(format!("{}: {e}", path.display()));
        String::new()
    })
}

#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskUsage {
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub used_percent: f64,
    pub inodes_used_percent: Option<f64>,
}

impl DiskUsage {
    /// Same arithmetic as `df`: space reserved for root counts as neither used nor available.
    #[cfg_attr(not(unix), allow(dead_code))]
    fn from_blocks(
        size: u64,
        total: u64,
        free: u64,
        available: u64,
        files: u64,
        files_free: u64,
    ) -> Self {
        let used = total.saturating_sub(free);
        let usable = used + available;
        let ratio = |a: u64, b: u64| a as f64 / b as f64 * 100.0;
        Self {
            total_bytes: total * size,
            free_bytes: available * size,
            used_percent: if usable == 0 {
                0.0
            } else {
                ratio(used, usable)
            },
            inodes_used_percent: (files > 0)
                .then(|| ratio(files.saturating_sub(files_free), files)),
        }
    }

    fn metrics(self, name: &str) -> Vec<Metric> {
        let metric = |n: &str, v| Metric::labelled(n, "mount", name, v);
        let mut out = vec![
            metric("disk.total_bytes", self.total_bytes as f64),
            metric("disk.free_bytes", self.free_bytes as f64),
            metric("disk.used_percent", self.used_percent),
        ];
        out.extend(
            self.inodes_used_percent
                .map(|v| metric("disk.inodes_used_percent", v)),
        );
        out
    }
}

#[cfg(unix)]
pub fn disk_usage(path: &Path) -> std::io::Result<DiskUsage> {
    let s = rustix::fs::statvfs(path)?;
    Ok(DiskUsage::from_blocks(
        s.f_frsize, s.f_blocks, s.f_bfree, s.f_bavail, s.f_files, s.f_ffree,
    ))
}

#[cfg(not(unix))]
pub fn disk_usage(_path: &Path) -> std::io::Result<DiskUsage> {
    Err(std::io::ErrorKind::Unsupported.into())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn value(metrics: &[Metric], name: &str) -> f64 {
        metrics.iter().find(|m| m.n == name).unwrap().v
    }

    #[test]
    fn cpu_usage_excludes_idle_and_iowait() {
        let (a, count, boot) =
            parse_cpu("cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1\ncpu1 1\nbtime 1700000000\n")
                .unwrap();
        let (b, ..) = parse_cpu("cpu  150 0 150 850 40 0 0 10 0 0\n").unwrap();
        assert_eq!((count, boot), (2, 1_700_000_000));
        let m = cpu_metrics(&a, &b);
        assert!((value(&m, "cpu.usage_percent") - 55.0).abs() < 0.01);
        assert!((value(&m, "cpu.iowait_percent") - 20.0).abs() < 0.01);
        assert!((value(&m, "cpu.steal_percent") - 5.0).abs() < 0.01);
    }

    #[test]
    fn memory_uses_available_not_free() {
        let info = parse_meminfo(
            "MemTotal: 1000 kB\nMemFree: 10 kB\nMemAvailable: 400 kB\nSwapTotal: 0 kB\n",
        );
        let m = memory_metrics(&info);
        assert_eq!(value(&m, "mem.used_percent"), 60.0);
        assert!(!m.iter().any(|m| m.n.starts_with("swap")));
    }

    #[test]
    fn partitions_and_virtual_interfaces_are_skipped() {
        let disks = parse_diskstats(
            "8 0 sda 1 0 10 0 1 0 20 0 0 5 0\n8 1 sda1 1 0 10 0 1 0 20 0 0 5 0\n259 0 nvme0n1 1 0 7 0 1 0 8 0 0 9 0\n\
             259 1 nvme0n1p1 1 0 7 0 1 0 8 0 0 9 0\n7 0 loop0 1 0 1 0 1 0 1 0 0 1 0\n",
        );
        let mut names: Vec<_> = disks.keys().cloned().collect();
        names.sort();
        assert_eq!(names, ["nvme0n1", "sda"]);
        assert_eq!(
            disks["sda"],
            DiskIo {
                read_sectors: 10,
                written_sectors: 20,
                busy_ms: 5
            }
        );

        let text = "Inter-|\n face |\n  eth0: 100 1 2 0 0 0 0 0 200 1 3 0 0 0 0 0\n    lo: 1 1 0 0 0 0 0 0 1 1 0 0 0 0 0 0\nveth1: 1 1 0 0 0 0 0 0 1 1 0 0 0 0 0 0\n";
        let net = parse_net_dev(text, &[]);
        assert_eq!(net.len(), 1);
        assert_eq!(
            net["eth0"],
            NetIo {
                rx_bytes: 100,
                tx_bytes: 200,
                errors: 5
            }
        );
        assert_eq!(parse_net_dev(text, &["lo".into()]).len(), 1);
    }

    #[test]
    fn disk_percentage_matches_df() {
        let usage = DiskUsage::from_blocks(4096, 1000, 300, 250, 100, 25);
        assert!((usage.used_percent - 700.0 / 950.0 * 100.0).abs() < 0.001);
        assert_eq!(usage.inodes_used_percent, Some(75.0));
    }

    #[test]
    fn unreadable_proc_is_a_warning_not_a_crash() {
        let mut c = HostCollector::new(HostConfig {
            proc_root: "/definitely/missing".into(),
            disks: vec![],
            ..HostConfig::default()
        });
        assert!(!c.collect().warnings.is_empty());
    }
}
