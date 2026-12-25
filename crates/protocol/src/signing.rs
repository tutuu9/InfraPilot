use base64::{Engine, engine::general_purpose::STANDARD};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use sha2::{Digest, Sha256};
use thiserror::Error;

const REQUEST_DOMAIN: &str = "infrapilot-v1";
const COMMAND_DOMAIN: &str = "infrapilot-cmd-v1";

#[derive(Debug, Error, PartialEq, Eq)]
pub enum SignatureError {
    #[error("key is not 32 bytes of base64")]
    MalformedKey,
    #[error("signature is not 64 bytes of base64")]
    MalformedSignature,
    #[error("signature does not match")]
    Mismatch,
}

/// The string an agent signs for one HTTP request.
///
/// `body` is hashed exactly as sent, so a compressed body is authenticated before it is inflated.
pub fn request_canonical(
    method: &str,
    path: &str,
    agent_id: &str,
    timestamp_ms: i64,
    nonce: &str,
    body: &[u8],
) -> String {
    let body_hash = hex::encode(Sha256::digest(body));
    format!("{REQUEST_DOMAIN}\n{method}\n{path}\n{agent_id}\n{timestamp_ms}\n{nonce}\n{body_hash}")
}

/// The string the control plane signs for one command.
pub fn command_canonical(agent_id: &str, payload: &str) -> String {
    format!("{COMMAND_DOMAIN}\n{agent_id}\n{payload}")
}

pub struct Keypair(SigningKey);

impl Keypair {
    pub fn from_seed(seed: [u8; 32]) -> Self {
        Self(SigningKey::from_bytes(&seed))
    }

    pub fn public_key_base64(&self) -> String {
        STANDARD.encode(self.0.verifying_key().to_bytes())
    }

    pub fn sign_base64(&self, message: &str) -> String {
        STANDARD.encode(self.0.sign(message.as_bytes()).to_bytes())
    }
}

/// The control plane's command-signing key, pinned at enrollment.
#[derive(Debug, Clone)]
pub struct ServerKey(VerifyingKey);

impl ServerKey {
    pub fn from_base64(value: &str) -> Result<Self, SignatureError> {
        let bytes: [u8; 32] = STANDARD
            .decode(value)
            .ok()
            .and_then(|b| b.try_into().ok())
            .ok_or(SignatureError::MalformedKey)?;
        VerifyingKey::from_bytes(&bytes)
            .map(Self)
            .map_err(|_| SignatureError::MalformedKey)
    }

    pub fn verify(&self, message: &str, signature_base64: &str) -> Result<(), SignatureError> {
        let bytes: [u8; 64] = STANDARD
            .decode(signature_base64)
            .ok()
            .and_then(|b| b.try_into().ok())
            .ok_or(SignatureError::MalformedSignature)?;
        self.0
            .verify_strict(message.as_bytes(), &Signature::from_bytes(&bytes))
            .map_err(|_| SignatureError::Mismatch)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    fn fixture() -> serde_json::Value {
        let raw = include_str!("../../../packages/contracts/fixtures/signature.json");
        serde_json::from_str(raw).unwrap()
    }

    fn keypair(fixture: &serde_json::Value) -> Keypair {
        let seed = hex::decode(fixture["seedHex"].as_str().unwrap()).unwrap();
        Keypair::from_seed(seed.try_into().unwrap())
    }

    #[test]
    fn request_signature_matches_typescript() {
        let f = fixture();
        let r = &f["request"];
        let canonical = request_canonical(
            r["method"].as_str().unwrap(),
            r["path"].as_str().unwrap(),
            r["agentId"].as_str().unwrap(),
            r["timestamp"].as_i64().unwrap(),
            r["nonce"].as_str().unwrap(),
            r["body"].as_str().unwrap().as_bytes(),
        );
        assert_eq!(canonical, r["canonical"].as_str().unwrap());
        let pair = keypair(&f);
        assert_eq!(pair.public_key_base64(), f["publicKey"].as_str().unwrap());
        assert_eq!(
            pair.sign_base64(&canonical),
            r["signature"].as_str().unwrap()
        );
    }

    #[test]
    fn command_signature_from_typescript_verifies() {
        let f = fixture();
        let c = &f["command"];
        let key = ServerKey::from_base64(f["publicKey"].as_str().unwrap()).unwrap();
        let message = command_canonical(
            c["agentId"].as_str().unwrap(),
            c["payload"].as_str().unwrap(),
        );
        key.verify(&message, c["signature"].as_str().unwrap())
            .unwrap();
    }

    #[test]
    fn command_for_another_agent_is_rejected() {
        let f = fixture();
        let c = &f["command"];
        let key = ServerKey::from_base64(f["publicKey"].as_str().unwrap()).unwrap();
        let message = command_canonical("another-agent", c["payload"].as_str().unwrap());
        assert_eq!(
            key.verify(&message, c["signature"].as_str().unwrap()),
            Err(SignatureError::Mismatch)
        );
    }

    #[test]
    fn malformed_input_is_an_error_not_a_panic() {
        assert_eq!(
            ServerKey::from_base64("not base64!").unwrap_err(),
            SignatureError::MalformedKey
        );
        let key = ServerKey::from_base64(fixture()["publicKey"].as_str().unwrap()).unwrap();
        assert_eq!(
            key.verify("x", "AAAA"),
            Err(SignatureError::MalformedSignature)
        );
    }
}
