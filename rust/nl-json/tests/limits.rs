//! Behaviour only the Rust side has: the depth limit and the text entry points.

use nl_json::{
    coerce_json_to_schema, coerce_utf16, jsonrepair, CoerceError, RepairError, Schema, Verdict,
    MAX_DEPTH,
};

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn nested(depth: usize) -> String {
    format!("{}{}", "[".repeat(depth), "]".repeat(depth))
}

#[test]
fn accepts_the_deepest_allowed_document() {
    let text = nested(MAX_DEPTH);
    let got = coerce_json_to_schema(&text, &Schema::None).map(|c| c.map(|c| c.content));
    assert_eq!(got, Ok(Some(text)));
    // The same depth through the repair path (a missing bracket).
    let open = "[".repeat(MAX_DEPTH);
    assert!(jsonrepair(&units(&open)).is_ok());
}

#[test]
fn refuses_deeper_documents_without_overflowing() {
    for text in [
        nested(MAX_DEPTH + 1),
        "[".repeat(3000),
        "{\"a\":".repeat(3000),
    ] {
        assert_eq!(
            coerce_json_to_schema(&text, &Schema::None),
            Err(CoerceError::TooDeep)
        );
    }
    for text in ["[".repeat(100_000), "f(".repeat(100_000)] {
        assert_eq!(jsonrepair(&units(&text)), Err(RepairError::TooDeep));
    }
    let concat = vec!["\"a\""; 100_000].join("+");
    // Each `+` string is consumed by the one before it, so this nests too.
    assert_eq!(jsonrepair(&units(&concat)), Err(RepairError::TooDeep));
}

#[test]
fn scalars_and_separators_are_not_levels() {
    let open = "[".repeat(MAX_DEPTH);
    let close = "]".repeat(MAX_DEPTH);
    for tail in ["1", "1,", "\"a\"", "f(1)", "\"a\"+\"b\""] {
        let value = match tail {
            "\"a\"" => "\"a\"",
            "\"a\"+\"b\"" => "\"ab\"",
            _ => "1",
        };
        let got = coerce_json_to_schema(&format!("{open}{tail}"), &Schema::None)
            .map(|c| c.map(|c| (c.content, c.repaired, c.truncated)));
        assert_eq!(got, Ok(Some((format!("{open}{value}{close}"), true, true))));
    }
    let objects = "{\"a\":".repeat(MAX_DEPTH);
    let got =
        coerce_json_to_schema(&format!("{objects}1"), &Schema::None).map(|c| c.map(|c| c.content));
    let closed = format!("{objects}1{}", "}".repeat(MAX_DEPTH));
    assert_eq!(got, Ok(Some(closed)));
}

#[test]
fn the_three_recursions_together_fit_the_stack() {
    let text = format!(
        "{}\"a\"{}",
        "[f(".repeat(MAX_DEPTH),
        "+\"a\"".repeat(MAX_DEPTH)
    );
    assert!(jsonrepair(&units(&text)).is_ok());
}

fn rejecting() -> Schema {
    Schema::validator(|_| Verdict::Rejects)
}

#[test]
fn a_deep_later_candidate_is_skipped() {
    let text = format!("{{\"city\":\"x\"}} {}", nested(600));
    for schema in [Schema::None, rejecting()] {
        let got = coerce_json_to_schema(&text, &schema).map(|c| c.map(|c| c.content));
        assert_eq!(got, Ok(Some("{\"city\":\"x\"}".to_string())));
    }
    // A deep root is the answer itself, so it is still refused.
    let deep_root = format!("{} {{\"city\":\"x\"}}", nested(600));
    assert_eq!(
        coerce_json_to_schema(&deep_root, &rejecting()),
        Err(CoerceError::TooDeep)
    );
}

#[test]
fn a_deep_string_field_stays_a_string() {
    let text = format!("{{\"e\":\"{}\"}}", nested(600));
    let got = coerce_json_to_schema(&text, &rejecting()).map(|c| c.map(|c| c.content));
    assert_eq!(got, Ok(Some(text)));
}

#[test]
fn keeps_a_lone_surrogate_as_an_escape() {
    let mut text = units("{\"a\":\"");
    text.push(0xd800);
    text.extend(units("\"}"));
    let got = coerce_utf16(&text, &Schema::None).map(|c| c.map(|c| c.content));
    assert_eq!(got, Ok(Some("{\"a\":\"\\ud800\"}".to_string())));
}

#[test]
fn converts_to_serde_json() {
    let got = coerce_json_to_schema("{\"i\":2.0,\"f\":2.5,}", &Schema::None);
    let value = got.ok().flatten().map(|c| c.structured_data.to_serde());
    assert_eq!(value, Some(serde_json::json!({ "i": 2, "f": 2.5 })));
}
