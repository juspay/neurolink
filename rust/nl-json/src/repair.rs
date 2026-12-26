//! Port of `jsonrepair` 3.14.0 (the non-streaming `jsonrepair` function), over
//! UTF-16 code units. The structure and the order of the checks follow the
//! original on purpose, including its quirks. See THIRD_PARTY_NOTICES.md.

use crate::value::{write_string, MAX_DEPTH};

/// Why a repair did not produce text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepairError {
    /// The library would throw on this input.
    Unrepairable,
    /// Nesting is deeper than [`MAX_DEPTH`].
    TooDeep,
}

/// What `text[i]` reads as past the end. It is not a UTF-16 code unit.
const END: u32 = 0x1_0000;

type Parsed = Result<bool, RepairError>;

/// `jsonrepair(text)`.
pub fn jsonrepair(text: &[u16]) -> Result<Vec<u16>, RepairError> {
    let mut r = Repairer {
        text,
        i: 0,
        out: Vec::with_capacity(text.len() + 16),
        containers: 0,
        calls: 0,
        concats: 0,
    };
    r.run()?;
    Ok(r.out)
}

struct Repairer<'a> {
    text: &'a [u16],
    i: usize,
    out: Vec<u16>,
    /// Open objects and arrays.
    containers: usize,
    /// Open `name(` calls and chained `+` strings, which also recurse.
    calls: usize,
    concats: usize,
}

fn is(c: u32, b: u8) -> bool {
    c == u32::from(b)
}

fn one_of(c: u32, set: &str) -> bool {
    set.bytes().any(|b| is(c, b))
}

fn is_digit(c: u32) -> bool {
    (0x30..=0x39).contains(&c)
}

fn is_hex(c: u32) -> bool {
    char::from_u32(c).is_some_and(|c| c.is_ascii_hexdigit())
}

fn is_delimiter(c: u32) -> bool {
    one_of(c, ",:[]/{}()\n+")
}

fn is_unquoted_delimiter(c: u32) -> bool {
    one_of(c, ",[]/{}\n+")
}

fn is_name_start(c: u32) -> bool {
    char::from_u32(c).is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
}

fn is_name_char(c: u32) -> bool {
    is_name_start(c) || is_digit(c)
}

fn is_whitespace(c: u32) -> bool {
    matches!(c, 0x20 | 0x0a | 0x09 | 0x0d)
}

fn is_special_whitespace(c: u32) -> bool {
    matches!(
        c,
        0xa0 | 0x180e | 0x2000..=0x200b | 0x202f | 0x205f | 0x3000 | 0xfeff
    )
}

fn is_double_quote_like(c: u32) -> bool {
    matches!(c, 0x22 | 0x201c | 0x201d)
}

fn is_single_quote_like(c: u32) -> bool {
    matches!(c, 0x27 | 0x2018 | 0x2019 | 0x60 | 0xb4)
}

fn is_quote(c: u32) -> bool {
    is_double_quote_like(c) || is_single_quote_like(c)
}

fn is_start_of_value(c: u32) -> bool {
    is_quote(c) || is_name_char(c) && !is(c, b'$') || one_of(c, "[{-")
}

fn is_url_char(c: u32) -> bool {
    char::from_u32(c)
        .is_some_and(|c| c.is_ascii_alphanumeric() || "-._~:/?#@!$&'()*+;=".contains(c))
}

/// `/^(http|https|ftp|mailto|file|data|irc):\/\/$/`
fn is_url_start(s: &[u16]) -> bool {
    ["http", "https", "ftp", "mailto", "file", "data", "irc"]
        .iter()
        .any(|scheme| {
            s.len() == scheme.len() + 3
                && s.iter()
                    .copied()
                    .eq(scheme.bytes().chain(*b"://").map(u16::from))
        })
}

fn push_str(out: &mut Vec<u16>, s: &str) {
    out.extend(s.encode_utf16());
}

/// `insertBeforeLastWhitespace`
fn insert_before_last_whitespace(s: &mut Vec<u16>, c: u8) {
    let mut index = s.len();
    while index > 0 && is_whitespace(u32::from(s[index - 1])) {
        index -= 1;
    }
    s.insert(index, u16::from(c));
}

/// `stripLastOccurrence`
fn strip_last(s: &mut Vec<u16>, c: u8, strip_remaining: bool) {
    if let Some(index) = s.iter().rposition(|&u| u == u16::from(c)) {
        if strip_remaining {
            s.truncate(index);
        } else {
            s.remove(index);
        }
    }
}

/// `/[,\n][ \t\r]*$/`
fn ends_with_comma_or_newline(s: &[u16]) -> bool {
    s.iter()
        .rev()
        .map(|&u| u32::from(u))
        .find(|&c| !one_of(c, " \t\r"))
        .is_some_and(|c| one_of(c, ",\n"))
}

impl Repairer<'_> {
    fn at(&self, i: usize) -> u32 {
        self.text.get(i).map_or(END, |&u| u32::from(u))
    }

    fn cur(&self) -> u32 {
        self.at(self.i)
    }

    fn len(&self) -> usize {
        self.text.len()
    }

    /// `text.substring(from, to)` with both ends clamped to the text.
    fn slice(&self, from: usize, to: usize) -> &[u16] {
        let to = to.min(self.len());
        &self.text[from.min(to)..to]
    }

    /// One more level of one kind of recursion. A scalar is not a level.
    fn enter(level: &mut usize) -> Result<(), RepairError> {
        *level += 1;
        if *level > MAX_DEPTH {
            return Err(RepairError::TooDeep);
        }
        Ok(())
    }

    fn run(&mut self) -> Result<(), RepairError> {
        self.markdown_code_block(&["```", "[```", "{```"]);
        if !self.value()? {
            return Err(RepairError::Unrepairable);
        }
        self.markdown_code_block(&["```", "```]", "```}"]);
        let comma = self.character(b',');
        if comma {
            self.whitespace_and_comments(true);
        }
        if is_start_of_value(self.cur()) && ends_with_comma_or_newline(&self.out) {
            // Looks like newline delimited JSON: wrap it in an array.
            if !comma {
                insert_before_last_whitespace(&mut self.out, b',');
            }
            self.newline_delimited()?;
        } else if comma {
            strip_last(&mut self.out, b',', false);
        }
        // Redundant end brackets.
        while one_of(self.cur(), "}]") {
            self.i += 1;
            self.whitespace_and_comments(true);
        }
        if self.i >= self.len() {
            Ok(())
        } else {
            Err(RepairError::Unrepairable)
        }
    }

    fn value(&mut self) -> Parsed {
        self.whitespace_and_comments(true);
        let processed = self.object()?
            || self.array()?
            || self.string()?
            || self.number()
            || self.keywords()
            || self.unquoted_string(false)?
            || self.regex();
        self.whitespace_and_comments(true);
        Ok(processed)
    }

    fn whitespace_and_comments(&mut self, skip_newline: bool) {
        self.whitespace(skip_newline);
        // Two comments with nothing between them: only the first is skipped.
        while self.comment() && self.whitespace(skip_newline) {}
    }

    fn whitespace(&mut self, skip_newline: bool) -> bool {
        let before = self.out.len();
        loop {
            let c = self.cur();
            if is_whitespace(c) && (skip_newline || c != 0x0a) {
                self.out.push(c as u16);
            } else if is_special_whitespace(c) {
                self.out.push(0x20);
            } else {
                break;
            }
            self.i += 1;
        }
        self.out.len() > before
    }

    fn comment(&mut self) -> bool {
        if !is(self.cur(), b'/') {
            return false;
        }
        if is(self.at(self.i + 1), b'*') {
            while self.i < self.len() && !(is(self.cur(), b'*') && is(self.at(self.i + 1), b'/')) {
                self.i += 1;
            }
            // May move past the end, as the original does.
            self.i += 2;
            return true;
        }
        if is(self.at(self.i + 1), b'/') {
            while self.i < self.len() && !is(self.cur(), b'\n') {
                self.i += 1;
            }
            return true;
        }
        false
    }

    fn markdown_code_block(&mut self, fences: &[&str]) {
        self.whitespace(true);
        let fence = fences.iter().find(|fence| {
            fence
                .bytes()
                .enumerate()
                .all(|(k, b)| is(self.at(self.i + k), b))
        });
        let Some(fence) = fence else {
            return;
        };
        self.i += fence.len();
        if is_name_start(self.cur()) {
            while is_name_char(self.cur()) {
                self.i += 1;
            }
        }
        self.whitespace_and_comments(true);
    }

    fn character(&mut self, c: u8) -> bool {
        let found = is(self.cur(), c);
        if found {
            self.out.push(u16::from(c));
            self.i += 1;
        }
        found
    }

    fn skip(&mut self, c: u8) -> bool {
        let found = is(self.cur(), c);
        if found {
            self.i += 1;
        }
        found
    }

    fn skip_ellipsis(&mut self) {
        self.whitespace_and_comments(true);
        if (0..3).all(|k| is(self.at(self.i + k), b'.')) {
            self.i += 3;
            self.whitespace_and_comments(true);
            self.skip(b',');
        }
    }

    fn object(&mut self) -> Parsed {
        if !is(self.cur(), b'{') {
            return Ok(false);
        }
        Self::enter(&mut self.containers)?;
        self.out.push(u16::from(b'{'));
        self.i += 1;
        self.whitespace_and_comments(true);
        if self.skip(b',') {
            self.whitespace_and_comments(true);
        }
        let mut initial = true;
        while self.i < self.len() && !is(self.cur(), b'}') {
            if initial {
                initial = false;
            } else {
                if !self.character(b',') {
                    insert_before_last_whitespace(&mut self.out, b',');
                }
                self.whitespace_and_comments(true);
            }
            self.skip_ellipsis();
            if !(self.string()? || self.unquoted_string(true)?) {
                if self.cur() == END || one_of(self.cur(), "{}[]") {
                    strip_last(&mut self.out, b',', false);
                } else {
                    return Err(RepairError::Unrepairable);
                }
                break;
            }
            self.whitespace_and_comments(true);
            let colon = self.character(b':');
            let truncated = self.i >= self.len();
            if !colon {
                if is_start_of_value(self.cur()) || truncated {
                    insert_before_last_whitespace(&mut self.out, b':');
                } else {
                    return Err(RepairError::Unrepairable);
                }
            }
            if !self.value()? {
                if colon || truncated {
                    push_str(&mut self.out, "null");
                } else {
                    return Err(RepairError::Unrepairable);
                }
            }
        }
        if is(self.cur(), b'}') {
            self.out.push(u16::from(b'}'));
            self.i += 1;
        } else {
            insert_before_last_whitespace(&mut self.out, b'}');
        }
        self.containers -= 1;
        Ok(true)
    }

    fn array(&mut self) -> Parsed {
        if !is(self.cur(), b'[') {
            return Ok(false);
        }
        Self::enter(&mut self.containers)?;
        self.out.push(u16::from(b'['));
        self.i += 1;
        self.whitespace_and_comments(true);
        if self.skip(b',') {
            self.whitespace_and_comments(true);
        }
        let mut initial = true;
        while self.i < self.len() && !is(self.cur(), b']') {
            if initial {
                initial = false;
            } else if !self.character(b',') {
                insert_before_last_whitespace(&mut self.out, b',');
            }
            self.skip_ellipsis();
            if !self.value()? {
                strip_last(&mut self.out, b',', false);
                break;
            }
        }
        if is(self.cur(), b']') {
            self.out.push(u16::from(b']'));
            self.i += 1;
        } else {
            insert_before_last_whitespace(&mut self.out, b']');
        }
        self.containers -= 1;
        Ok(true)
    }

    fn newline_delimited(&mut self) -> Result<(), RepairError> {
        let mut initial = true;
        loop {
            if initial {
                initial = false;
            } else if !self.character(b',') {
                insert_before_last_whitespace(&mut self.out, b',');
            }
            if !self.value()? {
                break;
            }
        }
        strip_last(&mut self.out, b',', false);
        self.out.splice(0..0, [u16::from(b'['), u16::from(b'\n')]);
        push_str(&mut self.out, "\n]");
        Ok(())
    }

    fn prev_non_whitespace(&self, mut i: usize) -> usize {
        while i > 0 && is_whitespace(self.at(i)) {
            i -= 1;
        }
        i
    }

    /// `parseString`. The original restarts itself by tail recursion with
    /// `stopAtDelimiter` or `stopAtIndex`; here the restart is a loop.
    fn string(&mut self) -> Parsed {
        let mut skip_escapes = is(self.cur(), b'\\');
        if skip_escapes {
            // The first escape character is dropped, even if no quote follows.
            self.i += 1;
        }
        if !is_quote(self.cur()) {
            return Ok(false);
        }
        let quote = self.cur();
        let is_end_quote = |c: u32| {
            if quote == 0x22 {
                c == 0x22
            } else if quote == 0x27 {
                c == 0x27
            } else if is_single_quote_like(quote) {
                is_single_quote_like(c)
            } else {
                is_double_quote_like(c)
            }
        };
        let i_before = self.i;
        let o_before = self.out.len();
        let mut stop_at_delimiter = false;
        let mut stop_at_index: Option<usize> = None;

        'restart: loop {
            self.i = i_before;
            self.out.truncate(o_before);
            let mut s: Vec<u16> = vec![0x22];
            self.i += 1;
            loop {
                if self.i >= self.len() {
                    // Missing end quote.
                    let prev = self.prev_non_whitespace(self.i - 1);
                    // `charAt` past the end is "", which counts as a delimiter.
                    if !stop_at_delimiter && (self.at(prev) == END || is_delimiter(self.at(prev))) {
                        stop_at_delimiter = true;
                        stop_at_index = None;
                        skip_escapes = false;
                        continue 'restart;
                    }
                    insert_before_last_whitespace(&mut s, b'"');
                    self.out.append(&mut s);
                    return Ok(true);
                }
                if stop_at_index == Some(self.i) {
                    insert_before_last_whitespace(&mut s, b'"');
                    self.out.append(&mut s);
                    return Ok(true);
                }
                let c = self.cur();
                if is_end_quote(c) {
                    let i_quote = self.i;
                    let o_quote = s.len();
                    s.push(0x22);
                    self.i += 1;
                    self.out.extend_from_slice(&s);
                    self.whitespace_and_comments(false);
                    let next = self.cur();
                    if stop_at_delimiter
                        || self.i >= self.len()
                        || is_delimiter(next)
                        || is_quote(next)
                        || is_digit(next)
                    {
                        self.concatenated_string()?;
                        return Ok(true);
                    }
                    let i_prev = self.prev_non_whitespace(i_quote - 1);
                    let prev = self.at(i_prev);
                    if is(prev, b',') {
                        // The same stop index again never terminates in the
                        // original: it overflows the stack and throws.
                        if stop_at_index == Some(i_prev) {
                            return Err(RepairError::Unrepairable);
                        }
                        stop_at_delimiter = false;
                        stop_at_index = Some(i_prev);
                        skip_escapes = false;
                        continue 'restart;
                    }
                    if is_delimiter(prev) {
                        stop_at_delimiter = true;
                        stop_at_index = None;
                        skip_escapes = false;
                        continue 'restart;
                    }
                    // An unescaped quote inside the string.
                    self.out.truncate(o_before);
                    self.i = i_quote + 1;
                    s.insert(o_quote, 0x5c);
                } else if stop_at_delimiter && is_unquoted_delimiter(c) {
                    if is(self.at(self.i - 1), b':')
                        && is_url_start(self.slice(i_before + 1, self.i + 2))
                    {
                        while is_url_char(self.cur()) {
                            s.push(self.cur() as u16);
                            self.i += 1;
                        }
                    }
                    insert_before_last_whitespace(&mut s, b'"');
                    self.out.append(&mut s);
                    self.concatenated_string()?;
                    return Ok(true);
                } else if is(c, b'\\') {
                    let next = self.at(self.i + 1);
                    if one_of(next, "\"\\/bfnrt") {
                        s.push(0x5c);
                        s.push(next as u16);
                        self.i += 2;
                    } else if is(next, b'u') {
                        let mut j = 2;
                        while j < 6 && is_hex(self.at(self.i + j)) {
                            j += 1;
                        }
                        if j == 6 {
                            s.extend_from_slice(self.slice(self.i, self.i + 6));
                            self.i += 6;
                        } else if self.i + j >= self.len() {
                            // Truncated unicode escape at the end: drop it.
                            self.i = self.len();
                        } else {
                            return Err(RepairError::Unrepairable);
                        }
                    } else if is(next, b'\n') {
                        push_str(&mut s, "\\n");
                        self.i += 2;
                    } else {
                        // Invalid escape: remove the backslash.
                        if next != END {
                            s.push(next as u16);
                        }
                        self.i += 2;
                    }
                } else {
                    if is(c, b'"') && !(self.i > 0 && is(self.at(self.i - 1), b'\\')) {
                        push_str(&mut s, "\\\"");
                    } else {
                        match c {
                            0x08 => push_str(&mut s, "\\b"),
                            0x0c => push_str(&mut s, "\\f"),
                            0x0a => push_str(&mut s, "\\n"),
                            0x0d => push_str(&mut s, "\\r"),
                            0x09 => push_str(&mut s, "\\t"),
                            _ if c < 0x20 => return Err(RepairError::Unrepairable),
                            _ => s.push(c as u16),
                        }
                    }
                    self.i += 1;
                }
                if skip_escapes {
                    self.skip(b'\\');
                }
            }
        }
    }

    /// `"hello" + "world"`
    fn concatenated_string(&mut self) -> Result<(), RepairError> {
        self.whitespace_and_comments(true);
        while is(self.cur(), b'+') {
            self.i += 1;
            self.whitespace_and_comments(true);
            // Drop the end quote of the first string.
            strip_last(&mut self.out, b'"', true);
            let start = self.out.len();
            Self::enter(&mut self.concats)?;
            let parsed = self.string()?;
            self.concats -= 1;
            if parsed {
                if start < self.out.len() {
                    self.out.remove(start);
                }
            } else {
                insert_before_last_whitespace(&mut self.out, b'"');
            }
        }
        Ok(())
    }

    fn at_end_of_number(&self) -> bool {
        self.i >= self.len() || is_delimiter(self.cur()) || is_whitespace(self.cur())
    }

    /// A number cut off after `.`, `-` or `e` gets a `0`.
    fn number_cut_off(&mut self, start: usize) -> bool {
        let part = &self.text[start..self.i.min(self.text.len())];
        self.out.extend_from_slice(part);
        self.out.push(0x30);
        true
    }

    fn digits(&mut self) {
        while is_digit(self.cur()) {
            self.i += 1;
        }
    }

    fn number(&mut self) -> bool {
        let start = self.i;
        if is(self.cur(), b'-') {
            self.i += 1;
            if self.at_end_of_number() {
                return self.number_cut_off(start);
            }
            if !is_digit(self.cur()) {
                self.i = start;
                return false;
            }
        }
        self.digits();
        if is(self.cur(), b'.') {
            self.i += 1;
            if self.at_end_of_number() {
                return self.number_cut_off(start);
            }
            if !is_digit(self.cur()) {
                self.i = start;
                return false;
            }
            self.digits();
        }
        if one_of(self.cur(), "eE") {
            self.i += 1;
            if one_of(self.cur(), "-+") {
                self.i += 1;
            }
            if self.at_end_of_number() {
                return self.number_cut_off(start);
            }
            if !is_digit(self.cur()) {
                self.i = start;
                return false;
            }
            self.digits();
        }
        if !self.at_end_of_number() {
            self.i = start;
            return false;
        }
        if self.i <= start {
            return false;
        }
        let num = &self.text[start..self.i.min(self.text.len())];
        // Leading zeros are kept by turning the number into a string.
        let quoted = num.len() > 1 && num[0] == 0x30 && is_digit(u32::from(num[1]));
        if quoted {
            self.out.push(0x22);
        }
        self.out.extend_from_slice(num);
        if quoted {
            self.out.push(0x22);
        }
        true
    }

    fn keywords(&mut self) -> bool {
        [
            ("true", "true"),
            ("false", "false"),
            ("null", "null"),
            ("True", "true"),
            ("False", "false"),
            ("None", "null"),
        ]
        .iter()
        .any(|(name, value)| {
            let found = name
                .bytes()
                .enumerate()
                .all(|(k, b)| is(self.at(self.i + k), b));
            if found {
                push_str(&mut self.out, value);
                self.i += name.len();
            }
            found
        })
    }

    fn push_json_string(&mut self, from: usize, to: usize) {
        let mut quoted = String::new();
        write_string(&mut quoted, self.slice(from, to));
        push_str(&mut self.out, &quoted);
    }

    fn unquoted_string(&mut self, is_key: bool) -> Parsed {
        let start = self.i;
        if is_name_start(self.cur()) {
            while is_name_char(self.cur()) {
                self.i += 1;
            }
            let mut j = self.i;
            while is_whitespace(self.at(j)) {
                j += 1;
            }
            if is(self.at(j), b'(') {
                // A function call such as NumberLong("2") or callback({...});
                self.i = j + 1;
                Self::enter(&mut self.calls)?;
                self.value()?;
                self.calls -= 1;
                if self.skip(b')') {
                    self.skip(b';');
                }
                return Ok(true);
            }
        }
        while self.i < self.len()
            && !is_unquoted_delimiter(self.cur())
            && !is_quote(self.cur())
            && !(is_key && is(self.cur(), b':'))
        {
            self.i += 1;
        }
        if self.i > 0
            && is(self.at(self.i - 1), b':')
            && is_url_start(self.slice(start, self.i + 2))
        {
            while is_url_char(self.cur()) {
                self.i += 1;
            }
        }
        if self.i <= start {
            return Ok(false);
        }
        while self.i > 0 && is_whitespace(self.at(self.i - 1)) {
            self.i -= 1;
        }
        let undefined = self
            .slice(start, self.i)
            .iter()
            .copied()
            .eq("undefined".encode_utf16());
        if undefined {
            push_str(&mut self.out, "null");
        } else {
            self.push_json_string(start, self.i);
        }
        // A missing start quote: skip the end quote.
        if is(self.cur(), b'"') {
            self.i += 1;
        }
        Ok(true)
    }

    fn regex(&mut self) -> bool {
        if !is(self.cur(), b'/') {
            return false;
        }
        let start = self.i;
        self.i += 1;
        while self.i < self.len() && (!is(self.cur(), b'/') || is(self.at(self.i - 1), b'\\')) {
            self.i += 1;
        }
        self.i += 1;
        self.push_json_string(start, self.i);
        true
    }
}
