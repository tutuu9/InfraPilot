//! Decoding of Docker's log stream.

use crate::model::LogLine;

/// Splits a non-TTY log body into its frames: 1 byte stream, 3 bytes padding, 4 bytes big-endian length.
fn demultiplex(mut body: &[u8]) -> Vec<(&'static str, &[u8])> {
    let mut frames = Vec::new();
    while let Some((header, rest)) = body.split_at_checked(8) {
        let stream = if header[0] == 2 { "stderr" } else { "stdout" };
        let length = u32::from_be_bytes([header[4], header[5], header[6], header[7]]) as usize;
        let take = length.min(rest.len());
        frames.push((stream, &rest[..take]));
        body = &rest[take..];
    }
    frames
}

fn split_timestamp(line: &str) -> Option<(&str, &str)> {
    let (ts, text) = line.split_once(' ').unwrap_or((line, ""));
    let looks_like_time = ts.len() >= 20 && ts.as_bytes()[4] == b'-' && ts.contains('T');
    looks_like_time.then_some((ts, text))
}

/// Decodes a body requested with `timestamps=1`. Lines without a timestamp are continuation fragments of
/// an over-long line and are dropped.
pub fn decode(body: &[u8], multiplexed: bool, max_line_bytes: usize) -> Vec<LogLine> {
    let frames = if multiplexed {
        demultiplex(body)
    } else {
        vec![("stdout", body)]
    };
    frames
        .into_iter()
        .flat_map(|(stream, bytes)| {
            String::from_utf8_lossy(bytes)
                .lines()
                .filter_map(|line| {
                    let (ts, text) = split_timestamp(line)?;
                    let mut text = text.trim_end().to_owned();
                    if text.len() > max_line_bytes {
                        let cut = (0..=max_line_bytes)
                            .rev()
                            .find(|i| text.is_char_boundary(*i))
                            .unwrap_or(0);
                        text.truncate(cut);
                    }
                    Some(LogLine {
                        ts: ts.to_owned(),
                        stream: stream.to_owned(),
                        line: text,
                    })
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(stream: u8, text: &str) -> Vec<u8> {
        let mut out = vec![stream, 0, 0, 0];
        out.extend((text.len() as u32).to_be_bytes());
        out.extend(text.as_bytes());
        out
    }

    #[test]
    fn frames_are_split_by_stream() {
        let mut body = frame(1, "2026-01-02T03:04:05.1Z started\n");
        body.extend(frame(2, "2026-01-02T03:04:06.1Z boom\n"));
        let lines = decode(&body, true, 100);
        assert_eq!(lines.len(), 2);
        assert_eq!(
            (lines[0].stream.as_str(), lines[0].line.as_str()),
            ("stdout", "started")
        );
        assert_eq!(
            (lines[1].stream.as_str(), lines[1].line.as_str()),
            ("stderr", "boom")
        );
    }

    #[test]
    fn truncated_frame_does_not_panic() {
        let mut body = frame(1, "2026-01-02T03:04:05.1Z partial line");
        body.truncate(body.len() - 5);
        body.extend([1, 0, 0]);
        assert!(decode(&body, true, 100).len() <= 2);
    }

    #[test]
    fn long_lines_are_cut_on_a_character_boundary() {
        let lines = decode("2026-01-02T03:04:05.1Z ééééé".as_bytes(), false, 3);
        assert_eq!(lines[0].line, "é");
    }
}
