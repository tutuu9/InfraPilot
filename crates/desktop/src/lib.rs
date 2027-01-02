//! InfraPilot on a personal computer: a window with all servers, a terminal on each and, if wanted, monitoring.
//!
//! The control plane still never logs in anywhere. This program does, as the person who started it, with
//! their own SSH keys, and it changes something on a server only after they confirmed the plan.

pub mod agent;
pub mod alerts;
pub mod api;
pub mod control;
pub mod history;
pub mod process;
pub mod servers;
pub mod ssh;
pub mod tunnel;

#[cfg(windows)]
pub mod app;
#[cfg(windows)]
mod notify;
#[cfg(windows)]
mod terminal;
