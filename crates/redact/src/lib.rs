//! Removes secrets and personal data from text. The agent uses it before a log line is buffered or sent, the
//! desktop program to keep commands with secrets out of the history.
//!
//! The rules are mirrored in `packages/contracts/src/redact.ts`; both run the same fixture file.

use std::{borrow::Cow, net::IpAddr, sync::LazyLock};

use regex::{Captures, Regex};
use sha2::{Digest, Sha256};

#[allow(clippy::expect_used)] // Patterns are constants covered by tests.
fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("constant pattern")
}

static PRIVATE_KEY: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|\z)")
});
static AUTH_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r#"(?i)\b(authorization["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|digest|token)\s+)?[^\s"',;]+"#,
    )
});
static BEARER: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}"));
static COOKIE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+"));
static JWT: LazyLock<Regex> =
    LazyLock::new(|| re(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*"));
static URL_CREDENTIALS: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b([a-zA-Z][a-zA-Z0-9+.-]*://)[^\s/@:]*:[^\s/@]+@"));
static QUOTED_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r#"(?i)(["'](?:[a-z0-9_.-]*[_.-])?(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|session(?:[_-]?id)?)["']\s*:\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,}\]]+)"#,
    )
});
static SECRET_PAIR: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r#"(?i)\b((?:[a-z0-9]+[_.-])*(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|session(?:[_-]?id)?)\s*[=:]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&]+)"#,
    )
});
static KNOWN_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,})",
    )
});
static TELEGRAM_TOKEN: LazyLock<Regex> = LazyLock::new(|| re(r"\d{8,10}:[A-Za-z0-9_-]{30,}"));
static EMAIL: LazyLock<Regex> =
    LazyLock::new(|| re(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+"));
static CARD: LazyLock<Regex> = LazyLock::new(|| re(r"\b\d(?:[ -]?\d){12,18}\b"));
static PHONE: LazyLock<Regex> = LazyLock::new(|| re(r"\+\d{10,15}\b"));
static IPV4: LazyLock<Regex> = LazyLock::new(|| re(r"\b\d{1,3}(?:\.\d{1,3}){3}\b"));
static IPV6: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?:%[a-z0-9]+)?"));
static OPAQUE: LazyLock<Regex> = LazyLock::new(|| re(r"\b[A-Za-z0-9_+=-]{32,}"));
static UUID: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"));

/// Whether there is a secret in the text. Addresses of people and machines are none.
pub fn has_secret(text: &str) -> bool {
    let patterns = [
        &PRIVATE_KEY,
        &COOKIE,
        &JWT,
        &AUTH_HEADER,
        &BEARER,
        &URL_CREDENTIALS,
        &QUOTED_SECRET,
        &SECRET_PAIR,
        &KNOWN_TOKEN,
        &TELEGRAM_TOKEN,
    ];
    patterns.iter().any(|pattern| pattern.is_match(text))
        || OPAQUE.find_iter(text).any(|m| is_opaque_token(m.as_str()))
}

pub struct Redactor {
    /// Keeps pseudonyms stable on one server and unlinkable across servers.
    salt: Vec<u8>,
    extra: Vec<Regex>,
}

impl Redactor {
    pub fn new(salt: &[u8], extra: &[String]) -> Result<Self, regex::Error> {
        Ok(Self {
            salt: salt.to_vec(),
            extra: extra
                .iter()
                .map(|p| Regex::new(p))
                .collect::<Result<_, _>>()?,
        })
    }

    fn pseudonym(&self, kind: &str, value: &str) -> String {
        let mut hash = Sha256::new();
        hash.update(&self.salt);
        hash.update(value.to_lowercase().as_bytes());
        format!("<{kind}:{}>", &hex::encode(hash.finalize())[..8])
    }

    pub fn redact(&self, input: &str) -> String {
        let mut text = Cow::Borrowed(input);
        for pattern in &self.extra {
            replace(&mut text, pattern, |_| "[redacted]".into());
        }
        replace(&mut text, &PRIVATE_KEY, |_| "[private-key]".into());
        replace(&mut text, &COOKIE, |c| format!("{}[secret]", &c[1]));
        replace(&mut text, &JWT, |_| "[jwt]".into());
        replace(&mut text, &AUTH_HEADER, |c| format!("{}[secret]", &c[1]));
        replace(&mut text, &BEARER, |c| format!("{}[secret]", &c[1]));
        replace(&mut text, &URL_CREDENTIALS, |c| {
            format!("{}[secret]@", &c[1])
        });
        replace(&mut text, &QUOTED_SECRET, |c| {
            format!("{}\"[secret]\"", &c[1])
        });
        replace(&mut text, &SECRET_PAIR, |c| format!("{}[secret]", &c[1]));
        replace(&mut text, &KNOWN_TOKEN, |_| "[token]".into());
        replace(&mut text, &TELEGRAM_TOKEN, |_| "[token]".into());
        replace(&mut text, &EMAIL, |c| self.pseudonym("email", &c[0]));
        replace(&mut text, &CARD, |c| {
            if luhn(&c[0]) {
                "[card]".into()
            } else {
                c[0].to_owned()
            }
        });
        replace(&mut text, &PHONE, |_| "[phone]".into());
        replace(&mut text, &IPV4, |c| self.address(&c[0]));
        replace(&mut text, &IPV6, |c| self.address(&c[0]));
        replace(&mut text, &OPAQUE, |c| {
            if is_opaque_token(&c[0]) {
                "[token]".into()
            } else {
                c[0].to_owned()
            }
        });
        text.into_owned()
    }

    fn address(&self, raw: &str) -> String {
        let bare = raw.split('%').next().unwrap_or(raw);
        match bare.parse::<IpAddr>() {
            Ok(ip) if !is_internal(&ip) => self.pseudonym("ip", bare),
            _ => raw.to_owned(),
        }
    }
}

fn replace(text: &mut Cow<'_, str>, pattern: &Regex, with: impl Fn(&Captures<'_>) -> String) {
    if let Cow::Owned(new) = pattern.replace_all(text, with) {
        *text = Cow::Owned(new);
    }
}

/// Internal addresses identify a machine, not a person, and are essential for diagnosis.
fn is_internal(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

fn luhn(candidate: &str) -> bool {
    let digits: Vec<u32> = candidate.chars().filter_map(|c| c.to_digit(10)).collect();
    let sum: u32 = digits
        .iter()
        .rev()
        .enumerate()
        .map(|(i, d)| match (i % 2, d * 2) {
            (0, _) => *d,
            (_, doubled) if doubled > 9 => doubled - 9,
            (_, doubled) => doubled,
        })
        .sum();
    (13..=19).contains(&digits.len()) && sum.is_multiple_of(10)
}

/// Long mixed strings are almost always keys or hashes; long words and UUIDs are not.
fn is_opaque_token(candidate: &str) -> bool {
    let has_digit = candidate.bytes().any(|b| b.is_ascii_digit());
    let has_letter = candidate.bytes().any(|b| b.is_ascii_alphabetic());
    has_digit && has_letter && !UUID.is_match(candidate) && !looks_like_words(candidate)
}

/// `feloza-guest-app-web-production-replica-2` is a name: every part is short.
fn looks_like_words(candidate: &str) -> bool {
    candidate.contains(['-', '_']) && candidate.split(['-', '_']).all(|part| part.len() <= 12)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn redactor() -> Redactor {
        Redactor::new(b"test", &[]).unwrap()
    }

    #[test]
    fn shared_fixture() {
        let raw = include_str!("../../../packages/contracts/fixtures/redaction.json");
        let fixture: serde_json::Value = serde_json::from_str(raw).unwrap();
        let mut failures = Vec::new();
        for case in fixture["cases"].as_array().unwrap() {
            let output = redactor().redact(case["input"].as_str().unwrap());
            let list = |key: &str| case[key].as_array().unwrap().clone();
            let leaked = list("absent")
                .iter()
                .any(|s| output.contains(s.as_str().unwrap()));
            let lost = list("present")
                .iter()
                .any(|s| !output.contains(s.as_str().unwrap()));
            if leaked || lost {
                failures.push(format!("{}: {output}", case["name"]));
            }
        }
        assert!(failures.is_empty(), "\n{}", failures.join("\n"));
    }

    #[test]
    fn a_secret_is_told_apart_from_an_address() {
        // Put together here, so that the search for secrets in this repository does not find it.
        let token = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
        for secret in [
            "password=x",
            "https://me:pw@example.com/a",
            token.as_str(),
            "0123456789abcdef0123456789abcdef",
        ] {
            assert!(has_secret(secret), "{secret}");
        }
        for harmless in ["ssh me@example.com", "ping 203.0.113.9", "docker ps -a"] {
            assert!(!has_secret(harmless), "{harmless}");
        }
    }

    #[test]
    fn redacting_twice_changes_nothing() {
        let once = redactor().redact("user a@b.io from 203.0.113.9 password=x token: y");
        assert_eq!(redactor().redact(&once), once);
    }

    #[test]
    fn pseudonyms_correlate_on_one_server_only() {
        let a = redactor().redact("from 203.0.113.9");
        assert_eq!(a, redactor().redact("from 203.0.113.9"));
        let other = Redactor::new(b"other", &[]).unwrap();
        assert_ne!(a, other.redact("from 203.0.113.9"));
    }

    #[test]
    fn extra_patterns_apply() {
        let r = Redactor::new(b"s", &["room-\\d+".into()]).unwrap();
        assert_eq!(r.redact("guest in room-214"), "guest in [redacted]");
    }
}
