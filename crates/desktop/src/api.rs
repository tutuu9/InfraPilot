//! The few calls to the control plane that this program needs. The same ones the dashboard uses.

use std::sync::{Arc, Mutex, PoisonError};

use anyhow::{Context, bail};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::control::OWNER;

/// Clones share one session.
#[derive(Clone)]
pub struct Api {
    url: String,
    /// As the control plane sent it, with its attributes.
    session: Arc<Mutex<Option<String>>>,
    agent: ureq::Agent,
}

#[derive(Deserialize)]
pub struct Server {
    pub id: String,
    pub name: String,
    pub status: String,
}

#[derive(Deserialize)]
struct Created {
    id: String,
}

#[derive(Deserialize)]
struct Enrollment {
    token: String,
}

impl Api {
    pub fn new(url: String) -> Self {
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(std::time::Duration::from_secs(10)))
            .build();
        Self {
            url,
            session: Arc::default(),
            agent: config.into(),
        }
    }

    pub fn session(&self) -> Option<String> {
        self.session
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn cookie(&self) -> String {
        let session = self.session().unwrap_or_default();
        session.split(';').next().unwrap_or_default().to_owned()
    }

    /// Returns whether the password was right.
    pub fn sign_in(&self, password: &str) -> anyhow::Result<bool> {
        let mut response = self
            .agent
            .post(format!("{}/api/auth/login", self.url))
            .header("origin", &self.url)
            .send_json(json!({ "email": OWNER, "password": password }))?;
        match response.status().as_u16() {
            200..=299 => {}
            401 => return Ok(false),
            _ => bail!("sign-in failed: {}", message(&mut response)),
        }
        let cookie = response
            .headers()
            .get("set-cookie")
            .and_then(|value| value.to_str().ok())
            .context("the control plane sent no session")?;
        *self.session.lock().unwrap_or_else(PoisonError::into_inner) = Some(cookie.to_owned());
        Ok(true)
    }

    /// A session ends after a while; the caller then signs in again.
    pub fn signed_in(&self) -> bool {
        self.session().is_some()
    }

    pub fn get(&self, path: &str) -> anyhow::Result<Value> {
        let mut response = self
            .agent
            .get(format!("{}{path}", self.url))
            .header("cookie", self.cookie())
            .call()?;
        if response.status().as_u16() == 401 {
            *self.session.lock().unwrap_or_else(PoisonError::into_inner) = None;
        }
        if !response.status().is_success() {
            bail!("{}", message(&mut response));
        }
        Ok(response.body_mut().read_json()?)
    }

    pub fn servers(&self) -> anyhow::Result<Vec<Server>> {
        Ok(serde_json::from_value(self.get("/api/servers")?)?)
    }

    /// Returns the id of the new server.
    pub fn create_server(&self, name: &str) -> anyhow::Result<String> {
        let created: Created = self.post(
            "/api/servers",
            &json!({ "name": name, "description": "Connected over SSH" }),
        )?;
        Ok(created.id)
    }

    pub fn enrollment_token(&self, server: &str) -> anyhow::Result<String> {
        let enrollment: Enrollment =
            self.post(&format!("/api/servers/{server}/enrollment"), &json!({}))?;
        Ok(enrollment.token)
    }

    pub fn revoke_agent(&self, server: &str) -> anyhow::Result<()> {
        let mut response = self
            .agent
            .delete(format!("{}/api/servers/{server}/agent", self.url))
            .header("origin", &self.url)
            .header("cookie", self.cookie())
            .call()?;
        // The server may have been deleted in the dashboard already.
        if !response.status().is_success() && response.status().as_u16() != 404 {
            bail!("{}", message(&mut response));
        }
        Ok(())
    }

    fn post<T: serde::de::DeserializeOwned>(&self, path: &str, body: &Value) -> anyhow::Result<T> {
        let mut response = self
            .agent
            .post(format!("{}{path}", self.url))
            .header("origin", &self.url)
            .header("cookie", self.cookie())
            .send_json(body)?;
        if !response.status().is_success() {
            bail!("{}", message(&mut response));
        }
        Ok(response.body_mut().read_json()?)
    }
}

fn message(response: &mut ureq::http::Response<ureq::Body>) -> String {
    let status = response.status();
    response
        .body_mut()
        .read_json::<Value>()
        .ok()
        .and_then(|body| body["message"].as_str().map(str::to_owned))
        .unwrap_or_else(|| format!("the control plane answered {status}"))
}
