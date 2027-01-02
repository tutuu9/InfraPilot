//! Collects, classifies, redacts and collapses log lines.

pub mod parse;
pub mod tail;

use std::collections::HashMap;

use infrapilot_config::{LogsConfig, MinLevel};
use infrapilot_protocol::{LogEntry, LogLevel, Metric};
use infrapilot_redact::Redactor;
use sha2::{Digest, Sha256};

const MAX_MESSAGE_BYTES: usize = 4096;

pub struct Source<'a> {
    pub name: &'a str,
    pub service: Option<&'a str>,
    pub min_level: MinLevel,
}

pub struct RawLine {
    pub ts: i64,
    pub text: String,
}

/// Accumulates one tick's worth of log entries within fixed limits.
pub struct LogBatch<'a> {
    redactor: &'a Redactor,
    max_lines: usize,
    max_bytes: usize,
    bytes: usize,
    dropped: usize,
    entries: Vec<LogEntry>,
    index: HashMap<String, usize>,
    errors: HashMap<String, u64>,
}

fn passes(level: LogLevel, min: MinLevel) -> bool {
    level
        >= match min {
            MinLevel::Info => LogLevel::Info,
            MinLevel::Warn => LogLevel::Warn,
            MinLevel::Error => LogLevel::Error,
        }
}

fn truncate(text: &mut String, max: usize) {
    if text.len() > max {
        let cut = (0..=max)
            .rev()
            .find(|i| text.is_char_boundary(*i))
            .unwrap_or(0);
        text.truncate(cut);
        text.push('…');
    }
}

/// Groups lines that differ only in numbers, ids and quoted values.
fn fingerprint(source: &str, message: &str) -> String {
    let normal = parse::normalise(message);
    let digest = Sha256::digest(format!("{source}\n{normal}"));
    hex::encode(digest)[..16].to_owned()
}

impl<'a> LogBatch<'a> {
    pub fn new(redactor: &'a Redactor, config: &LogsConfig) -> Self {
        Self {
            redactor,
            max_lines: config.max_lines_per_tick,
            max_bytes: config.max_bytes_per_tick,
            bytes: 0,
            dropped: 0,
            entries: Vec::new(),
            index: HashMap::new(),
            errors: HashMap::new(),
        }
    }

    pub fn add(&mut self, source: &Source<'_>, lines: Vec<RawLine>) {
        self.errors.entry(source.name.to_owned()).or_default();
        for group in parse::join_continuations(lines) {
            let parsed = parse::parse(&group.text);
            if parsed.level >= LogLevel::Error {
                *self.errors.entry(source.name.to_owned()).or_default() += 1;
            }
            if passes(parsed.level, source.min_level) {
                self.push(source, group.ts, parsed);
            }
        }
    }

    fn push(&mut self, source: &Source<'_>, ts: i64, parsed: parse::Parsed) {
        // Cut first so that a huge line cannot make redaction slow, with room to keep whole tokens.
        let mut message = parsed.message;
        truncate(&mut message, MAX_MESSAGE_BYTES * 2);
        let mut message = self.redactor.redact(&parse::strip_control(&message));
        truncate(&mut message, MAX_MESSAGE_BYTES);

        let key = fingerprint(source.name, &message);
        if let Some(entry) = self.index.get(&key).and_then(|i| self.entries.get_mut(*i)) {
            entry.count = entry.count.saturating_add(1);
            entry.ts = ts;
            return;
        }
        if self.entries.len() >= self.max_lines || self.bytes + message.len() > self.max_bytes {
            self.dropped += 1;
            return;
        }
        self.bytes += message.len();
        self.index.insert(key.clone(), self.entries.len());
        self.entries.push(LogEntry {
            ts,
            source: source.name.to_owned(),
            service: source.service.map(str::to_owned),
            level: parsed.level,
            message,
            fingerprint: key,
            count: 1,
        });
    }

    pub fn finish(self) -> (Vec<LogEntry>, Vec<Metric>, Option<String>) {
        let metrics = self
            .errors
            .iter()
            .map(|(source, n)| Metric::labelled("logs.errors", "source", source, *n as f64))
            .collect();
        let warning = (self.dropped > 0)
            .then(|| format!("log limit reached, {} distinct lines dropped", self.dropped));
        (self.entries, metrics, warning)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    const SOURCE: Source<'static> = Source {
        name: "api",
        service: Some("feloza"),
        min_level: MinLevel::Warn,
    };

    fn lines(texts: &[&str]) -> Vec<RawLine> {
        texts
            .iter()
            .zip(1..)
            .map(|(t, ts)| RawLine {
                ts,
                text: (*t).to_owned(),
            })
            .collect()
    }

    fn run(config: &LogsConfig, texts: &[&str]) -> (Vec<LogEntry>, Vec<Metric>, Option<String>) {
        let redactor = Redactor::new(b"s", &[]).unwrap();
        let mut batch = LogBatch::new(&redactor, config);
        batch.add(&SOURCE, lines(texts));
        batch.finish()
    }

    #[test]
    fn repeated_lines_collapse_and_info_is_skipped() {
        let (entries, metrics, warning) = run(
            &LogsConfig::default(),
            &[
                "INFO started",
                "ERROR timeout after 31 ms for job 17",
                "ERROR timeout after 9 ms for job 18",
                "WARN slow",
            ],
        );
        assert_eq!(entries.len(), 2);
        assert_eq!(
            (entries[0].count, entries[0].level, entries[0].ts),
            (2, LogLevel::Error, 3)
        );
        assert_eq!(metrics[0].v, 2.0);
        assert!(warning.is_none());
    }

    #[test]
    fn a_flood_is_bounded_but_still_counted() {
        let texts: Vec<String> = (0..500_u32)
            .map(|i| {
                format!(
                    "ERROR {}",
                    char::from_u32('a' as u32 + i % 26)
                        .unwrap()
                        .to_string()
                        .repeat(i as usize / 26 + 1)
                )
            })
            .collect();
        let config = LogsConfig {
            max_lines_per_tick: 10,
            ..LogsConfig::default()
        };
        let (entries, metrics, warning) = run(
            &config,
            &texts.iter().map(String::as_str).collect::<Vec<_>>(),
        );
        assert_eq!(entries.len(), 10);
        assert_eq!(metrics[0].v, 500.0);
        assert!(warning.unwrap().contains("490"));
    }

    #[test]
    fn secrets_are_gone_before_anything_is_stored() {
        let (entries, ..) = run(
            &LogsConfig::default(),
            &["ERROR login password=hunter2 from a@b.io"],
        );
        assert!(!entries[0].message.contains("hunter2") && !entries[0].message.contains("a@b.io"));
    }
}
