//! Server-sent events, fed in pieces cut anywhere.
//! Matches the parser the TypeScript client uses: an event is delivered only
//! when its blank line arrives, so a stream cut mid-event delivers nothing.

pub struct SseParser {
    /// Longest event kept in memory before the stream is rejected.
    limit: usize,
    line: Vec<u8>,
    data: Vec<u8>,
    has_data: bool,
    skip_lf: bool,
    seen_line: bool,
}

impl Default for SseParser {
    fn default() -> Self {
        Self::new(1024 * 1024)
    }
}

impl SseParser {
    pub fn new(limit: usize) -> Self {
        SseParser {
            limit,
            line: Vec::new(),
            data: Vec::new(),
            has_data: false,
            skip_lf: false,
            seen_line: false,
        }
    }

    /// Feeds bytes and returns the data of every event they completed.
    pub fn feed(&mut self, bytes: &[u8]) -> Result<Vec<String>, &'static str> {
        let mut events = Vec::new();
        for &byte in bytes {
            if std::mem::take(&mut self.skip_lf) && byte == b'\n' {
                continue;
            }
            match byte {
                b'\n' => self.end_line(&mut events),
                b'\r' => {
                    self.skip_lf = true;
                    self.end_line(&mut events);
                }
                _ => self.line.push(byte),
            }
            if self.line.len() + self.data.len() > self.limit {
                return Err("server-sent event is too large");
            }
        }
        Ok(events)
    }

    fn end_line(&mut self, events: &mut Vec<String>) {
        let mut line = std::mem::take(&mut self.line);
        if !std::mem::replace(&mut self.seen_line, true) && line.starts_with(b"\xEF\xBB\xBF") {
            line.drain(..3);
        }
        if line.is_empty() {
            if std::mem::take(&mut self.has_data) {
                let data = std::mem::take(&mut self.data);
                events.push(String::from_utf8_lossy(&data).into_owned());
            }
            return;
        }
        let (name, mut value) = match line.iter().position(|&b| b == b':') {
            Some(0) => return,
            Some(i) => (&line[..i], &line[i + 1..]),
            None => (&line[..], &line[..0]),
        };
        if name != b"data" {
            return;
        }
        if value.first() == Some(&b' ') {
            value = &value[1..];
        }
        if std::mem::replace(&mut self.has_data, true) {
            self.data.push(b'\n');
        }
        self.data.extend_from_slice(value);
    }
}

#[cfg(test)]
mod tests {
    use super::SseParser;

    fn all(pieces: &[&[u8]]) -> Vec<String> {
        let mut parser = SseParser::default();
        pieces
            .iter()
            .flat_map(|p| parser.feed(p).unwrap_or_default())
            .collect()
    }

    fn every_split(input: &[u8], expected: &[&str]) {
        assert_eq!(all(&[input]), expected);
        for i in 0..=input.len() {
            assert_eq!(
                all(&[&input[..i], &input[i..]]),
                expected,
                "split at byte {i}"
            );
            for j in i..=input.len() {
                assert_eq!(
                    all(&[&input[..i], &input[i..j], &input[j..]]),
                    expected,
                    "split at bytes {i} and {j}"
                );
            }
        }
        let bytes: Vec<&[u8]> = input.chunks(1).collect();
        assert_eq!(all(&bytes), expected);
    }

    #[test]
    fn lf() {
        every_split(b"data: a\n\ndata:{\"x\":1}\n\n", &["a", "{\"x\":1}"]);
    }

    #[test]
    fn crlf_and_cr() {
        every_split(b"data: a\r\n\r\ndata: b\r\rdata: c\n\n", &["a", "b", "c"]);
    }

    #[test]
    fn comments_and_other_fields() {
        every_split(b": keep-alive\n\nevent: x\nid: 1\ndata: a\n\n", &["a"]);
    }

    #[test]
    fn multi_line_data() {
        every_split(b"data: a\ndata: b\ndata\ndata:  c\n\n", &["a\nb\n\n c"]);
    }

    #[test]
    fn multi_byte_text_and_bom() {
        every_split(
            "\u{feff}data: h\u{e9} \u{1f600}\n\n".as_bytes(),
            &["h\u{e9} \u{1f600}"],
        );
    }

    #[test]
    fn cut_mid_event_delivers_nothing_more() {
        every_split(b"data: a\n\ndata: {\"id", &["a"]);
        every_split(b"data: a\n", &[]);
    }
}
