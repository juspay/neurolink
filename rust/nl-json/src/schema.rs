//! What `coerceJsonToSchema` asks of a schema.

use crate::value::JsValue;

/// Answer of a validator.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Accepts,
    Rejects,
    /// No answer now (the TypeScript case of an async `validate()`): a gate
    /// lets the value through and ranking does not count it.
    Unknown,
}

type Validator = Box<dyn Fn(&JsValue) -> Verdict + Send + Sync>;

/// The three kinds of schema the TypeScript distinguishes.
pub enum Schema {
    /// No schema.
    None,
    /// A JSON Schema with no validator. Only its declared root `type` is read.
    JsonSchema(serde_json::Value),
    /// A schema that can judge a value (`safeParse` or `validate`). A validator
    /// that would throw must return [`Verdict::Rejects`].
    Validator(Validator),
}

impl Schema {
    pub fn validator(f: impl Fn(&JsValue) -> Verdict + Send + Sync + 'static) -> Self {
        Schema::Validator(Box::new(f))
    }

    /// `canValidate`
    pub(crate) fn can_validate(&self) -> bool {
        matches!(self, Schema::Validator(_))
    }

    /// `schemaVerdict`
    pub(crate) fn verdict(&self, value: &JsValue) -> Verdict {
        match self {
            Schema::None => Verdict::Accepts,
            Schema::JsonSchema(json) if declared_root_allows(json, value) => Verdict::Accepts,
            Schema::JsonSchema(_) => Verdict::Rejects,
            Schema::Validator(f) => f(value),
        }
    }
}

fn declared_root_allows(json: &serde_json::Value, value: &JsValue) -> bool {
    use serde_json::Value;
    let declared: Vec<&str> = match json.get("type") {
        Some(Value::String(t)) => vec![t],
        Some(Value::Array(types)) => types.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    };
    if declared.is_empty() {
        return true;
    }
    let names: &[&str] = match value {
        JsValue::Null => &["null"],
        JsValue::Array(_) => &["array"],
        JsValue::Number(n) if n.is_finite() && n.fract() == 0.0 => &["integer", "number"],
        JsValue::Number(_) => &["number"],
        JsValue::Bool(_) => &["boolean"],
        JsValue::String(_) => &["string"],
        JsValue::Object(_) => &["object"],
    };
    names.iter().any(|name| declared.contains(name))
}

/// `schemaAccepts`: a gate, so only an explicit rejection blocks.
pub fn schema_accepts(schema: &Schema, value: &JsValue) -> bool {
    schema.verdict(value) != Verdict::Rejects
}

/// `schemaConfirms`: a validator said yes.
pub fn schema_confirms(schema: &Schema, value: &JsValue) -> bool {
    schema.can_validate() && schema.verdict(value) == Verdict::Accepts
}
