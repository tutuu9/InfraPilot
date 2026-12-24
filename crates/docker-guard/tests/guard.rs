//! Drives the real guard over a unix socket against a fake Docker Engine that records every request.
#![cfg(unix)]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::{
    convert::Infallible,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use bytes::Bytes;
use http_body_util::Full;
use hyper::{Request, Response, body::Incoming, service::service_fn};
use hyper_util::rt::TokioIo;
use infrapilot_docker_guard::{api::Guard, server};
use infrapilot_udshttp::{UdsRequest, send};
use serde_json::{Value, json};
use tokio::net::UnixListener;

const API_ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

struct Stand {
    _dir: tempfile::TempDir,
    socket: PathBuf,
    seen: Arc<Mutex<Vec<String>>>,
}

fn container(id: &str, name: &str, project: &str, service: &str, protected: bool) -> Value {
    json!({
        "Id": id, "Names": [format!("/{name}")], "Image": format!("{service}:1"), "ImageID": format!("sha256:{service}"),
        "State": "running",
        "Labels": {
            "com.docker.compose.project": project, "com.docker.compose.service": service,
            "dev.infrapilot.protected": protected.to_string(),
        },
    })
}

fn docker_reply(method: &str, path: &str) -> (u16, Vec<u8>) {
    let json = |v: Value| (200, v.to_string().into_bytes());
    match (method, path) {
        ("GET", "/containers/json?all=1") => json(json!([
            container(API_ID, "feloza-api-1", "feloza", "api", false),
            container("bbbb", "feloza-db-1", "feloza", "db", false),
            container("cccc", "infrapilot-api-1", "infrapilot", "api", true),
            container("dddd", "secret-thing", "private", "thing", false),
        ])),
        ("GET", p) if p.ends_with("/json") && p.starts_with("/containers/") => json(json!({
            "State": { "Status": "running", "ExitCode": 0, "OOMKilled": false, "StartedAt": "2026-01-01T00:00:00Z",
                       "FinishedAt": "0001-01-01T00:00:00Z", "Health": { "Status": "healthy" } },
            "RestartCount": 2, "HostConfig": { "NanoCpus": 500_000_000_i64, "RestartPolicy": { "Name": "unless-stopped" }, "Binds": ["/etc:/host"] },
            "Config": { "Tty": false, "Env": ["DB_PASSWORD=hunter2"], "Cmd": ["--token=abc"] },
        })),
        ("GET", p) if p.contains("/stats") => json(json!({
            "cpu_stats": { "cpu_usage": { "total_usage": 1000 }, "online_cpus": 4 },
            "memory_stats": { "usage": 900, "limit": 2000, "stats": { "inactive_file": 100 } },
            "networks": { "eth0": { "rx_bytes": 5, "tx_bytes": 6 }, "eth1": { "rx_bytes": 1, "tx_bytes": 1 } },
        })),
        ("GET", p) if p.contains("/logs") => {
            let line = b"2026-01-02T03:04:05.1Z hello\n";
            let mut body = vec![1, 0, 0, 0];
            body.extend((line.len() as u32).to_be_bytes());
            body.extend(line);
            (200, body)
        }
        ("GET", "/images/json") => json(json!([
            { "Id": "sha256:api", "RepoTags": ["api:1"], "Size": 10, "Created": 1 },
            { "Id": "sha256:old", "RepoTags": ["old:1"], "Size": 99, "Created": 1 },
            { "Id": "sha256:new", "RepoTags": ["new:1"], "Size": 50, "Created": 99_999_999_999_i64 },
            { "Id": "sha256:keep", "RepoTags": ["keep:1"], "Size": 50, "Created": 1, "Labels": { "dev.infrapilot.protected": "true" } },
        ])),
        ("POST", _) => (204, Vec::new()),
        ("DELETE", _) => json(json!([])),
        _ => (404, br#"{"message":"unexpected"}"#.to_vec()),
    }
}

async fn stand(extra: &str) -> Stand {
    let dir = tempfile::tempdir().unwrap();
    let docker_socket = dir.path().join("docker.sock");
    let socket = dir.path().join("guard.sock");
    let seen = Arc::new(Mutex::new(Vec::new()));

    let fake = UnixListener::bind(&docker_socket).unwrap();
    let record = seen.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = fake.accept().await.unwrap();
            let record = record.clone();
            tokio::spawn(async move {
                let service = service_fn(move |r: Request<Incoming>| {
                    let path = r.uri().path_and_query().unwrap().to_string();
                    record
                        .lock()
                        .unwrap()
                        .push(format!("{} {path}", r.method()));
                    let (status, body) = docker_reply(r.method().as_str(), &path);
                    let mut response = Response::new(Full::new(Bytes::from(body)));
                    *response.status_mut() = hyper::StatusCode::from_u16(status).unwrap();
                    async { Ok::<_, Infallible>(response) }
                });
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await
                    .ok();
            });
        }
    });

    let raw = format!(
        "[server]\nurl = \"https://x\"\n[docker]\nenabled = true\nprojects = [\"feloza\", \"infrapilot\"]\n\
         docker_socket = {docker_socket:?}\nguard_socket = {socket:?}\n{extra}"
    );
    let config = infrapilot_config::Config::parse(&raw).unwrap();
    let listener = server::bind(&socket).unwrap();
    tokio::spawn(server::serve(listener, Arc::new(Guard::new(&config))));
    Stand {
        _dir: dir,
        socket,
        seen,
    }
}

impl Stand {
    async fn call(&self, method: &str, path: &str, body: Value) -> (u16, Value) {
        let request = UdsRequest {
            method,
            body: Some(body.to_string().into_bytes()),
            ..UdsRequest::get(path)
        };
        let response = send(&self.socket, request).await.unwrap();
        (
            response.status,
            serde_json::from_slice(&response.body).unwrap(),
        )
    }

    async fn get(&self, path: &str) -> (u16, Value) {
        self.call("GET", path, json!({})).await
    }

    /// Requests that would change something on the Docker side.
    fn writes(&self) -> Vec<String> {
        let seen = self.seen.lock().unwrap();
        seen.iter()
            .filter(|r| !r.starts_with("GET "))
            .cloned()
            .collect()
    }
}

fn precondition(id: &str, state: &str) -> Value {
    json!({ "expectedId": id, "expectedState": state })
}

#[tokio::test]
async fn listing_hides_other_projects_and_secrets() {
    let stand = stand("").await;
    let (status, body) = stand.get("/v1/containers").await;
    assert_eq!(status, 200);
    let text = body.to_string();
    assert_eq!(body.as_array().unwrap().len(), 3);
    for leaked in ["secret-thing", "hunter2", "--token", "/etc:/host"] {
        assert!(!text.contains(leaked), "{leaked} leaked: {text}");
    }
    assert_eq!(body[0]["name"], "feloza-api-1");
    assert_eq!(body[0]["cpuLimit"], 0.5);
    assert_eq!(body[0]["actions"], json!([]));
    assert_eq!(body[0]["longRunning"], true);
}

#[tokio::test]
async fn docker_paths_are_not_proxied() {
    let stand = stand("").await;
    for (method, path) in [
        ("GET", "/containers/json"),
        ("GET", "/v1/containers/feloza-api-1/archive"),
        ("GET", "/v1/containers/feloza-api-1/json"),
        ("GET", "/v1/containers/..%2f..%2fimages/stats"),
        ("POST", "/v1/containers/create"),
        ("POST", "/v1/containers/feloza-api-1/exec"),
        ("POST", "/v1/containers/feloza-api-1/kill"),
        ("DELETE", "/v1/containers/feloza-api-1"),
        ("PUT", "/v1/images/x"),
    ] {
        let (status, _) = stand.call(method, path, json!({})).await;
        assert_eq!(status, 404, "{method} {path}");
    }
    assert!(stand.writes().is_empty());
}

#[tokio::test]
async fn hidden_and_missing_containers_look_the_same() {
    let stand = stand("").await;
    let hidden = stand.get("/v1/containers/secret-thing/stats").await;
    let missing = stand.get("/v1/containers/nope/stats").await;
    assert_eq!(hidden, missing);
    assert_eq!(hidden.0, 404);
}

#[tokio::test]
async fn stats_are_reduced_to_counters() {
    let stand = stand("").await;
    let (_, body) = stand.get("/v1/containers/feloza-api-1/stats").await;
    assert_eq!(body["memUsedBytes"], 800);
    assert_eq!(body["netRxBytes"], 6);
}

#[tokio::test]
async fn logs_need_an_allowlist_entry() {
    let stand = stand("[[logs.containers]]\ncontainer = \"feloza/api\"\n").await;
    let (status, body) = stand
        .get("/v1/containers/feloza-api-1/logs?since=5&tail=10")
        .await;
    assert_eq!((status, &body[0]["line"]), (200, &json!("hello")));
    let (status, body) = stand.get("/v1/containers/feloza-db-1/logs").await;
    assert_eq!((status, &body["code"]), (403, &json!("logs_not_allowed")));
    let (status, _) = stand.get("/v1/containers/feloza-api-1/logs?follow=1").await;
    assert_eq!(status, 400);
}

#[tokio::test]
async fn actions_are_off_by_default() {
    let stand = stand("").await;
    let (status, body) = stand
        .call(
            "POST",
            "/v1/containers/feloza-api-1/restart",
            precondition(API_ID, "running"),
        )
        .await;
    assert_eq!((status, &body["code"]), (403, &json!("action_not_allowed")));
    assert_eq!(stand.get("/v1/images/unused").await.0, 403);
    assert_eq!(
        stand
            .call("DELETE", "/v1/images/sha256:old", json!({}))
            .await
            .0,
        403
    );
    assert!(stand.writes().is_empty());
}

#[tokio::test]
async fn an_allowed_action_checks_id_state_and_verb() {
    let stand = stand(
        "[docker.actions]\n\"feloza/api\" = [\"restart\"]\n\"infrapilot/api\" = [\"stop\"]\n",
    )
    .await;
    let restart = "/v1/containers/feloza-api-1/restart";

    for (path, body, expected, code) in [
        (restart, json!({}), 400, "bad_request"),
        (
            restart,
            precondition("other", "running"),
            409,
            "state_changed",
        ),
        (
            restart,
            precondition(API_ID, "exited"),
            409,
            "state_changed",
        ),
        (
            "/v1/containers/feloza-api-1/stop",
            precondition(API_ID, "running"),
            403,
            "action_not_allowed",
        ),
        (
            "/v1/containers/feloza-db-1/restart",
            precondition("bbbb", "running"),
            403,
            "action_not_allowed",
        ),
        (
            "/v1/containers/infrapilot-api-1/stop",
            precondition("cccc", "running"),
            403,
            "protected",
        ),
    ] {
        let (status, reply) = stand.call("POST", path, body).await;
        assert_eq!(
            (status, reply["code"].as_str().unwrap()),
            (expected, code),
            "{path}"
        );
    }
    assert!(stand.writes().is_empty());

    let (status, reply) = stand
        .call("POST", restart, precondition(API_ID, "running"))
        .await;
    assert_eq!(status, 200, "{reply}");
    assert_eq!(
        stand.writes(),
        [format!("POST /containers/{API_ID}/restart?t=10")]
    );
}

#[tokio::test]
async fn image_cleanup_only_removes_old_unused_unprotected_images() {
    // `allow_image_prune` belongs to [docker], so it comes before any sub-table.
    let stand = stand("allow_image_prune = true\nprune_min_age_hours = 1\n").await;
    let (_, body) = stand.get("/v1/images/unused").await;
    let ids: Vec<_> = body
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].clone())
        .collect();
    assert_eq!(ids, [json!("sha256:old")]);

    for id in ["sha256:api", "sha256:new", "sha256:keep", "sha256:none"] {
        let (status, _) = stand
            .call("DELETE", &format!("/v1/images/{id}"), json!({}))
            .await;
        assert_eq!(status, 409, "{id}");
    }
    assert!(stand.writes().is_empty());
    let (status, _) = stand
        .call("DELETE", "/v1/images/sha256:old", json!({}))
        .await;
    assert_eq!(status, 200);
    assert_eq!(
        stand.writes(),
        ["DELETE /images/sha256:old?force=false&noprune=false"]
    );
}
