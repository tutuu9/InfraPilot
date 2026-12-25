//! Wire format shared by the agent and (through JSON fixtures) the control plane.

pub mod signing;
pub mod types;

pub use signing::{Keypair, ServerKey, SignatureError};
pub use types::*;

/// Version of the batch and command formats.
pub const PROTOCOL_VERSION: u8 = 1;

pub const HEADER_AGENT: &str = "x-infrapilot-agent";
pub const HEADER_TIMESTAMP: &str = "x-infrapilot-timestamp";
pub const HEADER_NONCE: &str = "x-infrapilot-nonce";
pub const HEADER_SIGNATURE: &str = "x-infrapilot-signature";
