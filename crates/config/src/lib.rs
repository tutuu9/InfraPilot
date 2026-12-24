//! The local TOML file read by both the agent and docker-guard.
//!
//! Everything the agent may look at or act on is declared here, on the monitored host. The control plane
//! has no way to extend it.

use std::{collections::BTreeMap, collections::BTreeSet, path::Path, path::PathBuf};

use serde::Deserialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("cannot read {path}: {source}")]
    Read {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("invalid configuration: {0}")]
    Parse(#[from] toml::de::Error),
    #[error("invalid configuration: {0}")]
    Invalid(String),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub server: ServerConfig,
    #[serde(default)]
    pub agent: AgentConfig,
    #[serde(default)]
    pub buffer: BufferConfig,
    #[serde(default)]
    pub host: HostConfig,
    #[serde(default)]
    pub docker: DockerConfig,
    #[serde(default)]
    pub systemd: SystemdConfig,
    #[serde(default)]
    pub checks: Vec<CheckConfig>,
    #[serde(default)]
    pub backups: Vec<BackupConfig>,
    #[serde(default)]
    pub logs: LogsConfig,
    #[serde(default)]
    pub diagnostics: DiagnosticsConfig,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerConfig {
    pub url: String,
    /// Extra PEM certificate authority for a control plane with a private certificate.
    pub ca_file: Option<PathBuf>,
    #[serde(default)]
    pub allow_insecure_http: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct AgentConfig {
    pub state_dir: PathBuf,
    pub interval_seconds: u64,
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            state_dir: "/var/lib/infrapilot".into(),
            interval_seconds: 15,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct BufferConfig {
    pub max_megabytes: u64,
    pub max_age_hours: u64,
}

impl Default for BufferConfig {
    fn default() -> Self {
        Self {
            max_megabytes: 200,
            max_age_hours: 168,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct HostConfig {
    pub enabled: bool,
    pub proc_root: PathBuf,
    /// Shown instead of the kernel's hostname, which inside a container is the container id.
    pub hostname: Option<String>,
    /// The host's os-release file, when the agent runs in a container.
    pub os_release: PathBuf,
    pub disks: Vec<DiskConfig>,
    /// Interface allowlist. Empty means every physical-looking interface.
    pub interfaces: Vec<String>,
}

impl Default for HostConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            proc_root: "/proc".into(),
            hostname: None,
            os_release: "/etc/os-release".into(),
            disks: vec![DiskConfig {
                name: "/".into(),
                path: "/".into(),
            }],
            interfaces: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DiskConfig {
    pub name: String,
    /// Any path on the filesystem; only its `statvfs` numbers are read.
    pub path: PathBuf,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct DockerConfig {
    pub enabled: bool,
    pub guard_socket: PathBuf,
    pub docker_socket: PathBuf,
    /// Compose projects the guard reveals.
    pub projects: Vec<String>,
    /// Individual containers the guard reveals, by name or `project/service`.
    pub containers: Vec<String>,
    /// Reveal every container on the host.
    pub all: bool,
    /// Permitted verbs per container name or `project/service`. Empty means read-only.
    pub actions: BTreeMap<String, Vec<Verb>>,
    pub allow_image_prune: bool,
    pub prune_min_age_hours: u64,
}

impl Default for DockerConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            guard_socket: "/run/infrapilot/guard.sock".into(),
            docker_socket: "/var/run/docker.sock".into(),
            projects: Vec::new(),
            containers: Vec::new(),
            all: false,
            actions: BTreeMap::new(),
            allow_image_prune: false,
            prune_min_age_hours: 168,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Verb {
    Restart,
    Start,
    Stop,
}

impl Verb {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Restart => "restart",
            Self::Start => "start",
            Self::Stop => "stop",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "restart" => Some(Self::Restart),
            "start" => Some(Self::Start),
            "stop" => Some(Self::Stop),
            _ => None,
        }
    }
}

impl DockerConfig {
    /// Whether `container` is named by its own name or as `project/service` in `list`.
    fn listed(list: &[String], container: &str, project: Option<&str>, svc: Option<&str>) -> bool {
        list.iter()
            .any(|entry| names_container(entry, container, project, svc))
    }

    pub fn is_visible(&self, name: &str, project: Option<&str>, service: Option<&str>) -> bool {
        self.all
            || project.is_some_and(|p| self.projects.iter().any(|allowed| allowed == p))
            || Self::listed(&self.containers, name, project, service)
    }

    pub fn allowed_verbs(
        &self,
        name: &str,
        project: Option<&str>,
        service: Option<&str>,
    ) -> BTreeSet<Verb> {
        self.actions
            .iter()
            .filter(|(entry, _)| names_container(entry, name, project, service))
            .flat_map(|(_, verbs)| verbs.iter().copied())
            .collect()
    }
}

/// Matches a config entry that is either a container name or `project/service`.
pub fn names_container(
    entry: &str,
    name: &str,
    project: Option<&str>,
    service: Option<&str>,
) -> bool {
    if entry == name {
        return true;
    }
    match (entry.split_once('/'), project, service) {
        (Some((p, s)), Some(project), Some(service)) => p == project && s == service,
        _ => false,
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct SystemdConfig {
    pub units: Vec<String>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CheckKind {
    Http,
    Tcp,
    Tls,
    Postgres,
}

impl CheckKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Tcp => "tcp",
            Self::Tls => "tls",
            Self::Postgres => "postgres",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CheckConfig {
    pub id: String,
    pub kind: CheckKind,
    pub service: Option<String>,
    /// `http` only.
    pub url: Option<String>,
    /// `host:port` for `tcp`, `tls` and `postgres`.
    pub address: Option<String>,
    /// `tls` only: name to request and validate. Defaults to the host part of `address`.
    pub server_name: Option<String>,
    /// `http` only. Empty means any 2xx or 3xx.
    #[serde(default)]
    pub expect_status: Vec<u16>,
    /// `http` only.
    pub expect_body: Option<String>,
    /// `tcp` only: text the server must send first, for example `220` for SMTP.
    pub expect_banner: Option<String>,
    pub ca_file: Option<PathBuf>,
    pub interval_seconds: Option<u64>,
    #[serde(default = "default_timeout")]
    pub timeout_seconds: u64,
}

const fn default_timeout() -> u64 {
    10
}

impl CheckConfig {
    pub fn interval(&self) -> u64 {
        self.interval_seconds.unwrap_or(match self.kind {
            CheckKind::Tls => 3600,
            _ => 30,
        })
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackupConfig {
    pub id: String,
    /// Glob; the newest match is the latest backup.
    pub pattern: Option<String>,
    /// JSON written by the backup job: `{"finished_at": "...", "ok": true, "size_bytes": 1}`.
    pub status_file: Option<PathBuf>,
    pub max_age_hours: f64,
    #[serde(default)]
    pub min_size_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct LogsConfig {
    pub files: Vec<LogFileConfig>,
    pub containers: Vec<LogContainerConfig>,
    pub max_lines_per_tick: usize,
    pub max_bytes_per_tick: usize,
    /// Additional regular expressions whose matches are replaced by `[redacted]`.
    pub redact_extra: Vec<String>,
}

impl Default for LogsConfig {
    fn default() -> Self {
        Self {
            files: Vec::new(),
            containers: Vec::new(),
            max_lines_per_tick: 200,
            max_bytes_per_tick: 65_536,
            redact_extra: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MinLevel {
    Info,
    #[default]
    Warn,
    Error,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LogFileConfig {
    pub id: String,
    pub path: PathBuf,
    pub service: Option<String>,
    #[serde(default)]
    pub min_level: MinLevel,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LogContainerConfig {
    /// Container name or `project/service`.
    pub container: String,
    #[serde(default)]
    pub min_level: MinLevel,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct DiagnosticsConfig {
    pub enabled: bool,
    pub directories: Vec<DirectoryConfig>,
}

impl Default for DiagnosticsConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            directories: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DirectoryConfig {
    pub id: String,
    pub path: PathBuf,
}

impl Config {
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let raw = std::fs::read_to_string(path).map_err(|source| ConfigError::Read {
            path: path.to_owned(),
            source,
        })?;
        Self::parse(&raw)
    }

    pub fn parse(raw: &str) -> Result<Self, ConfigError> {
        let config: Self = toml::from_str(raw)?;
        config.validate()?;
        Ok(config)
    }

    fn validate(&self) -> Result<(), ConfigError> {
        let url =
            url::Url::parse(&self.server.url).map_err(|e| invalid(format!("server.url: {e}")))?;
        match url.scheme() {
            "https" => {}
            "http" if self.server.allow_insecure_http => {}
            "http" => {
                return Err(invalid(
                    "server.url must use https (set server.allow_insecure_http only for a local demo)",
                ));
            }
            other => return Err(invalid(format!("server.url: unsupported scheme {other}"))),
        }
        if !(5..=300).contains(&self.agent.interval_seconds) {
            return Err(invalid("agent.interval_seconds must be between 5 and 300"));
        }
        if self.buffer.max_megabytes == 0 || self.buffer.max_age_hours == 0 {
            return Err(invalid("buffer limits must be greater than zero"));
        }

        unique_ids("checks", self.checks.iter().map(|c| c.id.as_str()))?;
        unique_ids("backups", self.backups.iter().map(|b| b.id.as_str()))?;
        unique_ids("logs.files", self.logs.files.iter().map(|f| f.id.as_str()))?;
        unique_ids(
            "diagnostics.directories",
            self.diagnostics.directories.iter().map(|d| d.id.as_str()),
        )?;

        self.checks.iter().try_for_each(validate_check)?;
        for backup in &self.backups {
            if backup.pattern.is_some() == backup.status_file.is_some() {
                return Err(invalid(format!(
                    "backup {}: set exactly one of pattern and status_file",
                    backup.id
                )));
            }
            if !(backup.max_age_hours.is_finite() && backup.max_age_hours > 0.0) {
                return Err(invalid(format!(
                    "backup {}: max_age_hours must be positive",
                    backup.id
                )));
            }
        }
        for unit in &self.systemd.units {
            // The name is an argv element of `systemctl`; a leading dash would be read as an option.
            let safe = !unit.starts_with('-')
                && unit
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || ".-_@:\\".contains(c));
            if unit.is_empty() || !safe {
                return Err(invalid(format!(
                    "systemd.units: invalid unit name {unit:?}"
                )));
            }
        }
        for pattern in &self.logs.redact_extra {
            regex::Regex::new(pattern).map_err(|e| invalid(format!("logs.redact_extra: {e}")))?;
        }
        Ok(())
    }
}

fn invalid(message: impl Into<String>) -> ConfigError {
    ConfigError::Invalid(message.into())
}

fn unique_ids<'a>(section: &str, ids: impl Iterator<Item = &'a str>) -> Result<(), ConfigError> {
    let mut seen = BTreeSet::new();
    for id in ids {
        let valid = !id.is_empty()
            && id.len() <= 64
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
        if !valid {
            return Err(invalid(format!(
                "{section}: id {id:?} must be 1-64 letters, digits, dots, dashes or underscores"
            )));
        }
        if !seen.insert(id) {
            return Err(invalid(format!("{section}: duplicate id {id:?}")));
        }
    }
    Ok(())
}

fn validate_check(check: &CheckConfig) -> Result<(), ConfigError> {
    let fail = |message: &str| Err(invalid(format!("check {}: {message}", check.id)));
    if !(1..=60).contains(&check.timeout_seconds) {
        return fail("timeout_seconds must be between 1 and 60");
    }
    if check.interval() < 10 {
        return fail("interval_seconds must be at least 10");
    }
    match check.kind {
        CheckKind::Http => match check.url.as_deref().map(url::Url::parse) {
            Some(Ok(url)) if matches!(url.scheme(), "http" | "https") => Ok(()),
            Some(_) => fail("url must be a valid http or https address"),
            None => fail("url is required"),
        },
        CheckKind::Tcp | CheckKind::Tls | CheckKind::Postgres => {
            let valid = check
                .address
                .as_deref()
                .and_then(|a| a.rsplit_once(':'))
                .is_some_and(|(host, port)| !host.is_empty() && port.parse::<u16>().is_ok());
            if valid {
                Ok(())
            } else {
                fail("address must be host:port")
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    const MINIMAL: &str = "[server]\nurl = \"https://monitor.example.com\"\n";

    fn error(raw: &str) -> String {
        Config::parse(raw).unwrap_err().to_string()
    }

    #[test]
    fn minimal_config_is_read_only() {
        let config = Config::parse(MINIMAL).unwrap();
        assert_eq!(config.agent.interval_seconds, 15);
        assert!(!config.docker.enabled);
        assert!(config.docker.actions.is_empty());
        assert!(!config.docker.allow_image_prune);
    }

    #[test]
    fn plain_http_needs_an_explicit_opt_in() {
        assert!(error("[server]\nurl = \"http://x\"\n").contains("https"));
        Config::parse("[server]\nurl = \"http://x\"\nallow_insecure_http = true\n").unwrap();
    }

    #[test]
    fn typos_are_rejected() {
        assert!(error(&format!("{MINIMAL}[docker]\nallow_image_prnue = true\n")).contains("prnue"));
    }

    #[test]
    fn unknown_verbs_are_rejected() {
        let raw = format!("{MINIMAL}[docker.actions]\napi = [\"exec\"]\n");
        assert!(error(&raw).contains("exec"));
    }

    #[test]
    fn unit_names_cannot_become_options() {
        let raw = format!("{MINIMAL}[systemd]\nunits = [\"--host=evil\"]\n");
        assert!(error(&raw).contains("invalid unit name"));
    }

    #[test]
    fn check_fields_are_validated() {
        let raw =
            format!("{MINIMAL}[[checks]]\nid = \"a\"\nkind = \"tcp\"\naddress = \"nohost\"\n");
        assert!(error(&raw).contains("host:port"));
        let raw =
            format!("{MINIMAL}[[checks]]\nid = \"a\"\nkind = \"http\"\nurl = \"file:///etc\"\n");
        assert!(error(&raw).contains("http or https"));
    }

    #[test]
    fn duplicate_ids_are_rejected() {
        let check = "[[checks]]\nid = \"a\"\nkind = \"tcp\"\naddress = \"h:1\"\n";
        assert!(error(&format!("{MINIMAL}{check}{check}")).contains("duplicate"));
    }

    #[test]
    fn visibility_and_verbs_match_names_and_services() {
        let raw = format!(
            "{MINIMAL}[docker]\nenabled = true\nprojects = [\"feloza\"]\ncontainers = [\"mail/stalwart\"]\n\
             [docker.actions]\n\"feloza/api\" = [\"restart\"]\nworker = [\"stop\", \"start\"]\n"
        );
        let docker = Config::parse(&raw).unwrap().docker;
        assert!(docker.is_visible("feloza-api-1", Some("feloza"), Some("api")));
        assert!(docker.is_visible("stalwart", Some("mail"), Some("stalwart")));
        assert!(!docker.is_visible("other", Some("mail"), Some("other")));
        assert!(!docker.is_visible("feloza", None, None));
        assert_eq!(
            docker.allowed_verbs("feloza-api-1", Some("feloza"), Some("api")),
            BTreeSet::from([Verb::Restart])
        );
        assert!(
            docker
                .allowed_verbs("feloza-db-1", Some("feloza"), Some("db"))
                .is_empty()
        );
    }
}
