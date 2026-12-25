use std::{convert::Infallible, path::Path, sync::Arc, time::Duration};

use anyhow::Context;
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Request, Response, body::Incoming, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::UnixListener;
use tracing::{info, warn};

use crate::api::Guard;

const MAX_REQUEST_BODY: usize = 64 * 1024;

async fn respond(
    guard: Arc<Guard>,
    request: Request<Incoming>,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let (parts, body) = request.into_parts();
    let (status, value) = match Limited::new(body, MAX_REQUEST_BODY).collect().await {
        Ok(body) => {
            let query = parts.uri.query().unwrap_or_default();
            let reply = guard
                .handle(
                    parts.method.as_str(),
                    parts.uri.path(),
                    query,
                    &body.to_bytes(),
                )
                .await;
            if parts.method != hyper::Method::GET {
                info!(method = %parts.method, path = parts.uri.path(), status = reply.status, "action request");
            }
            (reply.status, reply.body.to_string())
        }
        Err(_) => (
            413,
            r#"{"code":"bad_request","message":"body too large"}"#.to_owned(),
        ),
    };
    let mut response = Response::new(Full::new(Bytes::from(value)));
    *response.status_mut() = hyper::StatusCode::from_u16(status).unwrap_or_default();
    response.headers_mut().insert(
        hyper::header::CONTENT_TYPE,
        hyper::header::HeaderValue::from_static("application/json"),
    );
    Ok(response)
}

/// Binds the socket, replacing a stale one left by a previous run.
pub fn bind(path: &Path) -> anyhow::Result<UnixListener> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        anyhow::ensure!(
            meta.file_type().is_socket(),
            "{} exists and is not a socket",
            path.display()
        );
        std::fs::remove_file(path)?;
    }
    let listener =
        UnixListener::bind(path).with_context(|| format!("cannot listen on {}", path.display()))?;
    // Access is controlled by the directory, which only the agent's group can enter.
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o660))?;
    Ok(listener)
}

pub async fn serve(listener: UnixListener, guard: Arc<Guard>) {
    loop {
        let stream = match listener.accept().await {
            Ok((stream, _)) => stream,
            Err(error) => {
                warn!(%error, "accept failed");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let guard = guard.clone();
        tokio::spawn(async move {
            let service = service_fn(move |request| respond(guard.clone(), request));
            let served = hyper::server::conn::http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(5))
                .serve_connection(TokioIo::new(stream), service)
                .await;
            if let Err(error) = served {
                warn!(%error, "connection failed");
            }
        });
    }
}
