//! Durable queue of ticks plus small persistent state, in SQLite.

use std::path::Path;

use anyhow::Context;
use infrapilot_protocol::Tick;
use rusqlite::{Connection, OptionalExtension, params};

pub struct Buffer {
    db: Connection,
    epoch: String,
    max_bytes: i64,
    max_age_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BufferStatus {
    pub ticks: i64,
    pub dropped: i64,
}

impl Buffer {
    pub fn open(path: &Path, max_megabytes: u64, max_age_hours: u64) -> anyhow::Result<Self> {
        let db = Connection::open(path)
            .with_context(|| format!("cannot open buffer {}", path.display()))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "NORMAL")?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS ticks (
               seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, bytes INTEGER NOT NULL, body TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS executed (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);",
        )?;
        let mut buffer = Self {
            db,
            epoch: String::new(),
            max_bytes: (max_megabytes * 1024 * 1024) as i64,
            max_age_ms: (max_age_hours * 3_600_000) as i64,
        };
        buffer.epoch = match buffer.get_state("epoch")? {
            Some(epoch) => epoch,
            None => {
                let epoch = uuid::Uuid::new_v4().to_string();
                buffer.set_state("epoch", &epoch)?;
                epoch
            }
        };
        Ok(buffer)
    }

    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    /// Stores a tick, assigns its sequence number and enforces the size and age limits.
    pub fn push(&mut self, tick: &Tick, now_ms: i64) -> anyhow::Result<()> {
        let body = serde_json::to_string(tick)?;
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO ticks (ts, bytes, body) VALUES (?1, ?2, ?3)",
            params![tick.ts, body.len() as i64, body],
        )?;
        let mut dropped = tx.execute(
            "DELETE FROM ticks WHERE ts < ?1",
            [now_ms - self.max_age_ms],
        )?;
        dropped += tx.execute(
            "DELETE FROM ticks WHERE seq IN (
               SELECT seq FROM (SELECT seq, SUM(bytes) OVER (ORDER BY seq DESC) AS total FROM ticks)
               WHERE total > ?1)",
            [self.max_bytes],
        )?;
        if dropped > 0 {
            tx.execute(
                "INSERT INTO state (key, value) VALUES ('dropped', ?1)
                 ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + ?1",
                [dropped as i64],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// The oldest ticks, limited by count and total size. Always returns at least one if any exist.
    pub fn oldest(&self, max_ticks: usize, max_bytes: usize) -> anyhow::Result<Vec<Tick>> {
        let mut statement = self
            .db
            .prepare_cached("SELECT seq, body FROM ticks ORDER BY seq LIMIT ?1")?;
        let mut rows = statement.query([max_ticks as i64])?;
        let mut ticks = Vec::new();
        let mut total = 0;
        while let Some(row) = rows.next()? {
            let body: String = row.get(1)?;
            total += body.len();
            if !ticks.is_empty() && total > max_bytes {
                break;
            }
            let mut tick: Tick = serde_json::from_str(&body)?;
            tick.seq = row.get::<_, i64>(0)? as u64;
            ticks.push(tick);
        }
        Ok(ticks)
    }

    pub fn acknowledge(&self, last_seq: u64) -> anyhow::Result<()> {
        self.db
            .execute("DELETE FROM ticks WHERE seq <= ?1", [last_seq as i64])?;
        Ok(())
    }

    pub fn status(&self) -> anyhow::Result<BufferStatus> {
        let ticks = self
            .db
            .query_row("SELECT COUNT(*) FROM ticks", [], |r| r.get(0))?;
        let dropped = self
            .get_state("dropped")?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        Ok(BufferStatus { ticks, dropped })
    }

    pub fn get_state(&self, key: &str) -> anyhow::Result<Option<String>> {
        Ok(self
            .db
            .query_row("SELECT value FROM state WHERE key = ?1", [key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    pub fn set_state(&self, key: &str, value: &str) -> anyhow::Result<()> {
        self.db.execute(
            "INSERT INTO state (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2",
            [key, value],
        )?;
        Ok(())
    }

    /// Records a command id. Returns `false` if it was already recorded, so a command runs at most once
    /// even across restarts.
    pub fn claim_command(&self, id: &str, expires_at: i64, now_ms: i64) -> anyhow::Result<bool> {
        self.db
            .execute("DELETE FROM executed WHERE expires_at < ?1", [now_ms])?;
        let inserted = self.db.execute(
            "INSERT OR IGNORE INTO executed (id, expires_at) VALUES (?1, ?2)",
            params![id, expires_at],
        )?;
        Ok(inserted == 1)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn tick(ts: i64) -> Tick {
        Tick {
            ts,
            ..Tick::default()
        }
    }

    fn open(dir: &tempfile::TempDir) -> Buffer {
        Buffer::open(&dir.path().join("b.db"), 1, 1).unwrap()
    }

    #[test]
    fn survives_restart_and_keeps_order() {
        let dir = tempfile::tempdir().unwrap();
        let epoch = {
            let mut b = open(&dir);
            for ts in 1..=5 {
                b.push(&tick(ts), 5).unwrap();
            }
            b.epoch().to_owned()
        };
        let mut b = open(&dir);
        assert_eq!(b.epoch(), epoch);
        let ticks = b.oldest(3, usize::MAX).unwrap();
        assert_eq!(
            ticks.iter().map(|t| (t.seq, t.ts)).collect::<Vec<_>>(),
            [(1, 1), (2, 2), (3, 3)]
        );

        b.acknowledge(3).unwrap();
        assert_eq!(b.oldest(9, usize::MAX).unwrap()[0].seq, 4);
        b.acknowledge(5).unwrap();
        // Sequence numbers are never reused, even once the queue has been emptied.
        b.push(&tick(6), 6).unwrap();
        assert_eq!(b.oldest(1, usize::MAX).unwrap()[0].seq, 6);
    }

    #[test]
    fn old_ticks_are_dropped_and_counted() {
        let dir = tempfile::tempdir().unwrap();
        let mut b = open(&dir);
        b.push(&tick(0), 0).unwrap();
        b.push(&tick(3_600_001), 3_600_001).unwrap();
        assert_eq!(
            b.status().unwrap(),
            BufferStatus {
                ticks: 1,
                dropped: 1
            }
        );
    }

    #[test]
    fn size_limit_drops_the_oldest() {
        let dir = tempfile::tempdir().unwrap();
        let mut b = open(&dir);
        for ts in 1..=4 {
            let mut t = tick(ts);
            t.warnings = vec!["x".repeat(400_000)];
            b.push(&t, ts).unwrap();
        }
        let kept: Vec<_> = b
            .oldest(9, usize::MAX)
            .unwrap()
            .iter()
            .map(|t| t.ts)
            .collect();
        assert_eq!(kept, [3, 4]);
    }

    #[test]
    fn batches_respect_the_byte_limit() {
        let dir = tempfile::tempdir().unwrap();
        let mut b = open(&dir);
        for ts in 1..=3 {
            b.push(&tick(ts), ts).unwrap();
        }
        assert_eq!(b.oldest(9, 1).unwrap().len(), 1);
    }

    #[test]
    fn a_command_id_is_claimed_once() {
        let dir = tempfile::tempdir().unwrap();
        assert!(open(&dir).claim_command("a", 100, 1).unwrap());
        assert!(!open(&dir).claim_command("a", 100, 2).unwrap());
    }
}
