//! Incremental file reading that survives rotation, truncation and agent restarts.

use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

const MAX_READ: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Position {
    pub inode: u64,
    pub offset: u64,
}

impl Position {
    pub fn parse(value: &str) -> Option<Self> {
        let (inode, offset) = value.split_once(':')?;
        Some(Self {
            inode: inode.parse().ok()?,
            offset: offset.parse().ok()?,
        })
    }
}

impl std::fmt::Display for Position {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}", self.inode, self.offset)
    }
}

#[cfg(unix)]
fn inode(meta: &std::fs::Metadata) -> u64 {
    std::os::unix::fs::MetadataExt::ino(meta)
}

#[cfg(not(unix))]
fn inode(_: &std::fs::Metadata) -> u64 {
    0
}

pub struct Chunk {
    pub lines: Vec<String>,
    pub position: Position,
    /// Bytes skipped because the file grew faster than it can be read.
    pub skipped: u64,
}

/// Reads complete new lines. A file seen for the first time starts at its end: history is not replayed.
pub fn read_new(path: &Path, previous: Option<Position>) -> std::io::Result<Chunk> {
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    let (id, length) = (inode(&meta), meta.len());
    let start = match previous {
        None => length,
        Some(p) if p.inode == id && p.offset <= length => p.offset,
        Some(_) => 0,
    };
    let skipped = (length - start).saturating_sub(MAX_READ);
    let start = start + skipped;

    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(MAX_READ).read_to_end(&mut bytes)?;
    // An unfinished last line is left for the next read, unless it alone fills the buffer.
    let complete = match bytes.iter().rposition(|b| *b == b'\n') {
        Some(end) => end + 1,
        None if bytes.len() as u64 == MAX_READ => bytes.len(),
        None => 0,
    };
    let lines = String::from_utf8_lossy(&bytes[..complete])
        .lines()
        .map(str::to_owned)
        .collect();
    Ok(Chunk {
        lines,
        position: Position {
            inode: id,
            offset: start + complete as u64,
        },
        skipped,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn follows_appends_and_truncation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.log");
        std::fs::write(&path, "old\n").unwrap();
        let first = read_new(&path, None).unwrap();
        assert!(first.lines.is_empty());

        let mut f = File::options().append(true).open(&path).unwrap();
        write!(f, "one\ntwo\npart").unwrap();
        let second = read_new(&path, Some(first.position)).unwrap();
        assert_eq!(second.lines, ["one", "two"]);
        writeln!(f, "ial").unwrap();
        let third = read_new(&path, Some(second.position)).unwrap();
        assert_eq!(third.lines, ["partial"]);

        std::fs::write(&path, "new\n").unwrap();
        assert_eq!(
            read_new(&path, Some(third.position)).unwrap().lines,
            ["new"]
        );
    }

    #[test]
    fn a_flood_skips_ahead() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.log");
        std::fs::write(&path, "x".repeat(99).as_str().to_owned() + "\n").unwrap();
        let position = Position {
            inode: read_new(&path, None).unwrap().position.inode,
            offset: 0,
        };
        std::fs::write(&path, (("y".repeat(99)) + "\n").repeat(30_000)).unwrap();
        let chunk = read_new(&path, Some(position)).unwrap();
        assert!(chunk.skipped > 1_000_000);
        assert_eq!(chunk.position.offset, 3_000_000);
    }

    #[test]
    fn position_round_trips() {
        let p = Position {
            inode: 5,
            offset: 9,
        };
        assert_eq!(Position::parse(&p.to_string()), Some(p));
        assert_eq!(Position::parse("x"), None);
    }
}
