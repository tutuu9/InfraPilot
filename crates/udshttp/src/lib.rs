//! A minimal HTTP/1.1 client over a unix socket, with hard limits on time and response size.

use std::{path::Path, time::Duration};

use bytes::Bytes;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum UdsError {
    #[error("cannot connect to {path}: {source}")]
    Connect {
        path: String,
        source: std::io::Error,
    },
    #[error("request failed: {0}")]
    Http(String),
    #[error("response is larger than {0} bytes")]
    TooLarge(usize),
    #[error("no answer within {0:?}")]
    Timeout(Duration),
    #[error("unix sockets are not available on this platform")]
    Unsupported,
}

#[derive(Debug)]
pub struct UdsResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Bytes,
}

pub struct UdsRequest<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub body: Option<Vec<u8>>,
    pub max_bytes: usize,
    pub timeout: Duration,
}

impl<'a> UdsRequest<'a> {
    pub fn get(path: &'a str) -> Self {
        Self {
            method: "GET",
            path,
            body: None,
            max_bytes: 8 * 1024 * 1024,
            timeout: Duration::from_secs(15),
        }
    }
}

#[cfg(unix)]
pub async fn send(socket: &Path, request: UdsRequest<'_>) -> Result<UdsResponse, UdsError> {
    let limit = request.timeout;
    tokio::time::timeout(limit, send_inner(socket, request))
        .await
        .map_err(|_| UdsError::Timeout(limit))?
}

#[cfg(unix)]
async fn send_inner(socket: &Path, request: UdsRequest<'_>) -> Result<UdsResponse, UdsError> {
    use http_body_util::{BodyExt, Full, Limited};

    let stream = tokio::net::UnixStream::connect(socket)
        .await
        .map_err(|source| UdsError::Connect {
            path: socket.display().to_string(),
            source,
        })?;
    let (mut sender, connection) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream))
            .await
            .map_err(|e| UdsError::Http(e.to_string()))?;
    let driver = tokio::spawn(connection);

    let built = hyper::Request::builder()
        .method(request.method)
        .uri(request.path)
        .header("host", "localhost")
        .header("content-type", "application/json")
        .header("connection", "close")
        .body(Full::new(Bytes::from(request.body.unwrap_or_default())))
        .map_err(|e| UdsError::Http(e.to_string()))?;
    let response = sender
        .send_request(built)
        .await
        .map_err(|e| UdsError::Http(e.to_string()))?;

    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let body = Limited::new(response.into_body(), request.max_bytes)
        .collect()
        .await
        .map_err(|e| {
            if e.downcast_ref::<http_body_util::LengthLimitError>()
                .is_some()
            {
                UdsError::TooLarge(request.max_bytes)
            } else {
                UdsError::Http(e.to_string())
            }
        })?
        .to_bytes();
    driver.abort();
    Ok(UdsResponse {
        status,
        content_type,
        body,
    })
}

#[cfg(not(unix))]
pub async fn send(_socket: &Path, _request: UdsRequest<'_>) -> Result<UdsResponse, UdsError> {
    Err(UdsError::Unsupported)
}
