//! JavaScript regular expressions (no `u`, `s` or `m` flag), compiled for
//! Rust with the same meaning.
//!
//! The source is rewritten so no engine flag is needed:
//! - `\d`, `\w`, `\b` are ASCII, `\s` is JavaScript's white space list;
//! - `.` excludes the four JavaScript line terminators;
//! - without the `u` flag, `i` never matches a non-ASCII character against an
//!   ASCII one, so letters become two-character classes instead of `(?i)`;
//! - `{` and `[` that JavaScript reads literally are escaped.
//!
//! Text is widened before matching: a character outside the Basic Multilingual
//! Plane counts as two in JavaScript (`.{0,10}`, `[^x]`), so it is matched as
//! two placeholders.
//!
//! Anything not listed here is refused, never approximated.

use std::collections::HashMap;
use std::sync::OnceLock;

use crate::error::RulesError;

/// The longest text a pattern that backtracks is run on. The backtracking limit
/// bounds steps, not time; TypeScript has no such cap.
pub const MAX_BACKTRACKING_TEXT: usize = 32 * 1024;

/// The most backtracking steps of one search by a pattern with lookaround.
const BACKTRACK_LIMIT: usize = 100_000_000;

const SPACE: &str = "\\t\\n\\x{B}\\x{C}\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}";
const WORD: &str = "0-9A-Za-z_";
const DIGIT: &str = "0-9";

/// A compiled JavaScript pattern. `is_match` answers like `RegExp.test`.
#[derive(Debug, Clone)]
pub struct JsRegex {
    engine: Engine,
    source: String,
}

/// A pattern without lookaround runs in linear time on `regex`. The others
/// need backtracking.
#[derive(Debug, Clone)]
enum Engine {
    Linear(regex::Regex),
    Backtracking(Box<fancy_regex::Regex>),
}

impl JsRegex {
    /// Compiles `source` as `new RegExp(source, ignore_case ? "i" : "")`.
    pub fn new(source: &str, ignore_case: bool) -> Result<Self, String> {
        Self::with_backtrack_limit(source, ignore_case, BACKTRACK_LIMIT)
    }

    /// `new`, with another limit for a pattern that needs backtracking.
    pub fn with_backtrack_limit(
        source: &str,
        ignore_case: bool,
        limit: usize,
    ) -> Result<Self, String> {
        let failed = |error: &dyn std::fmt::Display| format!("/{source}/: {error}");
        let plain = translate(source, ignore_case, false)?;
        let engine = if plain.lookaround {
            let emulated = translate(source, ignore_case, true)?;
            let regex = fancy_regex::RegexBuilder::new(&emulated.text)
                .backtrack_limit(limit)
                .build()
                .map_err(|error| failed(&error))?;
            Engine::Backtracking(Box::new(regex))
        } else {
            Engine::Linear(regex::Regex::new(&plain.text).map_err(|error| failed(&error))?)
        };
        Ok(Self {
            engine,
            source: source.to_string(),
        })
    }

    /// Whether a search can pass the backtracking limit.
    pub(crate) fn backtracks(&self) -> bool {
        matches!(self.engine, Engine::Backtracking(_))
    }

    /// Whether the pattern matches anywhere in `text`. A search that passes the
    /// backtracking limit is an error, never "no match".
    pub fn is_match(&self, text: &str) -> Result<bool, RulesError> {
        let text = widen(text);
        match &self.engine {
            Engine::Linear(regex) => Ok(regex.is_match(&text)),
            Engine::Backtracking(_) if text.len() > MAX_BACKTRACKING_TEXT => {
                Err(RulesError::Unsupported(format!(
                    "text over {MAX_BACKTRACKING_TEXT} bytes against pattern /{}/",
                    self.source
                )))
            }
            Engine::Backtracking(regex) => regex
                .is_match(&text)
                .map_err(|_| RulesError::PatternLimit(self.source.clone())),
        }
    }
}

fn widen(text: &str) -> std::borrow::Cow<'_, str> {
    if text.chars().all(|c| (c as u32) <= 0xFFFF) {
        return text.into();
    }
    text.chars()
        .flat_map(|c| {
            if (c as u32) <= 0xFFFF {
                [Some(c), None]
            } else {
                [Some('\u{E000}'), Some('\u{E001}')]
            }
        })
        .flatten()
        .collect::<String>()
        .into()
}

fn literal(c: char) -> String {
    if c.is_ascii_alphanumeric() || c == ' ' || !c.is_ascii() {
        c.to_string()
    } else {
        format!("\\x{{{:X}}}", c as u32)
    }
}

/// JavaScript's case folding without the `u` flag: the one-character upper
/// case, unless that would take a non-ASCII character into ASCII.
fn canonical(c: char) -> char {
    // Pairs a newer Unicode than Node's added; Rust's tables may hold them.
    if matches!(
        c,
        '\u{277}'
            | '\u{27C}'
            | '\u{AB4B}'
            | '\u{AB4C}'
            | '\u{A7DD}'
            | '\u{A7E2}'
            | '\u{AB6C}'
            | '\u{AB6D}'
    ) {
        return c;
    }
    let mut upper = c.to_uppercase();
    match (upper.next(), upper.next()) {
        (Some(u), None) if c.is_ascii() || !u.is_ascii() => u,
        _ => c,
    }
}

/// The other characters the `i` flag treats as equal to `c`.
fn case_peers(c: char) -> impl Iterator<Item = char> {
    static CLASSES: OnceLock<HashMap<char, Vec<char>>> = OnceLock::new();
    CLASSES
        .get_or_init(|| {
            let mut classes: HashMap<char, Vec<char>> = HashMap::new();
            for c in '\0'..='\u{FFFF}' {
                classes.entry(canonical(c)).or_default().push(c);
            }
            classes.retain(|_, members| members.len() > 1);
            classes
        })
        .get(&canonical(c))
        .into_iter()
        .flatten()
        .copied()
        .filter(move |&peer| peer != c)
}

/// A character widened text cannot keep apart: one outside the Basic
/// Multilingual Plane, or one of the two that stand for it.
const PLACEHOLDERS: std::ops::RangeInclusive<char> = '\u{E000}'..='\u{E001}';

fn unrepresentable(low: char, high: char) -> bool {
    high > '\u{FFFF}' || (low <= *PLACEHOLDERS.end() && high >= *PLACEHOLDERS.start())
}

const UNREPRESENTABLE: &str =
    "a character outside the Basic Multilingual Plane, or U+E000 or U+E001, is not supported";

struct Source {
    chars: Vec<char>,
    at: usize,
}

impl Source {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.at).copied()
    }

    fn next(&mut self) -> Option<char> {
        let c = self.peek();
        self.at += usize::from(c.is_some());
        c
    }

    fn starts_with(&self, text: &str) -> bool {
        text.chars()
            .enumerate()
            .all(|(i, c)| self.chars.get(self.at + i) == Some(&c))
    }

    /// `{n}`, `{n,}` or `{n,m}` starting at the current `{`.
    fn quantifier(&self) -> Option<String> {
        // However long the numbers: JavaScript reads
        // `{0000000000000000000000000000001}` as a quantifier too. The search
        // stops at the first character no quantifier holds, so that many `{`
        // are not each searched to the end of the pattern.
        let after_digits = |from: usize| {
            let count = self.chars[from..]
                .iter()
                .take_while(|c| c.is_ascii_digit())
                .count();
            (count > 0).then_some(from + count)
        };
        let mut end = after_digits(self.at + 1)?;
        if self.chars.get(end) == Some(&',') {
            end = after_digits(end + 1).unwrap_or(end + 1);
        }
        (self.chars.get(end) == Some(&'}')).then(|| self.chars[self.at..=end].iter().collect())
    }
}

enum Escape {
    Char(char),
    Class(&'static str, bool),
    Boundary(bool),
}

fn escape(source: &mut Source, in_class: bool) -> Result<Escape, String> {
    let c = source.next().ok_or("pattern ends with a backslash")?;
    Ok(match c {
        'd' => Escape::Class(DIGIT, false),
        'D' => Escape::Class(DIGIT, true),
        'w' => Escape::Class(WORD, false),
        'W' => Escape::Class(WORD, true),
        's' => Escape::Class(SPACE, false),
        'S' => Escape::Class(SPACE, true),
        'b' if in_class => Escape::Char('\u{8}'),
        'b' => Escape::Boundary(false),
        'B' if !in_class => Escape::Boundary(true),
        't' => Escape::Char('\t'),
        'n' => Escape::Char('\n'),
        'r' => Escape::Char('\r'),
        'f' => Escape::Char('\u{C}'),
        'v' => Escape::Char('\u{B}'),
        c if c.is_ascii_alphanumeric() => {
            return Err(format!("escape \\{c} is not supported"));
        }
        c => Escape::Char(c),
    })
}

fn class(source: &mut Source, ignore_case: bool) -> Result<String, String> {
    let negated = source.peek() == Some('^');
    if negated {
        source.at += 1;
    }
    let mut body = String::new();
    loop {
        let c = source.next().ok_or("unterminated character class")?;
        if c == ']' {
            break;
        }
        let low = match c {
            '\\' => match escape(source, true)? {
                Escape::Char(c) => c,
                Escape::Class(set, false) => {
                    body.push_str(set);
                    continue;
                }
                Escape::Class(set, true) => {
                    body.push_str(&format!("[^{set}]"));
                    continue;
                }
                Escape::Boundary(_) => return Err("boundary inside a class".into()),
            },
            c => c,
        };
        let ranged = source.peek() == Some('-')
            && source
                .chars
                .get(source.at + 1)
                .is_some_and(|&next| next != ']');
        if !ranged {
            if unrepresentable(low, low) {
                return Err(UNREPRESENTABLE.into());
            }
            body.push_str(&literal(low));
            if ignore_case {
                body.extend(case_peers(low).map(literal));
            }
            continue;
        }
        source.at += 1;
        let high = match source.next().ok_or("unterminated range")? {
            '\\' => match escape(source, true)? {
                Escape::Char(c) => c,
                _ => return Err("a class escape cannot end a range".into()),
            },
            c => c,
        };
        if unrepresentable(low, high) {
            return Err(UNREPRESENTABLE.into());
        }
        body.push_str(&format!("{}-{}", literal(low), literal(high)));
        if ignore_case {
            let outside = (low..=high)
                .flat_map(case_peers)
                .filter(|peer| !(low..=high).contains(peer));
            body.extend(outside.map(literal));
        }
    }
    Ok(match (negated, body.is_empty()) {
        (false, true) => "(?!)".into(),
        (true, true) => "(?s:.)".into(),
        (false, false) => format!("[{body}]"),
        (true, false) => format!("[^{body}]"),
    })
}

struct Translated {
    text: String,
    lookaround: bool,
}

/// `emulate_boundaries` spells `\b` with lookarounds, for the engine that has
/// no ASCII word boundary.
fn translate(
    pattern: &str,
    ignore_case: bool,
    emulate_boundaries: bool,
) -> Result<Translated, String> {
    if pattern.chars().any(|c| unrepresentable(c, c)) {
        return Err(UNREPRESENTABLE.into());
    }
    let mut source = Source {
        chars: pattern.chars().collect(),
        at: 0,
    };
    let mut out = String::new();
    let mut lookaround = false;
    while let Some(c) = source.next() {
        match c {
            '\\' => match escape(&mut source, false)? {
                Escape::Char(c) => push_literal(&mut out, c, ignore_case),
                Escape::Class(set, negated) => {
                    out.push_str(if negated { "[^" } else { "[" });
                    out.push_str(set);
                    out.push(']');
                }
                Escape::Boundary(negated) if !emulate_boundaries => {
                    out.push_str(if negated { "(?-u:\\B)" } else { "(?-u:\\b)" });
                }
                Escape::Boundary(negated) => {
                    let (before, after) = (format!("(?<=[{WORD}])"), format!("(?=[{WORD}])"));
                    let (not_before, not_after) =
                        (format!("(?<![{WORD}])"), format!("(?![{WORD}])"));
                    if negated {
                        out.push_str(&format!("(?:{before}{after}|{not_before}{not_after})"));
                    } else {
                        out.push_str(&format!("(?:{before}{not_after}|{not_before}{after})"));
                    }
                }
            },
            '[' => {
                let class = class(&mut source, ignore_case)?;
                lookaround |= class == "(?!)";
                out.push_str(&class);
            }
            '.' => out.push_str("[^\\n\\r\\x{2028}\\x{2029}]"),
            '(' => {
                out.push('(');
                if source.peek() == Some('?') {
                    let prefix = ["?:", "?=", "?!", "?<=", "?<!", "?<"]
                        .into_iter()
                        .find(|prefix| source.starts_with(prefix))
                        .ok_or("unsupported group")?;
                    lookaround |= matches!(prefix, "?=" | "?!" | "?<=" | "?<!");
                    out.push_str(prefix);
                    source.at += prefix.len();
                    if prefix == "?<" {
                        loop {
                            let c = source.next().ok_or("unterminated group name")?;
                            out.push(c);
                            if c == '>' {
                                break;
                            }
                        }
                    }
                }
            }
            '{' => {
                source.at -= 1;
                match source.quantifier() {
                    Some(quantifier) => {
                        source.at += quantifier.chars().count();
                        out.push_str(&quantifier);
                    }
                    None => {
                        source.at += 1;
                        out.push_str(&literal('{'));
                    }
                }
            }
            ')' | '|' | '^' | '$' | '*' | '+' | '?' => out.push(c),
            c => push_literal(&mut out, c, ignore_case),
        }
    }
    Ok(Translated {
        text: out,
        lookaround,
    })
}

fn push_literal(out: &mut String, c: char, ignore_case: bool) {
    let peers: String = if ignore_case {
        case_peers(c).map(literal).collect()
    } else {
        String::new()
    };
    if peers.is_empty() {
        out.push_str(&literal(c));
    } else {
        out.push('[');
        out.push_str(&literal(c));
        out.push_str(&peers);
        out.push(']');
    }
}
