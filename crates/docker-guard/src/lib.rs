//! docker-guard: the only process that may open `docker.sock`.
//!
//! It is not a proxy. Callers never supply a Docker path, query or body: every upstream request is built
//! here from a validated name, and every response is reduced to a fixed set of fields.

pub mod api;
pub mod docker;
pub mod logs;
pub mod model;

#[cfg(unix)]
pub mod server;
