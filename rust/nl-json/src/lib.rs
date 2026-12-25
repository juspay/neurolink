//! A Rust copy of NeuroLink's `coerceJsonToSchema`: turns model text into
//! valid JSON and says whether it had to repair it or salvage a truncated
//! document. The contract it matches is written out in README.md.

mod repair;
mod schema;
mod value;

pub use repair::{jsonrepair, RepairError};
pub use schema::{schema_accepts, schema_confirms, Schema, Verdict};
pub use value::{json_parse, json_stringify, JsValue, ParseError, MAX_DEPTH};

use std::collections::HashSet;

/// Bounds the nested-string unwrap.
const MAX_NESTED_UNWRAP_DEPTH: usize = 6;
/// Bounds the back-off on a truncated root.
const MAX_SALVAGE_TRIMS: usize = 8;

/// A recovered object or array.
#[derive(Debug, Clone, PartialEq)]
pub struct Coerced {
    /// `JSON.stringify(structured_data)`.
    pub content: String,
    pub structured_data: JsValue,
    /// The text had to be changed to parse (`jsonRepaired`).
    pub repaired: bool,
    /// The value may be partial (`jsonTruncated`).
    pub truncated: bool,
}

/// The input is outside what this crate supports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoerceError {
    /// Nesting is deeper than [`MAX_DEPTH`].
    TooDeep,
}

impl std::fmt::Display for CoerceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "JSON nesting is deeper than {MAX_DEPTH} levels")
    }
}

impl std::error::Error for CoerceError {}

/// Decision of [`recover_scalar_root`].
#[derive(Debug, Clone, PartialEq)]
pub enum ScalarRecovery {
    Empty,
    Nullish,
    Accepted(JsValue),
    Rejected(JsValue),
    NotJson,
}

/// `recoverScalarRoot`: the whole text as strict JSON, gated by the schema.
pub fn recover_scalar_root(text: &[u16], schema: &Schema) -> Result<ScalarRecovery, CoerceError> {
    Ok(match json_parse(text) {
        Err(ParseError::TooDeep) => return Err(CoerceError::TooDeep),
        Err(ParseError::Syntax) => ScalarRecovery::NotJson,
        Ok(JsValue::String(s)) if s.is_empty() => ScalarRecovery::Empty,
        Ok(JsValue::Null) => ScalarRecovery::Nullish,
        Ok(value) if schema_accepts(schema, &value) => ScalarRecovery::Accepted(value),
        Ok(value) => ScalarRecovery::Rejected(value),
    })
}

/// The characters `String.prototype.trim` removes.
fn is_js_space(c: u16) -> bool {
    matches!(
        c,
        0x09..=0x0d
            | 0x20
            | 0xa0
            | 0x1680
            | 0x2000..=0x200a
            | 0x2028
            | 0x2029
            | 0x202f
            | 0x205f
            | 0x3000
            | 0xfeff
    )
}

fn js_trim(s: &[u16]) -> &[u16] {
    let start = s.iter().position(|&c| !is_js_space(c));
    let end = s.iter().rposition(|&c| !is_js_space(c));
    match (start, end) {
        (Some(start), Some(end)) => &s[start..=end],
        _ => &[],
    }
}

fn starts_and_ends(s: &[u16], open: u8, close: u8) -> bool {
    s.first() == Some(&u16::from(open)) && s.last() == Some(&u16::from(close))
}

/// `nextBalancedJsonSpan`: the first balanced object or array at or after
/// `from`, as `(start, end)`.
fn next_balanced_span(text: &[u16], from: usize) -> Option<(usize, usize)> {
    for start in from..text.len() {
        let open = text[start];
        let close = match open {
            0x7b => 0x7d,
            0x5b => 0x5d,
            _ => continue,
        };
        let mut depth = 0usize;
        let mut in_string = false;
        let mut escaped = false;
        for (i, &c) in text.iter().enumerate().skip(start) {
            if escaped {
                escaped = false;
            } else if c == 0x5c {
                escaped = true;
            } else if c == 0x22 {
                in_string = !in_string;
            } else if in_string {
            } else if c == open {
                depth += 1;
            } else if c == close {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some((start, i + 1));
                }
            }
        }
    }
    None
}

fn parse(text: &[u16]) -> Result<Option<JsValue>, CoerceError> {
    match json_parse(text) {
        Ok(value) => Ok(Some(value)),
        Err(ParseError::Syntax) => Ok(None),
        Err(ParseError::TooDeep) => Err(CoerceError::TooDeep),
    }
}

/// `parseOrRepair`: the value, and whether the text had to change.
fn parse_or_repair(candidate: &[u16]) -> Result<Option<(JsValue, bool)>, CoerceError> {
    if let Some(value) = parse(candidate)? {
        return Ok(Some((value, false)));
    }
    let repaired = match jsonrepair(candidate) {
        Ok(repaired) => repaired,
        Err(RepairError::Unrepairable) => return Ok(None),
        Err(RepairError::TooDeep) => return Err(CoerceError::TooDeep),
    };
    let changed = repaired != candidate;
    Ok(parse(&repaired)?.map(|value| (value, changed)))
}

/// `salvageTruncatedRoot`: back off to earlier `,` `}` `]` boundaries.
fn salvage_truncated_root(span: &[u16]) -> Result<Option<JsValue>, CoerceError> {
    let mut candidate = span;
    for _ in 0..MAX_SALVAGE_TRIMS {
        if candidate.len() <= 1 {
            break;
        }
        let cut = candidate
            .iter()
            .rposition(|&c| matches!(c, 0x2c | 0x7d | 0x5d));
        let Some(cut) = cut.filter(|&cut| cut > 0) else {
            break;
        };
        candidate = &candidate[..cut];
        if let Some((value, _)) = parse_or_repair(candidate)? {
            if value.is_container() {
                return Ok(Some(value));
            }
        }
    }
    Ok(None)
}

/// `deepUnwrapJsonStrings`: replaces stringified objects and arrays in fields.
/// Returns `None` when nothing changed.
fn deep_unwrap(value: &JsValue, depth: usize) -> Option<JsValue> {
    if depth > MAX_NESTED_UNWRAP_DEPTH {
        return None;
    }
    match value {
        JsValue::String(s) => {
            let s = js_trim(s);
            if starts_and_ends(s, b'{', b'}') || starts_and_ends(s, b'[', b']') {
                // The parsed layer is not descended into. A field nested too
                // deeply stays a string.
                parse(s).ok().flatten().filter(JsValue::is_container)
            } else {
                None
            }
        }
        JsValue::Array(items) => {
            let mut changed = false;
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let next = deep_unwrap(item, depth + 1);
                changed |= next.is_some();
                out.push(next.unwrap_or_else(|| item.clone()));
            }
            changed.then_some(JsValue::Array(out))
        }
        JsValue::Object(entries) => {
            let mut changed = false;
            let mut out = Vec::with_capacity(entries.len());
            for (key, item) in entries {
                let next = deep_unwrap(item, depth + 1);
                changed |= next.is_some();
                out.push((key.clone(), next.unwrap_or_else(|| item.clone())));
            }
            changed.then_some(JsValue::Object(out))
        }
        _ => None,
    }
}

struct Candidate {
    text: Vec<u16>,
    truncated: bool,
    root_aligned: bool,
}

struct Record {
    value: JsValue,
    repaired: bool,
    truncated: bool,
    root_aligned: bool,
}

fn candidates(text: &[u16]) -> Result<(Vec<Candidate>, Option<usize>, bool), CoerceError> {
    let mut list = Vec::new();
    let first_open = text.iter().position(|&c| c == 0x7b || c == 0x5b);
    let mut root_closed = false;
    let mut from = 0;
    while let Some((start, end)) = next_balanced_span(text, from) {
        let at_root = Some(start) == first_open;
        root_closed |= at_root;
        list.push(Candidate {
            text: text[start..end].to_vec(),
            truncated: false,
            root_aligned: at_root,
        });
        from = end;
    }
    let root_unclosed = first_open.is_some() && !root_closed;
    if let Some(open) = first_open {
        let last_close = text.iter().rposition(|&c| c == 0x7d || c == 0x5d);
        if let Some(close) = last_close.filter(|&close| close > open) {
            list.push(Candidate {
                text: text[open..=close].to_vec(),
                truncated: root_unclosed,
                root_aligned: true,
            });
        }
        list.push(Candidate {
            text: text[open..].to_vec(),
            truncated: true,
            root_aligned: true,
        });
    }
    // A double-encoded object: unwrap one JSON string layer.
    let literal = js_trim(text);
    if literal.len() > 1 && starts_and_ends(literal, b'"', b'"') {
        if let Some(JsValue::String(inner)) = parse(literal)? {
            let mut from = 0;
            while let Some((start, end)) = next_balanced_span(&inner, from) {
                list.push(Candidate {
                    text: inner[start..end].to_vec(),
                    truncated: false,
                    root_aligned: false,
                });
                from = end;
            }
        }
    }
    // Stable: root-aligned candidates first.
    list.sort_by_key(|c| !c.root_aligned);
    Ok((list, first_open, root_unclosed))
}

/// `coerceJsonToSchema` for text held as UTF-16 code units, which may contain
/// lone surrogates. `Ok(None)` means no object or array could be recovered.
pub fn coerce_utf16(text: &[u16], schema: &Schema) -> Result<Option<Coerced>, CoerceError> {
    if js_trim(text).is_empty() {
        return Ok(None);
    }
    let (ordered, first_open, root_unclosed) = candidates(text)?;
    let has_schema = schema.can_validate();
    let mut first_valid: Option<Record> = None;
    let mut schema_valid: Vec<Record> = Vec::new();
    let mut seen: HashSet<&[u16]> = HashSet::new();

    for candidate in &ordered {
        if !seen.insert(&candidate.text) {
            continue;
        }
        let outcome = match parse_or_repair(&candidate.text) {
            Ok(outcome) => outcome,
            // Until something is recovered, this candidate could be the answer.
            Err(e) if first_valid.is_none() => return Err(e),
            Err(_) => continue,
        };
        let Some((value, repaired)) = outcome else {
            continue;
        };
        if !value.is_container() {
            continue;
        }
        let record = |value: JsValue, repaired: bool| Record {
            value,
            repaired,
            truncated: candidate.truncated,
            root_aligned: candidate.root_aligned,
        };
        if first_valid.is_none() {
            first_valid = Some(record(value.clone(), repaired));
        }
        if !has_schema {
            break;
        }
        if schema.verdict(&value) == Verdict::Accepts {
            schema_valid.push(record(value, repaired));
            continue;
        }
        if let Some(unwrapped) = deep_unwrap(&value, 0) {
            if unwrapped.is_container() && schema.verdict(&unwrapped) == Verdict::Accepts {
                schema_valid.push(record(unwrapped, true));
                continue;
            }
        }
        // A lone object wrapped in an array.
        if let JsValue::Array(items) = &value {
            if let [only @ JsValue::Object(_)] = items.as_slice() {
                if schema.verdict(only) == Verdict::Accepts {
                    schema_valid.push(record(only.clone(), true));
                }
            }
        }
    }

    // The most complete schema-valid candidate; the first one wins a tie.
    let mut schema_match: Option<(usize, Record)> = None;
    for record in schema_valid {
        let size = json_stringify(&record.value).encode_utf16().count();
        if schema_match.as_ref().is_none_or(|(best, _)| size > *best) {
            schema_match = Some((size, record));
        }
    }
    let matched = schema_match.is_some();
    let mut chosen = schema_match.map(|(_, record)| record).or(first_valid);

    if root_unclosed && !matched && chosen.as_ref().is_none_or(|c| !c.root_aligned) {
        let root = first_open.map_or(text, |open| &text[open..]);
        if let Some(value) = salvage_truncated_root(root)? {
            chosen = Some(Record {
                value,
                repaired: true,
                truncated: true,
                root_aligned: true,
            });
        } else if let Some(c) = chosen.as_mut() {
            c.truncated = true;
        }
    }

    Ok(chosen.map(|c| Coerced {
        content: json_stringify(&c.value),
        structured_data: c.value,
        repaired: c.repaired,
        truncated: c.truncated,
    }))
}

/// `coerceJsonToSchema`.
pub fn coerce_json_to_schema(text: &str, schema: &Schema) -> Result<Option<Coerced>, CoerceError> {
    coerce_utf16(&text.encode_utf16().collect::<Vec<_>>(), schema)
}
