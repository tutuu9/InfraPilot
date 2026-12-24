//! Signed HTTPS requests to the control plane.

use std::{
    io::Write,
    sync::atomic::{AtomicI64, Ordering},
    time::Duration,
};

use anyhow::Context;
use flate2::{Compression, write::GzEncoder};
use infrapilot_config::ServerConfig;
use infrapilot_protocol::{
    HEADER_AGENT, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, signing::request_canonical,
};
use reqwest::{Method, Response};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::{clock::now_ms, collect::checks::http_client, identity::Identity};

#[derive(Debug, thiserror::Error)]
pub enum SendError {
    /// Worth retrying: network trouble, overload or a server restart.
    #[error("{message}")]
    Retry {
        message: String,
        after: Option<Duration>,
    },
    /// The control plane does not accept this agent (revoked key or unknown agent).
    #[error("control plane refused this agent: {0}")]
    Unauthorized(String),
    /// The request itself is unacceptable; sending it again will not help.
    #[error("control plane rejected the request ({status}): {message}")]
    Rejected { status: u16, message: String },
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ErrorReply {
    code: String,
    message: String,
    server_time: Option<i64>,
}

pub struct Transport {
    http: reqwest::Client,
    base: String,
    /// Server time minus local time, learned from a `clock_skew` refusal.
    clock_offset: AtomicI64,
}

pub fn gzip(bytes: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(bytes)?;
    encoder.finish()
}

fn nonce() -> anyhow::Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("no randomness: {e}"))?;
    Ok(hex::encode(bytes))
}

fn network(error: reqwest::Error) -> SendError {
    SendError::Retry {
        message: format!("{:#}", anyhow::Error::from(error)),
        after: None,
    }
}

fn internal(error: impl std::fmt::Display) -> SendError {
    SendError::Rejected {
        status: 0,
        message: error.to_string(),
    }
}

impl Transport {
    pub fn new(config: &ServerConfig) -> anyhow::Result<Self> {
        Ok(Self {
            // Longer than the 25 s command long-poll.
            http: http_client(config.ca_file.as_deref(), Duration::from_secs(40))
                .context("cannot create HTTP client")?,
            base: config.url.trim_end_matches('/').to_owned(),
            clock_offset: AtomicI64::new(0),
        })
    }

    /// Local time corrected towards the control plane's clock.
    pub fn server_now(&self) -> i64 {
        now_ms() + self.clock_offset.load(Ordering::Relaxed)
    }

    async fn read<T: DeserializeOwned>(&self, response: Response) -> Result<T, SendError> {
        let status = response.status().as_u16();
        if response.status().is_success() {
            return response.json().await.map_err(network);
        }
        let after = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok()?.parse().ok())
            .map(Duration::from_secs);
        let reply: ErrorReply = response.json().await.unwrap_or_default();
        Err(match (status, reply.code.as_str(), reply.server_time) {
            (401, "clock_skew", Some(server_time)) => {
                let offset = server_time - now_ms();
                self.clock_offset.store(offset, Ordering::Relaxed);
                SendError::Retry {
                    message: format!(
                        "clock differs from the server by {} s, corrected",
                        offset / 1000
                    ),
                    after: Some(Duration::ZERO),
                }
            }
            (401 | 403, ..) => SendError::Unauthorized(reply.message),
            (408 | 425 | 429 | 500.., ..) => SendError::Retry {
                message: format!("control plane answered {status}"),
                after,
            },
            _ => SendError::Rejected {
                status,
                message: reply.message,
            },
        })
    }

    /// Unsigned request, used only for enrollment.
    pub async fn post_plain<B: Serialize, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T, SendError> {
        let response = self
            .http
            .post(format!("{}{path}", self.base))
            .json(body)
            .send()
            .await
            .map_err(network)?;
        self.read(response).await
    }

    pub async fn request<T: DeserializeOwned>(
        &self,
        identity: &Identity,
        method: Method,
        path: &str,
        json_body: Option<Vec<u8>>,
    ) -> Result<T, SendError> {
        let body = match &json_body {
            Some(json) => gzip(json).map_err(internal)?,
            None => Vec::new(),
        };
        let timestamp = self.server_now();
        let nonce = nonce().map_err(internal)?;
        let canonical = request_canonical(
            method.as_str(),
            path,
            &identity.agent_id,
            timestamp,
            &nonce,
            &body,
        );
        let mut request = self
            .http
            .request(method, format!("{}{path}", self.base))
            .header(HEADER_AGENT, &identity.agent_id)
            .header(HEADER_TIMESTAMP, timestamp.to_string())
            .header(HEADER_NONCE, nonce)
            .header(HEADER_SIGNATURE, identity.keypair.sign_base64(&canonical));
        if json_body.is_some() {
            request = request
                .header("content-type", "application/vnd.infrapilot+gzip")
                .body(body);
        }
        self.read(request.send().await.map_err(network)?).await
    }
}

/// Exponential backoff with full jitter: 1 s, 2 s, 4 s ... capped at 60 s.
pub struct Backoff {
    attempt: u32,
}

impl Backoff {
    pub const fn new() -> Self {
        Self { attempt: 0 }
    }

    pub fn reset(&mut self) {
        self.attempt = 0;
    }

    fn ceiling(&self) -> u64 {
        1000_u64
            .saturating_mul(1 << self.attempt.min(6))
            .min(60_000)
    }

    pub fn next_delay(&mut self) -> Duration {
        let ceiling = self.ceiling();
        self.attempt = self.attempt.saturating_add(1);
        let mut bytes = [0; 8];
        getrandom::fill(&mut bytes).ok();
        // Never zero, so a permanently failing server is not hammered.
        Duration::from_millis(ceiling / 4 + u64::from_le_bytes(bytes) % (ceiling * 3 / 4 + 1))
    }
}

impl Default for Backoff {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_and_is_capped() {
        let mut b = Backoff::new();
        for expected in [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000] {
            assert_eq!(b.ceiling(), expected);
            let wait = b.next_delay().as_millis() as u64;
            assert!(
                (expected / 4..=expected).contains(&wait),
                "{wait} for {expected}"
            );
        }
        b.reset();
        assert_eq!(b.ceiling(), 1000);
    }
}
