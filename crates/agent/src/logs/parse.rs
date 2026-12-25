use std::sync::LazyLock;

use infrapilot_protocol::LogLevel;
use regex::Regex;
use serde_json::Value;

use super::RawLine;

#[allow(clippy::expect_used)] // Constant patterns covered by tests.
fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("constant pattern")
}

static LEVEL: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"(?i)\b(fatal|panic|critical|crit|emerg|alert|error|err|warning|warn|notice|info|debug|trace)\b",
    )
});
static ACCESS_LOG_STATUS: LazyLock<Regex> =
    LazyLock::new(|| re(r#"HTTP/[0-9.]+"\s+([1-5]\d\d)\b"#));
static ANSI: LazyLock<Regex> = LazyLock::new(|| re(r"\x1b\[[0-9;?]*[A-Za-z]"));
static VARIABLE: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r#"<(?:email|ip):[0-9a-f]+>|"[^"]*"|'[^']*'|\b[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}\b|\b(?:0x)?[0-9a-fA-F]*\d[0-9a-fA-F]*\b|\d+"#,
    )
});

pub struct Parsed {
    pub level: LogLevel,
    pub message: String,
}

fn level_from_word(word: &str) -> LogLevel {
    match word.to_ascii_lowercase().as_str() {
        "fatal" | "panic" | "critical" | "crit" | "emerg" | "alert" => LogLevel::Fatal,
        "error" | "err" => LogLevel::Error,
        "warning" | "warn" => LogLevel::Warn,
        "debug" | "trace" => LogLevel::Debug,
        _ => LogLevel::Info,
    }
}

/// pino and bunyan use 10 to 60.
fn level_from_number(n: i64) -> LogLevel {
    match n {
        60.. => LogLevel::Fatal,
        50..60 => LogLevel::Error,
        40..50 => LogLevel::Warn,
        30..40 => LogLevel::Info,
        _ => LogLevel::Debug,
    }
}

fn parse_json(line: &str) -> Option<Parsed> {
    let Value::Object(map) = serde_json::from_str(line).ok()? else {
        return None;
    };
    let first = |keys: &[&str]| keys.iter().find_map(|k| map.get(*k));
    let level = match first(&["level", "severity", "lvl"])? {
        Value::String(s) => level_from_word(s),
        Value::Number(n) => level_from_number(n.as_i64()?),
        _ => return None,
    };
    let mut message = match first(&["msg", "message"]) {
        Some(Value::String(s)) => s.clone(),
        _ => line.to_owned(),
    };
    let error = first(&["err", "error", "exception"]).and_then(|e| match e {
        Value::String(s) => Some(s.as_str()),
        Value::Object(o) => o.get("message").and_then(Value::as_str),
        _ => None,
    });
    if let Some(error) = error.filter(|e| !message.contains(e)) {
        message.push_str(": ");
        message.push_str(error);
    }
    Some(Parsed { level, message })
}

pub fn parse(raw: &str) -> Parsed {
    let line = ANSI.replace_all(raw.trim(), "");
    if line.starts_with('{')
        && let Some(parsed) = parse_json(&line)
    {
        return parsed;
    }
    let level = if let Some(status) = ACCESS_LOG_STATUS.captures(&line) {
        if status[1].starts_with('5') {
            LogLevel::Error
        } else {
            LogLevel::Info
        }
    } else {
        // Levels stand near the start; a later "error" is usually part of the sentence.
        let end = (0..=line.len().min(96))
            .rev()
            .find(|i| line.is_char_boundary(*i))
            .unwrap_or(0);
        LEVEL
            .find(&line[..end])
            .map_or(LogLevel::Info, |m| level_from_word(m.as_str()))
    };
    Parsed {
        level,
        message: line.into_owned(),
    }
}

/// Attaches stack-trace lines to the message they belong to.
pub fn join_continuations(lines: Vec<RawLine>) -> Vec<RawLine> {
    let mut out: Vec<RawLine> = Vec::new();
    for line in lines {
        let continues = line.text.starts_with([' ', '\t']) || line.text.starts_with("Caused by:");
        match out.last_mut() {
            Some(previous) if continues => {
                if previous.text.len() < super::MAX_MESSAGE_BYTES {
                    previous.text.push('\n');
                    previous.text.push_str(line.text.trim_end());
                }
            }
            _ if line.text.trim().is_empty() => {}
            _ => out.push(line),
        }
    }
    out
}

/// Terminal escapes, bidirectional overrides and other invisible characters have no place in a report.
pub fn strip_control(text: &str) -> String {
    text.chars()
        .filter(|c| {
            matches!(c, '\n' | '\t')
                || !(c.is_control()
                    || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}'))
        })
        .collect()
}

pub fn normalise(message: &str) -> String {
    let first_line = message.lines().next().unwrap_or_default();
    VARIABLE.replace_all(first_line, "#").into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn levels() {
        for (line, level) in [
            ("2026-01-01 ERROR db: refused", LogLevel::Error),
            ("[warn] low memory", LogLevel::Warn),
            (
                "2026-01-01 10:00:00 UTC [12] FATAL:  too many connections",
                LogLevel::Fatal,
            ),
            (r#"{"level":50,"msg":"boom"}"#, LogLevel::Error),
            (r#"{"severity":"warning","message":"hm"}"#, LogLevel::Warn),
            (
                r#"1.2.3.4 - - [x] "GET / HTTP/1.1" 502 12"#,
                LogLevel::Error,
            ),
            (
                r#"1.2.3.4 - - [x] "GET /error HTTP/1.1" 200 12"#,
                LogLevel::Info,
            ),
            ("\u{1b}[31merror\u{1b}[0m red", LogLevel::Error),
            ("plain line", LogLevel::Info),
        ] {
            assert_eq!(parse(line).level, level, "{line}");
        }
    }

    #[test]
    fn json_error_is_appended() {
        let parsed = parse(r#"{"level":"error","msg":"query failed","err":{"message":"timeout"}}"#);
        assert_eq!(parsed.message, "query failed: timeout");
    }

    #[test]
    fn stack_trace_stays_together() {
        let raw = [
            "Error: boom",
            "    at a (x.js:1)",
            "    at b (x.js:2)",
            "next",
        ];
        let lines = raw
            .iter()
            .map(|t| RawLine {
                ts: 0,
                text: (*t).into(),
            })
            .collect();
        let joined = join_continuations(lines);
        assert_eq!(joined.len(), 2);
        assert!(joined[0].text.contains("at b"));
    }

    #[test]
    fn normalisation_ignores_variable_parts() {
        assert_eq!(
            normalise("job 17 failed for \"anna\" at 10.0.0.1"),
            normalise("job 9 failed for \"bob\" at 10.0.0.77")
        );
        assert_ne!(normalise("job failed"), normalise("mail failed"));
    }

    #[test]
    fn invisible_characters_are_removed() {
        assert_eq!(strip_control("a\u{202e}b\u{0}c\u{e0041}\n"), "abc\n");
    }
}
