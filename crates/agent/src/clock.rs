use std::time::{SystemTime, UNIX_EPOCH};

use time::{OffsetDateTime, format_description::well_known::Rfc3339};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// Parses RFC 3339 into Unix nanoseconds.
pub fn rfc3339_ns(value: &str) -> Option<i128> {
    OffsetDateTime::parse(value, &Rfc3339)
        .ok()
        .map(OffsetDateTime::unix_timestamp_nanos)
}

pub fn rfc3339_ms(value: &str) -> Option<i64> {
    rfc3339_ns(value).map(|ns| (ns / 1_000_000) as i64)
}
