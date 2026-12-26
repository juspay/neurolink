//! Keeps secrets in URLs out of error messages, as TypeScript's
//! `logSanitize.ts` does.

use std::collections::HashSet;
use std::sync::OnceLock;

// Every pattern here runs on `regex`, which is linear: redaction cannot give up
// part way through a text.
use regex::Regex;
use url::Url;

struct Patterns {
    url_start: Regex,
    next_url: Regex,
    port: Regex,
    ipv6: Regex,
    next_field: Regex,
    host: Regex,
    password_ahead: Regex,
    letter_or_number: Regex,
    in_text: Regex,
}

fn patterns() -> Option<&'static Patterns> {
    static PATTERNS: OnceLock<Option<Patterns>> = OnceLock::new();
    PATTERNS
        .get_or_init(|| {
            let compile = |source: &str| Regex::new(source).ok();
            // JavaScript's `\s`, spelled out.
            const SPACE: &str = "\t\n\u{B}\u{C}\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";
            Some(Patterns {
                url_start: compile(r"[a-zA-Z0-9+.\-]*:(?:\\?/){2}")?,
                next_url: compile(r"^[a-zA-Z][a-zA-Z0-9+.\-]{0,31}:(?:\\?/){2}")?,
                // Group 1 is the port; what follows it must not continue a name.
                port: compile(
                    r"^([0-9]{1,10}|\$\{[0-9A-Za-z_]{0,40}\}|\$[0-9A-Za-z_]{1,40}|\{{1,2}[0-9A-Za-z_]{0,40}\}{1,2}|<[0-9A-Za-z_]{0,40}>|%[A-Z_]{1,40}%|[A-Z_]{0,30}PORT[A-Z0-9_]{0,30})(?:[^0-9A-Za-z_.\-]|$)",
                )?,
                ipv6: compile(r"^\[[0-9A-Za-z_:.%]{0,64}\]")?,
                next_field: compile(r#"^(?:[0-9A-Za-z_.\-]{0,40}[=:]|["'{\[(<])"#)?,
                host: compile(
                    r"^(?:localhost|[0-9A-Za-z_\-]+(?:\.[0-9A-Za-z_\-]+)+)(?::[0-9]{1,10})?$",
                )?,
                password_ahead: compile(&format!(
                    r"^[\p{{L}}\p{{N}}_.%+'\-]{{0,64}}:[^{SPACE}/?#@]{{0,256}}@"
                ))?,
                // Without `u` on one UTF-16 unit: half a pair is neither.
                letter_or_number: compile(r"^[[\p{L}\p{N}]&&[\x{0}-\x{FFFF}]]")?,
                in_text: compile(&format!(
                    r#"(^|[^a-zA-Z0-9+.\-])([0-9+.\-]*)([a-zA-Z][a-zA-Z0-9+.\-]*://(?:[^{SPACE}/?#@:"'<>(),]*:[^{SPACE}/?#@,]*@)?[^{SPACE}"'<>)]+)"#
                ))?,
            })
        })
        .as_ref()
}

fn is_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}'
}

/// The first 200 UTF-16 units, with an ellipsis when something is cut.
fn truncate(text: String) -> String {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > 200 {
            // TypeScript keeps the first half of a pair cut in two. A lone
            // surrogate is held as U+FFFD, as `json.rs` holds one.
            let half = if units == 201 && c.len_utf16() == 2 {
                "\u{FFFD}"
            } else {
                ""
            };
            return format!("{}{half}…", &text[..at]);
        }
    }
    text
}

/// `//user:password@` replaced, in both the strict and the loose form.
fn redact_url_credentials(url: &str) -> String {
    let strict = strip_user_info(url, |c| c == '/');
    strip_user_info(&strict, |_| false)
}

/// Replaces `//…@` with `//***@`, up to the last `@` reachable without
/// crossing white space, a quote, a `stop` character or a second `//`.
fn strip_user_info(url: &str, stop: impl Fn(char) -> bool) -> String {
    let mut out = String::new();
    let mut rest = url;
    while let Some(open) = rest.find("//") {
        let body = &rest[open + 2..];
        let mut last_at = None;
        for (at, c) in body.char_indices() {
            if is_space(c) || "\"'<>".contains(c) || stop(c) || body[at..].starts_with("//") {
                break;
            }
            if c == '@' {
                last_at = Some(at);
            }
        }
        match last_at {
            Some(at) => {
                out.push_str(&rest[..open]);
                out.push_str("//***@");
                rest = &body[at + 1..];
            }
            None => {
                out.push_str(&rest[..=open]);
                rest = &rest[open + 1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// A URL reduced to scheme, host and path.
pub fn redact_url_for_error(url: &str) -> String {
    let Ok(parsed) = Url::parse(url) else {
        let bare = url.split(['?', '#']).next().unwrap_or("");
        return truncate(redact_url_credentials(bare));
    };
    let host = match (parsed.host_str(), parsed.port()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_string(),
        (None, _) => String::new(),
    };
    let path = parsed.path();
    if host.is_empty() && !path.starts_with('/') && parsed.scheme().len() != 1 {
        if let Some(at) = path.rfind('@') {
            return truncate(format!("[redacted]@{}", &path[at + 1..]));
        }
    }
    truncate(format!("{}://{host}{path}", parsed.scheme()))
}

pub(crate) fn redact_urls_in_text(text: &str) -> String {
    let Some(p) = patterns() else {
        return text.to_string();
    };
    let mut out = String::new();
    let mut done = 0;
    for found in p.in_text.captures_iter(text) {
        let (Some(all), Some(url)) = (found.get(0), found.get(3)) else {
            continue;
        };
        out.push_str(&text[done..url.start()]);
        out.push_str(&redact_url_for_error(url.as_str()));
        done = all.end();
    }
    out.push_str(&text[done..]);
    out
}

/// Whether `text` holds `://`, also as JSON writes it: `:\/\/`.
fn holds_url(text: &str) -> bool {
    text.match_indices(':').any(|(at, _)| {
        let mut rest = &text[at + 1..];
        (0..2).all(|_| {
            rest = rest.strip_prefix('\\').unwrap_or(rest);
            let found = rest.strip_prefix('/');
            rest = found.unwrap_or(rest);
            found.is_some()
        })
    })
}

struct Scan {
    from: usize,
    ipv6_end: usize,
    opened: Option<char>,
    last_at: Option<usize>,
    password: bool,
    port_end: Option<usize>,
    delimited: bool,
    stop: usize,
    last_break: Option<usize>,
}

/// The scanner over one text, by character position.
struct Text<'a> {
    p: &'static Patterns,
    text: &'a str,
    chars: Vec<char>,
    bytes: Vec<usize>,
}

struct Span {
    start: usize,
    end: usize,
    clean: String,
}

impl<'a> Text<'a> {
    fn new(text: &'a str) -> Option<Self> {
        let mut bytes: Vec<usize> = text.char_indices().map(|(i, _)| i).collect();
        bytes.push(text.len());
        Some(Self {
            p: patterns()?,
            text,
            chars: text.chars().collect(),
            bytes,
        })
    }

    fn get(&self, at: usize) -> Option<char> {
        self.chars.get(at).copied()
    }

    fn slice(&self, from: usize, to: usize) -> &'a str {
        &self.text[self.bytes[from]..self.bytes[to]]
    }

    fn position(&self, byte: usize) -> usize {
        self.bytes.partition_point(|&b| b < byte)
    }

    /// Where `regex` ends when it matches exactly at `at`.
    fn sticky(&self, regex: &Regex, at: usize) -> Option<usize> {
        let from = *self.bytes.get(at)?;
        let found = regex.captures(&self.text[from..])?;
        // A pattern with a group ends where the group does.
        let end = found.get(1).or_else(|| found.get(0))?.end();
        Some(self.position(from + end))
    }

    /// The rest of a name and then its password, from `at`. A `:` and a quote
    /// are a key and its value.
    fn password_ahead(&self, at: usize) -> bool {
        let Some(&from) = self.bytes.get(at) else {
            return false;
        };
        let rest = &self.text[from..];
        let excluded = ["mailto:", ":\"", ":'", ":`"];
        !excluded.iter().any(|start| rest.starts_with(start))
            && self.p.password_ahead.is_match(rest)
    }

    fn closes_url(&self, at: usize) -> bool {
        match self.get(at + 1) {
            None => true,
            Some(c) if is_space(c) || ",}]:)<>\"'".contains(c) => true,
            Some('.' | ';' | '!' | '?') => self.get(at + 2).is_none_or(is_space),
            Some(_) => false,
        }
    }

    fn starts_link_target(&self, at: usize) -> bool {
        self.get(at) == Some(']') && self.get(at + 1) == Some('(')
    }

    fn inside_password(&self, at: usize, scan: &mut Scan) -> bool {
        if scan.stop <= at {
            let mut next = at + 1;
            while let Some(c) = self.get(next) {
                if "@/?#".contains(c) || is_space(c) {
                    break;
                }
                if ",:;|=&".contains(c) {
                    scan.last_break = Some(next);
                }
                next += 1;
            }
            scan.stop = next;
        }
        self.get(scan.stop) == Some('@')
            && (scan.last_break.is_none_or(|b| b <= at)
                || self
                    .get(at + 1)
                    .is_some_and(|c| self.p.letter_or_number.is_match(c.encode_utf8(&mut [0; 4]))))
    }

    fn password_started(&self, at: usize, scan: &Scan) -> bool {
        scan.password
            && !scan.last_at.is_some_and(|last| {
                at - last <= 256 && self.p.host.is_match(self.slice(last + 1, at))
            })
    }

    fn ends_at_wrapper(&self, at: usize, scan: &mut Scan) -> bool {
        if scan.port_end.is_some_and(|end| at < end)
            || at < scan.ipv6_end
            || self.get(at + 1) == Some('@')
        {
            return false;
        }
        let Some(c) = self.get(at) else { return false };
        if !self.password_started(at, scan) {
            if scan.last_at.is_none() && scan.port_end.is_none() {
                return !self.password_ahead(at + 1);
            }
            return true;
        }
        if self.inside_password(at, scan) {
            return false;
        }
        Some(c) == scan.opened || (!"]}`*".contains(c) && self.closes_url(at))
    }

    fn ends_host(&self, at: usize, scan: &mut Scan) -> bool {
        if let Some(port_end) = scan.port_end {
            if at < port_end {
                return false;
            }
            if at == port_end {
                return true;
            }
        }
        if (scan.password && scan.last_at.is_none()) || scan.delimited {
            return false;
        }
        scan.delimited = true;
        let from = scan.last_at.map_or(scan.from, |last| last + 1);
        // UTF-16 units, as TypeScript counts them.
        if self.slice(from, at).encode_utf16().count() > 255 {
            return false;
        }
        scan.last_at.is_none() || self.p.host.is_match(self.slice(from, at))
    }

    fn ends_authority(&self, at: usize, special: bool, scan: &mut Scan) -> bool {
        let Some(c) = self.get(at) else { return true };
        if c == '\\' {
            return special || self.get(at + 1).is_some_and(|n| "/\"'\\nrt".contains(n));
        }
        if "/?#".contains(c) || is_space(c) || self.starts_link_target(at) {
            return true;
        }
        if "\"'`()[]{}<>*".contains(c) {
            return self.ends_at_wrapper(at, scan);
        }
        if ",;|&".contains(c) {
            return self.ends_host(at, scan)
                || self.sticky(&self.p.next_field, at + 1).is_some()
                || self.sticky(&self.p.next_url, at + 1).is_some();
        }
        false
    }

    fn url_end(&self, from: usize) -> usize {
        let mut query = false;
        let mut at = from;
        while let Some(c) = self.get(at).filter(|&c| !is_space(c)) {
            if c == '?' || c == '#' {
                query = true;
            } else if "\"')<>".contains(c) {
                if self.closes_url(at) {
                    break;
                }
            } else if !query
                && (self.starts_link_target(at)
                    || (",;|/".contains(c) && self.sticky(&self.p.next_url, at + 1).is_some()))
            {
                break;
            }
            at += 1;
        }
        at
    }

    fn bare_length(url: &str) -> usize {
        let trailing = if url.contains('[') {
            ".,;:!?)}\"'\\"
        } else {
            ".,;:!?)]}\"'\\"
        };
        url.trim_end_matches(|c| trailing.contains(c))
            .chars()
            .count()
    }

    fn secrets(&self) -> Vec<Span> {
        let mut spans = Vec::new();
        let mut search = 0;
        while let Some(found) = self.p.url_start.find_at(self.text, search) {
            search = found.end();
            // A match starts where a run of scheme characters does.
            let inside_run = self.text[..found.start()]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_ascii_alphanumeric() || "+.-".contains(c));
            if inside_run {
                continue;
            }
            let Some(scheme) = found.as_str().find(|c: char| c.is_ascii_alphabetic()) else {
                continue;
            };
            let named = &found.as_str()[scheme..];
            let name = named.split(':').next().unwrap_or("");
            if name.is_empty() {
                continue;
            }
            let start = self.position(found.start() + scheme);
            let authority = self.position(found.end());
            let special = ["http", "https", "ws", "wss", "ftp", "file"]
                .iter()
                .any(|s| s.eq_ignore_ascii_case(name));
            let mut scan = Scan {
                from: authority,
                ipv6_end: self.sticky(&self.p.ipv6, authority).unwrap_or(0),
                opened: start
                    .checked_sub(1)
                    .and_then(|i| self.get(i))
                    .and_then(closer_of),
                last_at: None,
                password: false,
                port_end: None,
                delimited: false,
                stop: 0,
                last_break: None,
            };
            let mut host = authority;
            let mut at = authority;
            while at < self.chars.len() && !self.ends_authority(at, special, &mut scan) {
                if self.chars[at] == '@' {
                    scan.last_at = Some(at);
                    scan.port_end = None;
                    scan.delimited = false;
                    host = at + 1;
                } else if self.chars[at] == ':'
                    && scan.last_at.is_none()
                    && !scan.password
                    && scan.port_end.is_none()
                    && self.get(scan.from) != Some('[')
                {
                    match self.sticky(&self.p.port, at + 1) {
                        Some(end) => scan.port_end = Some(end),
                        None => scan.password = true,
                    }
                }
                at += 1;
            }
            let stop = self.url_end(at);
            search = self.bytes[stop.max(authority)];
            let end = start + Self::bare_length(self.slice(start, stop));
            if end <= authority {
                continue;
            }
            let url = self.slice(start, end);
            let mut head = url.chars();
            let drive = head.next().is_some_and(|c| c.is_ascii_alphabetic())
                && head.as_str().starts_with("://\\");
            if drive {
                continue;
            }
            let rest = self.slice(host, end);
            let clean = format!(
                "{}{}",
                self.slice(start, authority),
                rest.split(['?', '#']).next().unwrap_or("")
            );
            if clean != url {
                spans.push(Span { start, end, clean });
            }
        }
        spans
    }

    fn replace(&self, spans: &[Span]) -> String {
        let mut out = String::new();
        let mut done = 0;
        for span in spans {
            out.push_str(self.slice(done, span.start));
            out.push_str(&span.clean);
            done = span.end;
        }
        out.push_str(self.slice(done, self.chars.len()));
        out
    }
}

fn closer_of(c: char) -> Option<char> {
    Some(match c {
        '\'' | '"' | '`' | '*' => c,
        '(' => ')',
        '<' => '>',
        '[' => ']',
        '{' => '}',
        _ => return None,
    })
}

/// `text` without the user info, query and fragment of any URL in it.
pub fn redact_url_secrets(text: &str) -> String {
    if !text.contains(['@', '?', '#']) || !holds_url(text) {
        return text.to_string();
    }
    match Text::new(text) {
        Some(scanned) => scanned.replace(&scanned.secrets()),
        None => text.to_string(),
    }
}

/// Removes from `text` the URL secrets that `quoted` also holds.
pub fn redact_quoted_url_secrets(text: &str, quoted: &str) -> String {
    if !holds_url(text) || !holds_url(quoted) {
        return text.to_string();
    }
    let (Some(ours), Some(theirs)) = (Text::new(text), Text::new(quoted)) else {
        return text.to_string();
    };
    // A set: a text may hold any number of URLs.
    let found: HashSet<&str> = theirs
        .secrets()
        .iter()
        .map(|span| theirs.slice(span.start, span.end))
        .collect();
    let spans: Vec<Span> = ours
        .secrets()
        .into_iter()
        .filter(|span| found.contains(ours.slice(span.start, span.end)))
        .collect();
    ours.replace(&spans)
}
