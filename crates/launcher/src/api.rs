//! The few calls to the control plane that connecting a server needs. The same ones the dashboard uses.

use anyhow::{Context, bail};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::control::OWNER;

pub struct Api {
    url: String,
    cookie: Option<String>,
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
            .timeout_global(Some(std::time::Duration::from_secs(20)))
            .build();
        Self {
            url,
            cookie: None,
            agent: config.into(),
        }
    }

    /// Signs in with the generated password, or asks when it was changed in the meantime.
    pub fn sign_in(&mut self, password: &str) -> anyhow::Result<()> {
        if self.cookie.is_some() && self.servers().is_ok() {
            return Ok(());
        }
        self.cookie = None;
        if self.login(password)? {
            return Ok(());
        }
        let typed =
            rpassword::prompt_password(format!("Your current InfraPilot password ({OWNER}): "))?;
        anyhow::ensure!(self.login(typed.trim())?, "the password was not accepted");
        Ok(())
    }

    fn login(&mut self, password: &str) -> anyhow::Result<bool> {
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
            .and_then(|value| value.split(';').next())
            .context("the control plane sent no session")?;
        self.cookie = Some(cookie.to_owned());
        Ok(true)
    }

    pub fn servers(&self) -> anyhow::Result<Vec<Server>> {
        let mut response = self
            .agent
            .get(format!("{}/api/servers", self.url))
            .header("cookie", self.cookie.as_deref().unwrap_or_default())
            .call()?;
        if !response.status().is_success() {
            bail!("{}", message(&mut response));
        }
        Ok(response.body_mut().read_json()?)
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
            .header("cookie", self.cookie.as_deref().unwrap_or_default())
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
            .header("cookie", self.cookie.as_deref().unwrap_or_default())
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
