//! Error bodies parsed as `JSON.parse` parses them. `serde_json` refuses text
//! JavaScript accepts (lone surrogate escapes, `1e400`, deep nesting), which
//! would change how a reply is classified.

use serde_json::{Map, Value};

/// Containers below this depth are checked and dropped. No lookup reads them.
const KEPT_DEPTH: usize = 16;

enum Open {
    Array(Option<Vec<Value>>),
    Object(Option<Map<String, Value>>, String),
}

struct Text<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Text<'_> {
    fn peek(&mut self) -> Option<u8> {
        while matches!(self.bytes.get(self.at), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
        self.bytes.get(self.at).copied()
    }

    fn take(&mut self, byte: u8) -> Option<()> {
        (self.peek()? == byte).then(|| self.at += 1)
    }

    fn word(&mut self, word: &str, value: Value) -> Option<Value> {
        self.bytes
            .get(self.at..)?
            .starts_with(word.as_bytes())
            .then(|| {
                self.at += word.len();
                value
            })
    }

    fn digits(&mut self) -> usize {
        let from = self.at;
        while self.bytes.get(self.at).is_some_and(u8::is_ascii_digit) {
            self.at += 1;
        }
        self.at - from
    }

    fn number(&mut self) -> Option<Value> {
        let from = self.at;
        let is = |text: &Self, any: &[u8]| text.bytes.get(text.at).is_some_and(|b| any.contains(b));
        if is(self, b"-") {
            self.at += 1;
        }
        let zero = is(self, b"0");
        let whole = self.digits();
        if whole == 0 || (zero && whole > 1) {
            return None;
        }
        if is(self, b".") {
            self.at += 1;
            if self.digits() == 0 {
                return None;
            }
        }
        if is(self, b"eE") {
            self.at += 1;
            if is(self, b"+-") {
                self.at += 1;
            }
            if self.digits() == 0 {
                return None;
            }
        }
        let text = std::str::from_utf8(&self.bytes[from..self.at]).ok()?;
        // An integer a double holds keeps its form; another is the double
        // JavaScript reads. `1e400` is Infinity to JavaScript, which `Value`
        // cannot hold: the largest number stands in, so that it is still a
        // number and not `null`.
        let whole = text.parse::<i64>().ok();
        Some(match whole.filter(|&n| crate::numbers::exact(n.into())) {
            Some(whole) => whole.into(),
            None => {
                let number = text.parse::<f64>().ok()?;
                number.clamp(f64::MIN, f64::MAX).into()
            }
        })
    }

    /// A lone surrogate becomes U+FFFD, as it does when JavaScript writes the
    /// string out as UTF-8.
    fn string(&mut self) -> Option<String> {
        self.take(b'"')?;
        let mut units: Vec<u16> = Vec::new();
        loop {
            let from = self.at;
            while !matches!(self.bytes.get(self.at)?, b'"' | b'\\' | 0..=0x1f) {
                self.at += 1;
            }
            let plain = std::str::from_utf8(&self.bytes[from..self.at]).ok()?;
            units.extend(plain.encode_utf16());
            match self.bytes[self.at] {
                b'"' => {
                    self.at += 1;
                    return Some(String::from_utf16_lossy(&units));
                }
                b'\\' => {
                    let escape = *self.bytes.get(self.at + 1)?;
                    self.at += 2;
                    units.push(match escape {
                        b'"' | b'\\' | b'/' => u16::from(escape),
                        b'b' => 8,
                        b'f' => 12,
                        b'n' => 10,
                        b'r' => 13,
                        b't' => 9,
                        b'u' => {
                            let hex = self.bytes.get(self.at..self.at + 4)?;
                            if !hex.iter().all(u8::is_ascii_hexdigit) {
                                return None;
                            }
                            self.at += 4;
                            u16::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?
                        }
                        _ => return None,
                    });
                }
                _ => return None,
            }
        }
    }

    fn key(&mut self) -> Option<String> {
        let key = self.string()?;
        self.take(b':')?;
        Some(key)
    }
}

/// What `JSON.parse(text)` returns, or `None` where it throws. It does not
/// recurse, so no depth of nesting fails.
pub(crate) fn parse(text: &str) -> Option<Value> {
    let mut text = Text {
        bytes: text.as_bytes(),
        at: 0,
    };
    let mut open: Vec<Open> = Vec::new();
    loop {
        let kept = open.len() < KEPT_DEPTH;
        let mut value = match text.peek()? {
            b'[' => {
                text.at += 1;
                if text.take(b']').is_none() {
                    open.push(Open::Array(kept.then(Vec::new)));
                    continue;
                }
                Value::Array(Vec::new())
            }
            b'{' => {
                text.at += 1;
                if text.take(b'}').is_none() {
                    let key = text.key()?;
                    open.push(Open::Object(kept.then(Map::new), key));
                    continue;
                }
                Value::Object(Map::new())
            }
            b'"' => Value::String(text.string()?),
            b't' => text.word("true", true.into())?,
            b'f' => text.word("false", false.into())?,
            b'n' => text.word("null", Value::Null)?,
            _ => text.number()?,
        };
        // Put the value in its container, and close every container it ends.
        loop {
            let Some(container) = open.last_mut() else {
                return text.peek().is_none().then_some(value);
            };
            let end = match container {
                Open::Array(items) => {
                    if let Some(items) = items {
                        items.push(value);
                    }
                    b']'
                }
                Open::Object(fields, key) => {
                    if let Some(fields) = fields {
                        fields.insert(std::mem::take(key), value);
                    }
                    b'}'
                }
            };
            if text.take(b',').is_some() {
                if let Open::Object(_, key) = container {
                    *key = text.key()?;
                }
                break;
            }
            text.take(end)?;
            value = match open.pop()? {
                Open::Array(items) => items.map_or(Value::Null, Value::Array),
                Open::Object(fields, _) => fields.map_or(Value::Null, Value::Object),
            };
        }
    }
}
