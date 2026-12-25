//! Endpoint checks. Targets come from the local configuration only.

use std::time::{Duration, Instant};

use anyhow::Context;
use infrapilot_config::{CheckConfig, CheckKind};
use infrapilot_protocol::{CheckResult, TlsInfo};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

use crate::{clock::now_ms, collect::tls};

const MAX_BODY_BYTES: usize = 64 * 1024;
/// PostgreSQL `SSLRequest`: length 8, code 80877103.
const POSTGRES_SSL_REQUEST: [u8; 8] = [0, 0, 0, 8, 4, 210, 22, 47];

#[derive(Default)]
struct Finding {
    ok: bool,
    message: String,
    status_code: Option<u16>,
    tls: Option<TlsInfo>,
}

impl Finding {
    fn new(ok: bool, message: impl Into<String>) -> Self {
        Self {
            ok,
            message: message.into(),
            ..Self::default()
        }
    }
}

/// The target as shown in the dashboard: no credentials, query or fragment.
pub fn display_target(check: &CheckConfig) -> String {
    let Some(url) = check.url.as_deref().and_then(|u| url::Url::parse(u).ok()) else {
        return check.address.clone().unwrap_or_default();
    };
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    format!(
        "{}://{}{port}{}",
        url.scheme(),
        url.host_str().unwrap_or_default(),
        url.path()
    )
}

pub fn http_client(
    ca_file: Option<&std::path::Path>,
    timeout: Duration,
) -> anyhow::Result<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("InfraPilot-Agent/", env!("CARGO_PKG_VERSION")));
    if let Some(path) = ca_file {
        let pem = std::fs::read(path).with_context(|| format!("cannot read {}", path.display()))?;
        builder = builder.tls_certs_merge(reqwest::Certificate::from_pem_bundle(&pem)?);
    }
    Ok(builder.build()?)
}

async fn http(check: &CheckConfig, client: &reqwest::Client) -> anyhow::Result<Finding> {
    let url = check.url.as_deref().context("url is missing")?;
    let mut response = client.get(url).send().await.map_err(without_url)?;
    let status = response.status().as_u16();
    let expected = if check.expect_status.is_empty() {
        (200..400).contains(&status)
    } else {
        check.expect_status.contains(&status)
    };
    let mut finding = Finding::new(expected, format!("HTTP {status}"));
    finding.status_code = Some(status);
    if let (true, Some(text)) = (expected, &check.expect_body) {
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(without_url)? {
            body.extend_from_slice(&chunk);
            if body.len() >= MAX_BODY_BYTES {
                break;
            }
        }
        if !String::from_utf8_lossy(&body).contains(text.as_str()) {
            finding.ok = false;
            finding.message = format!("HTTP {status}, but the expected text is missing");
        }
    }
    Ok(finding)
}

/// reqwest puts the full URL, including a secret query string, into its errors.
fn without_url(error: reqwest::Error) -> anyhow::Error {
    if error.is_timeout() {
        return anyhow::anyhow!("timed out");
    }
    let kind = if error.is_connect() {
        "cannot connect"
    } else {
        "request failed"
    };
    let error = error.without_url();
    let source = std::error::Error::source(&error)
        .map(|s| format!(": {s}"))
        .unwrap_or_default();
    anyhow::anyhow!("{kind}{source}")
}

async fn tcp(check: &CheckConfig, address: &str) -> anyhow::Result<Finding> {
    let mut stream = TcpStream::connect(address)
        .await
        .context("cannot connect")?;
    let Some(expected) = &check.expect_banner else {
        return Ok(Finding::new(true, "port is open"));
    };
    let mut buffer = [0; 512];
    let read = stream.read(&mut buffer).await.context("no banner")?;
    let banner = String::from_utf8_lossy(&buffer[..read]);
    Ok(if banner.starts_with(expected.as_str()) {
        Finding::new(true, "banner received")
    } else {
        Finding::new(false, "unexpected banner")
    })
}

async fn postgres(address: &str) -> anyhow::Result<Finding> {
    let mut stream = TcpStream::connect(address)
        .await
        .context("cannot connect")?;
    stream.write_all(&POSTGRES_SSL_REQUEST).await?;
    let mut answer = [0];
    stream.read_exact(&mut answer).await.context("no answer")?;
    Ok(match answer[0] {
        b'S' => Finding::new(true, "accepting connections, TLS available"),
        b'N' => Finding::new(true, "accepting connections"),
        _ => Finding::new(false, "unexpected answer, probably not PostgreSQL"),
    })
}

async fn tls_certificate(check: &CheckConfig, address: &str) -> anyhow::Result<Finding> {
    let host = address.rsplit_once(':').map_or(address, |(h, _)| h);
    let name = check.server_name.as_deref().unwrap_or(host);
    let inspection = tls::inspect(address, name, check.ca_file.as_deref()).await?;
    let days = inspection.info.days_left;
    let mut finding = match inspection.error {
        Some(error) => Finding::new(false, format!("certificate is not trusted: {error}")),
        None => Finding::new(
            days > 0.0,
            format!("certificate is valid for {days:.1} more days"),
        ),
    };
    finding.tls = Some(inspection.info);
    Ok(finding)
}

pub async fn run(check: &CheckConfig, client: &reqwest::Client) -> CheckResult {
    let started = Instant::now();
    let address = check.address.as_deref().unwrap_or_default();
    let work = async {
        match check.kind {
            CheckKind::Http => http(check, client).await,
            CheckKind::Tcp => tcp(check, address).await,
            CheckKind::Postgres => postgres(address).await,
            CheckKind::Tls => tls_certificate(check, address).await,
        }
    };
    let finding = match tokio::time::timeout(Duration::from_secs(check.timeout_seconds), work).await
    {
        Ok(Ok(finding)) => finding,
        Ok(Err(error)) => Finding::new(false, format!("{error:#}")),
        Err(_) => Finding::new(
            false,
            format!("timed out after {} s", check.timeout_seconds),
        ),
    };
    let latency = started.elapsed().as_secs_f64() * 1000.0;
    CheckResult {
        id: check.id.clone(),
        kind: check.kind.as_str().to_owned(),
        target: display_target(check),
        service: check.service.clone(),
        ts: now_ms(),
        ok: finding.ok,
        latency_ms: Some((latency * 10.0).round() / 10.0),
        message: finding.message,
        status_code: finding.status_code,
        tls: finding.tls,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    fn check(kind: &str, extra: &str) -> CheckConfig {
        let raw = format!(
            "[server]\nurl = \"https://x\"\n[[checks]]\nid = \"c\"\ntimeout_seconds = 1\nkind = \"{kind}\"\n{extra}"
        );
        infrapilot_config::Config::parse(&raw)
            .unwrap()
            .checks
            .remove(0)
    }

    fn client() -> reqwest::Client {
        rustls::crypto::aws_lc_rs::default_provider()
            .install_default()
            .ok();
        http_client(None, Duration::from_secs(1)).unwrap()
    }

    /// Accepts connections forever, reads once if asked to, then writes `reply`.
    async fn server(reply: &'static [u8], reads_first: bool) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = listener.accept().await {
                if reads_first {
                    let _ = s.read(&mut [0; 1024]).await;
                }
                let _ = s.write_all(reply).await;
                let _ = s.shutdown().await;
            }
        });
        address
    }

    #[tokio::test]
    async fn http_status_and_body() {
        let address = server(b"HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nready", true).await;
        let url = format!("url = \"http://user:pw@{address}/health?token=abc\"\n");
        let ok = run(&check("http", &url), &client()).await;
        assert!(ok.ok, "{}", ok.message);
        assert_eq!(ok.target, format!("http://{address}/health"));
        let missing = run(
            &check("http", &format!("{url}expect_body = \"nope\"\n")),
            &client(),
        )
        .await;
        assert!(!missing.ok);
    }

    #[tokio::test]
    async fn http_500_fails_and_redirects_are_not_followed() {
        let address = server(b"HTTP/1.1 503 Busy\r\ncontent-length: 0\r\n\r\n", true).await;
        let result = run(
            &check("http", &format!("url = \"http://{address}/\"\n")),
            &client(),
        )
        .await;
        assert_eq!((result.ok, result.status_code), (false, Some(503)));

        let address = server(
            b"HTTP/1.1 302 Found\r\nlocation: http://169.254.169.254/\r\ncontent-length: 0\r\n\r\n",
            true,
        )
        .await;
        let result = run(
            &check("http", &format!("url = \"http://{address}/\"\n")),
            &client(),
        )
        .await;
        assert_eq!((result.ok, result.status_code), (true, Some(302)));
    }

    #[tokio::test]
    async fn errors_never_contain_the_query_string() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let result = run(
            &check("http", &format!("url = \"http://{address}/?token=abc\"\n")),
            &client(),
        )
        .await;
        assert!(!result.ok);
        assert!(!result.message.contains("abc"), "{}", result.message);
    }

    #[tokio::test]
    async fn tcp_banner_and_postgres() {
        let smtp = server(b"220 mail ESMTP\r\n", false).await;
        let address = format!("address = \"{smtp}\"\n");
        assert!(
            run(
                &check("tcp", &format!("{address}expect_banner = \"220\"\n")),
                &client()
            )
            .await
            .ok
        );
        assert!(
            !run(
                &check("tcp", &format!("{address}expect_banner = \"SSH\"\n")),
                &client()
            )
            .await
            .ok
        );

        let pg = server(b"N", true).await;
        assert!(
            run(
                &check("postgres", &format!("address = \"{pg}\"\n")),
                &client()
            )
            .await
            .ok
        );
        assert!(!run(&check("postgres", &address), &client()).await.ok);
    }

    #[tokio::test]
    async fn silence_times_out() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let result = run(
            &check("postgres", &format!("address = \"{address}\"\n")),
            &client(),
        )
        .await;
        assert!(result.message.contains("timed out"), "{}", result.message);
    }
}
