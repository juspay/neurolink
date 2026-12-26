//! JavaScript-compatible JSON values, `JSON.parse` and `JSON.stringify`.
//!
//! Strings are UTF-16 code units, numbers are `f64`, and object keys follow
//! JavaScript property order, so that the output bytes match Node's.

use std::collections::HashMap;

/// Deepest nesting accepted. Deeper documents are refused, never truncated.
pub const MAX_DEPTH: usize = 512;

/// A parsed JSON value with JavaScript semantics.
#[derive(Debug, Clone, PartialEq)]
pub enum JsValue {
    Null,
    Bool(bool),
    Number(f64),
    String(Vec<u16>),
    Array(Vec<JsValue>),
    /// Entries in JavaScript property order, keys unique.
    Object(Vec<(Vec<u16>, JsValue)>),
}

impl JsValue {
    /// `typeof value === "object" && value !== null`.
    pub fn is_container(&self) -> bool {
        matches!(self, JsValue::Array(_) | JsValue::Object(_))
    }

    /// Converts to `serde_json`. Lossy in two cases only: a lone surrogate
    /// becomes U+FFFD and a non-finite number becomes `null`.
    pub fn to_serde(&self) -> serde_json::Value {
        use serde_json::Value;
        match self {
            JsValue::Null => Value::Null,
            JsValue::Bool(b) => Value::Bool(*b),
            JsValue::Number(n) => number_to_serde(*n),
            JsValue::String(s) => Value::String(String::from_utf16_lossy(s)),
            JsValue::Array(items) => Value::Array(items.iter().map(JsValue::to_serde).collect()),
            JsValue::Object(entries) => Value::Object(
                entries
                    .iter()
                    .map(|(k, v)| (String::from_utf16_lossy(k), v.to_serde()))
                    .collect(),
            ),
        }
    }
}

fn number_to_serde(n: f64) -> serde_json::Value {
    const EXACT: f64 = 9_007_199_254_740_992.0;
    if n.fract() == 0.0 && n.abs() <= EXACT && !(n == 0.0 && n.is_sign_negative()) {
        return serde_json::Value::from(n as i64);
    }
    serde_json::Number::from_f64(n).map_or(serde_json::Value::Null, serde_json::Value::Number)
}

/// Why `JSON.parse` did not produce a value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParseError {
    Syntax,
    TooDeep,
}

/// `JSON.parse` over UTF-16 code units.
pub fn json_parse(text: &[u16]) -> Result<JsValue, ParseError> {
    let mut parser = Parser { text, i: 0 };
    parser.whitespace();
    let value = parser.value(0)?;
    parser.whitespace();
    if parser.i < text.len() {
        return Err(ParseError::Syntax);
    }
    Ok(value)
}

struct Parser<'a> {
    text: &'a [u16],
    i: usize,
}

impl Parser<'_> {
    fn peek(&self) -> Option<u16> {
        self.text.get(self.i).copied()
    }

    fn whitespace(&mut self) {
        while matches!(self.peek(), Some(0x20 | 0x09 | 0x0a | 0x0d)) {
            self.i += 1;
        }
    }

    fn eat(&mut self, c: u8) -> bool {
        let found = self.peek() == Some(u16::from(c));
        if found {
            self.i += 1;
        }
        found
    }

    fn literal(&mut self, word: &str, value: JsValue) -> Result<JsValue, ParseError> {
        for c in word.bytes() {
            if !self.eat(c) {
                return Err(ParseError::Syntax);
            }
        }
        Ok(value)
    }

    fn value(&mut self, depth: usize) -> Result<JsValue, ParseError> {
        match self.peek() {
            Some(c) if c == u16::from(b'{') => self.object(depth + 1),
            Some(c) if c == u16::from(b'[') => self.array(depth + 1),
            Some(c) if c == u16::from(b'"') => Ok(JsValue::String(self.string()?)),
            Some(c) if c == u16::from(b't') => self.literal("true", JsValue::Bool(true)),
            Some(c) if c == u16::from(b'f') => self.literal("false", JsValue::Bool(false)),
            Some(c) if c == u16::from(b'n') => self.literal("null", JsValue::Null),
            _ => self.number(),
        }
    }

    fn object(&mut self, depth: usize) -> Result<JsValue, ParseError> {
        if depth > MAX_DEPTH {
            return Err(ParseError::TooDeep);
        }
        self.i += 1;
        let mut entries: Vec<(Vec<u16>, JsValue)> = Vec::new();
        let mut seen: HashMap<Vec<u16>, usize> = HashMap::new();
        self.whitespace();
        if !self.eat(b'}') {
            loop {
                self.whitespace();
                if self.peek() != Some(u16::from(b'"')) {
                    return Err(ParseError::Syntax);
                }
                let key = self.string()?;
                self.whitespace();
                if !self.eat(b':') {
                    return Err(ParseError::Syntax);
                }
                self.whitespace();
                let value = self.value(depth)?;
                // A duplicate key keeps its first position and its last value.
                match seen.get(&key) {
                    Some(&at) => entries[at].1 = value,
                    None => {
                        seen.insert(key.clone(), entries.len());
                        entries.push((key, value));
                    }
                }
                self.whitespace();
                if self.eat(b'}') {
                    break;
                }
                if !self.eat(b',') {
                    return Err(ParseError::Syntax);
                }
            }
        }
        // Array-index keys come first, in numeric order (the sort is stable).
        entries.sort_by_key(|(k, _)| array_index(k).map_or((1, 0), |n| (0, n)));
        Ok(JsValue::Object(entries))
    }

    fn array(&mut self, depth: usize) -> Result<JsValue, ParseError> {
        if depth > MAX_DEPTH {
            return Err(ParseError::TooDeep);
        }
        self.i += 1;
        let mut items = Vec::new();
        self.whitespace();
        if self.eat(b']') {
            return Ok(JsValue::Array(items));
        }
        loop {
            self.whitespace();
            items.push(self.value(depth)?);
            self.whitespace();
            if self.eat(b']') {
                return Ok(JsValue::Array(items));
            }
            if !self.eat(b',') {
                return Err(ParseError::Syntax);
            }
        }
    }

    fn string(&mut self) -> Result<Vec<u16>, ParseError> {
        self.i += 1;
        let mut out = Vec::new();
        loop {
            let c = self.peek().ok_or(ParseError::Syntax)?;
            self.i += 1;
            match c {
                0x22 => return Ok(out),
                0x5c => {
                    let e = self.peek().ok_or(ParseError::Syntax)?;
                    self.i += 1;
                    out.push(match u8::try_from(e).map_err(|_| ParseError::Syntax)? {
                        b'"' => 0x22,
                        b'\\' => 0x5c,
                        b'/' => 0x2f,
                        b'b' => 0x08,
                        b'f' => 0x0c,
                        b'n' => 0x0a,
                        b'r' => 0x0d,
                        b't' => 0x09,
                        b'u' => self.hex4()?,
                        _ => return Err(ParseError::Syntax),
                    });
                }
                0..=0x1f => return Err(ParseError::Syntax),
                _ => out.push(c),
            }
        }
    }

    fn hex4(&mut self) -> Result<u16, ParseError> {
        let mut n: u32 = 0;
        for _ in 0..4 {
            let digit = self
                .peek()
                .and_then(|c| char::from_u32(u32::from(c)))
                .and_then(|c| c.to_digit(16))
                .ok_or(ParseError::Syntax)?;
            n = n * 16 + digit;
            self.i += 1;
        }
        u16::try_from(n).map_err(|_| ParseError::Syntax)
    }

    fn digits(&mut self, out: &mut String) -> usize {
        let mut count = 0;
        while let Some(c @ 0x30..=0x39) = self.peek() {
            out.push(char::from(c as u8));
            self.i += 1;
            count += 1;
        }
        count
    }

    fn number(&mut self) -> Result<JsValue, ParseError> {
        let mut s = String::new();
        if self.eat(b'-') {
            s.push('-');
        }
        if self.eat(b'0') {
            s.push('0');
        } else if self.digits(&mut s) == 0 {
            return Err(ParseError::Syntax);
        }
        if self.eat(b'.') {
            s.push('.');
            if self.digits(&mut s) == 0 {
                return Err(ParseError::Syntax);
            }
        }
        if self.eat(b'e') || self.eat(b'E') {
            s.push('e');
            if self.eat(b'-') {
                s.push('-');
            } else {
                self.eat(b'+');
            }
            if self.digits(&mut s) == 0 {
                return Err(ParseError::Syntax);
            }
        }
        // Correctly rounded, overflowing to infinity, as in JavaScript.
        s.parse()
            .map(JsValue::Number)
            .map_err(|_| ParseError::Syntax)
    }
}

/// The value of `key` when JavaScript treats it as an array index.
fn array_index(key: &[u16]) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key[0] == 0x30) {
        return None;
    }
    let mut n: u64 = 0;
    for &c in key {
        if !(0x30..=0x39).contains(&c) {
            return None;
        }
        n = n * 10 + u64::from(c - 0x30);
    }
    u32::try_from(n).ok().filter(|&n| n != u32::MAX)
}

/// `JSON.stringify` of a value, without indentation.
pub fn json_stringify(value: &JsValue) -> String {
    let mut out = String::new();
    write_value(&mut out, value);
    out
}

fn write_value(out: &mut String, value: &JsValue) {
    match value {
        JsValue::Null => out.push_str("null"),
        JsValue::Bool(true) => out.push_str("true"),
        JsValue::Bool(false) => out.push_str("false"),
        JsValue::Number(n) if n.is_finite() => {
            out.push_str(ryu_js::Buffer::new().format_finite(*n))
        }
        JsValue::Number(_) => out.push_str("null"),
        JsValue::String(s) => write_string(out, s),
        JsValue::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(out, item);
            }
            out.push(']');
        }
        JsValue::Object(entries) => {
            out.push('{');
            for (i, (key, item)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(out, key);
                out.push(':');
                write_value(out, item);
            }
            out.push('}');
        }
    }
}

/// `JSON.stringify` of one string. Lone surrogates are written as escapes, so
/// the result is always valid UTF-8.
pub(crate) fn write_string(out: &mut String, s: &[u16]) {
    out.push('"');
    for unit in char::decode_utf16(s.iter().copied()) {
        match unit {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok(c) if c < ' ' => push_escape(out, c as u16),
            Ok(c) => out.push(c),
            Err(e) => push_escape(out, e.unpaired_surrogate()),
        }
    }
    out.push('"');
}

fn push_escape(out: &mut String, unit: u16) {
    out.push_str("\\u");
    for shift in [12, 8, 4, 0] {
        let nibble = u32::from((unit >> shift) & 0xf);
        out.push(char::from_digit(nibble, 16).unwrap_or('0'));
    }
}
