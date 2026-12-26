//! Compares this crate with outputs recorded from the TypeScript.
//!
//! Always runs `parity/sample.jsonl`. Set `NL_JSON_CORPUS` to the absolute
//! path of a larger corpus written by `parity/generate.ts`.

use nl_json::{
    coerce_utf16, json_stringify, jsonrepair, recover_scalar_root, schema_accepts, schema_confirms,
    JsValue, ScalarRecovery, Schema, Verdict,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn units(v: &Value) -> Vec<u16> {
    if let Some(s) = v["s"].as_str() {
        return s.encode_utf16().collect();
    }
    let hex = v["u16"].as_str().unwrap_or_default();
    hex.as_bytes()
        .chunks(4)
        .filter_map(|c| u16::from_str_radix(std::str::from_utf8(c).ok()?, 16).ok())
        .collect()
}

fn get<'a>(v: &'a JsValue, key: &str) -> Option<&'a JsValue> {
    let JsValue::Object(entries) = v else {
        return None;
    };
    let key: Vec<u16> = key.encode_utf16().collect();
    entries.iter().find(|(k, _)| *k == key).map(|(_, v)| v)
}

/// The same small validator that `generate.ts` builds.
fn matches(shape: &Value, v: &JsValue) -> bool {
    match shape {
        Value::String(name) => match name.as_str() {
            "str" => matches!(v, JsValue::String(_)),
            "num" => matches!(v, JsValue::Number(_)),
            "int" => matches!(v, JsValue::Number(n) if n.is_finite() && n.fract() == 0.0),
            "bool" => matches!(v, JsValue::Bool(_)),
            "null" => matches!(v, JsValue::Null),
            _ => true,
        },
        _ => {
            if let Some(any) = shape["or"].as_array() {
                return any.iter().any(|s| matches(s, v));
            }
            if let Some(item) = shape.get("arr") {
                return matches!(v, JsValue::Array(a) if a.iter().all(|x| matches(item, x)));
            }
            let (JsValue::Object(entries), Some(fields)) = (v, shape["obj"].as_object()) else {
                return false;
            };
            if shape["exact"] == true
                && entries
                    .iter()
                    .any(|(k, _)| !fields.contains_key(&String::from_utf16_lossy(k)))
            {
                return false;
            }
            fields.iter().all(|(k, s)| match get(v, k) {
                Some(value) => matches(s, value),
                None => shape["opt"]
                    .as_array()
                    .is_some_and(|o| o.iter().any(|x| x == k.as_str())),
            })
        }
    }
}

fn schema(spec: &Value) -> Schema {
    match spec["k"].as_str() {
        Some("json") => Schema::JsonSchema(spec["schema"].clone()),
        Some("val") => {
            let shape = spec["shape"].clone();
            let mode = spec["mode"].as_str().unwrap_or_default().to_string();
            Schema::validator(move |v| match mode.as_str() {
                "promise" | "noverdict" => Verdict::Unknown,
                "throws" => Verdict::Rejects,
                _ if matches(&shape, v) => Verdict::Accepts,
                _ => Verdict::Rejects,
            })
        }
        _ => Schema::None,
    }
}

fn dump(v: &JsValue) -> String {
    match v {
        JsValue::Number(n) if *n == 0.0 && n.is_sign_negative() => "-0".into(),
        JsValue::Number(n) if n.is_infinite() && *n > 0.0 => "Infinity".into(),
        JsValue::Number(n) if n.is_infinite() => "-Infinity".into(),
        JsValue::Array(items) => {
            let items: Vec<String> = items.iter().map(dump).collect();
            format!("[{}]", items.join(","))
        }
        JsValue::Object(entries) => {
            let entries: Vec<String> = entries
                .iter()
                .map(|(k, v)| {
                    let key = json_stringify(&JsValue::String(k.clone()));
                    format!("{key}:{}", dump(v))
                })
                .collect();
            format!("{{{}}}", entries.join(","))
        }
        other => json_stringify(other),
    }
}

fn actual(text: &[u16], spec: &Value) -> Value {
    let schema = schema(spec);
    let repair = match jsonrepair(text) {
        Ok(out) => match String::from_utf16(&out) {
            Ok(s) => json!({ "s": s }),
            Err(_) => {
                let hex: String = out.iter().map(|u| format!("{u:04x}")).collect();
                json!({ "u16": hex })
            }
        },
        Err(_) => Value::Null,
    };
    let (coerce, accepts, confirms) = match coerce_utf16(text, &schema) {
        Ok(Some(c)) => (
            json!({
                "content": c.content,
                "repaired": c.repaired,
                "truncated": c.truncated,
                "data": dump(&c.structured_data),
            }),
            json!(schema_accepts(&schema, &c.structured_data)),
            json!(schema_confirms(&schema, &c.structured_data)),
        ),
        Ok(None) => (Value::Null, Value::Null, Value::Null),
        Err(e) => (json!({ "error": e.to_string() }), Value::Null, Value::Null),
    };
    let scalar = match recover_scalar_root(text, &schema) {
        Ok(ScalarRecovery::Empty) => json!({ "kind": "empty" }),
        Ok(ScalarRecovery::Nullish) => json!({ "kind": "nullish" }),
        Ok(ScalarRecovery::NotJson) => json!({ "kind": "not-json" }),
        Ok(ScalarRecovery::Accepted(v)) => json!({ "kind": "accepted", "value": dump(&v) }),
        Ok(ScalarRecovery::Rejected(v)) => json!({ "kind": "rejected", "value": dump(&v) }),
        Err(e) => json!({ "error": e.to_string() }),
    };
    json!({
        "repair": repair,
        "coerce": coerce,
        "scalar": scalar,
        "accepts": accepts,
        "confirms": confirms,
    })
}

/// Runs a corpus and returns (cases, differences per field, first examples).
fn compare(corpus: &str) -> (usize, BTreeMap<String, usize>, Vec<String>) {
    let mut cases = 0;
    let mut differences = BTreeMap::new();
    let mut examples = Vec::new();
    for line in corpus.lines().filter(|l| !l.is_empty()) {
        let case: Value = match serde_json::from_str(line) {
            Ok(case) => case,
            Err(e) => {
                *differences.entry(format!("unreadable: {e}")).or_insert(0) += 1;
                continue;
            }
        };
        cases += 1;
        let got = actual(&units(&case["text"]), &case["schema"]);
        for field in ["repair", "coerce", "scalar", "accepts", "confirms"] {
            // Byte comparison: `Value` equality would ignore key order.
            let (ours, theirs) = (got[field].to_string(), case["expect"][field].to_string());
            if ours != theirs {
                let n = differences.entry(field.to_string()).or_insert(0);
                *n += 1;
                if *n <= 5 {
                    examples.push(format!(
                        "{field}: text={} schema={}\n  ts  ={}\n  rust={}",
                        case["text"], case["schema"], case["expect"][field], got[field]
                    ));
                }
            }
        }
    }
    (cases, differences, examples)
}

fn check(name: &str, corpus: &str, minimum: usize) {
    let (cases, differences, examples) = compare(corpus);
    println!("{name}: {cases} cases, differences: {differences:?}");
    for example in &examples {
        println!("{example}");
    }
    assert!(cases >= minimum, "{name}: only {cases} cases ran");
    assert!(differences.is_empty(), "{name}: {differences:?}");
}

#[test]
fn recorded_sample() {
    check("sample", include_str!("../parity/sample.jsonl"), 500);
}

#[test]
fn external_corpus() {
    let Ok(path) = std::env::var("NL_JSON_CORPUS") else {
        println!("NL_JSON_CORPUS not set: skipped");
        return;
    };
    // An unreadable or empty corpus runs no cases and fails the minimum.
    let corpus = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        println!("cannot read the corpus: {e}");
        String::new()
    });
    check("external", &corpus, 20_000);
}
