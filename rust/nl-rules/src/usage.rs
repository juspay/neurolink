//! Token usage, read from a reply's `usage` block.

use serde::Serialize;
use serde_json::{Map, Value};

use crate::error::RulesError;
use crate::registry::Rules;
use crate::schema::{Pick, UsageField};

/// The counts of one chat completions reply.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatUsage {
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
    pub total_tokens: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<f64>,
}

impl ChatUsage {
    /// The counts as a TypeScript result reports them.
    pub fn token_usage(&self) -> TokenUsage {
        TokenUsage {
            input: self.prompt_tokens,
            output: self.completion_tokens,
            total: self.total_tokens,
            cache_creation_tokens: None,
            cache_read_tokens: self.cache_read_tokens,
            reasoning: self.reasoning_tokens,
            cache_savings_percent: savings_percent(self.cache_read_tokens, self.prompt_tokens),
        }
    }
}

fn savings_percent(cache_read: Option<f64>, input: f64) -> Option<f64> {
    cache_read
        .filter(|&read| read > 0.0 && input + read > 0.0)
        .map(|read| crate::retry::js_round(read / (input + read) * 100.0))
}

/// The counts any provider's usage shape reduces to.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: f64,
    pub output: f64,
    pub total: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_savings_percent: Option<f64>,
}

fn at<'a>(source: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(source, |value, key| match value {
        Value::Object(fields) => fields.get(key),
        Value::Array(items) => items.get(key.parse::<usize>().ok()?),
        _ => None,
    })
}

fn number_at(source: &Value, path: &str) -> Option<f64> {
    at(source, path).and_then(Value::as_f64)
}

/// A count TypeScript would add or compare after coercing it: anything but a
/// number or nothing, and a negative one where `signed` is false.
fn refuse_coerced(source: &Value, path: &str, signed: bool) -> Result<(), RulesError> {
    match at(source, path) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::Number(n)) if signed || n.as_f64().is_some_and(|n| n >= 0.0) => Ok(()),
        Some(value) => Err(RulesError::Unsupported(format!(
            "usage field {path} holding {value}"
        ))),
    }
}

/// `part` clamped to `total`, and what is left of `total`.
fn split(total: f64, part: f64) -> (f64, f64) {
    let bounded = part.max(0.0).min(total.max(0.0));
    ((total - bounded).max(0.0), bounded)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

impl Rules {
    fn chat_wire_count(&self, usage: &Value, path: Option<&String>) -> Option<f64> {
        path.and_then(|path| number_at(usage, path))
    }

    /// The counts TypeScript reports for a chat completions `usage` block, or
    /// `None` for a reply without one. A count that is not a number, and a
    /// negative output or total count, is refused.
    pub fn chat_usage(&self, usage: &Value) -> Result<Option<ChatUsage>, RulesError> {
        let wire = self
            .file("openai-chat")?
            .usage
            .as_ref()
            .ok_or_else(|| RulesError::Unknown("openai-chat.usage".into()))?;
        if usage.is_null() {
            return Ok(None);
        }
        refuse_coerced(usage, &wire.input, true)?;
        refuse_coerced(usage, &wire.output, false)?;
        for (path, signed) in [
            (&wire.total, false),
            (&wire.cache_read, true),
            (&wire.reasoning, true),
        ] {
            if let Some(path) = path {
                refuse_coerced(usage, path, signed)?;
            }
        }
        let mut usage = usage.clone();
        // A gateway's negative count is dropped, and cached tokens are bounded
        // by the prompt.
        if number_at(&usage, &wire.input).is_some_and(|n| n < 0.0) {
            remove(&mut usage, &wire.input);
        }
        if let Some(path) = &wire.cache_read {
            if let Some(cached) = number_at(&usage, path) {
                match number_at(&usage, &wire.input) {
                    Some(prompt) => replace(&mut usage, path, split(prompt, cached).1),
                    None => remove(&mut usage, path),
                }
            }
        }
        let prompt = number_at(&usage, &wire.input).unwrap_or(0.0);
        let completion = number_at(&usage, &wire.output).unwrap_or(0.0);
        let cached = self
            .chat_wire_count(&usage, wire.cache_read.as_ref())
            .unwrap_or(0.0);
        let reasoning = self
            .chat_wire_count(&usage, wire.reasoning.as_ref())
            .unwrap_or(0.0);
        let (uncached, cached) = split(prompt, cached);
        let reasoning = split(completion, reasoning.max(0.0)).1;
        let total = self
            .chat_wire_count(&usage, wire.total.as_ref())
            .filter(|&n| n != 0.0)
            .unwrap_or(prompt + completion);
        Ok(Some(ChatUsage {
            prompt_tokens: uncached,
            completion_tokens: completion,
            total_tokens: total,
            cache_read_tokens: (cached > 0.0).then_some(cached),
            reasoning_tokens: (reasoning > 0.0).then_some(reasoning),
        }))
    }

    /// The counts read through a named dialect of a rules file.
    pub fn usage_counts(
        &self,
        id: &str,
        dialect: &str,
        source: &Value,
    ) -> Result<(f64, f64, f64), RulesError> {
        let dialect = self
            .file(id)?
            .usage_dialects
            .as_ref()
            .and_then(|d| d.get(dialect))
            .ok_or_else(|| RulesError::Unknown(format!("{id}.usageDialects.{dialect}")))?;
        for path in [&dialect.input, &dialect.output, &dialect.total]
            .into_iter()
            .flatten()
        {
            refuse_coerced(source, path, false)?;
        }
        let pick = |paths: &[String]| {
            let mut value = None;
            for path in paths {
                value = at(source, path);
                let chosen = match dialect.pick {
                    Pick::Truthy => value.is_some_and(truthy),
                    Pick::Defined => value.is_some_and(|v| !v.is_null()),
                };
                if chosen {
                    break;
                }
            }
            value.and_then(Value::as_f64).unwrap_or(0.0)
        };
        let prompt = pick(&dialect.input);
        let completion = pick(&dialect.output);
        let total = match pick(&dialect.total) {
            0.0 => prompt + completion,
            total => total,
        };
        Ok((prompt, completion, total))
    }

    /// TypeScript's `extractTokenUsage`.
    pub fn extract_token_usage(&self, result: &Value) -> Result<TokenUsage, RulesError> {
        let file = self.file("usage")?;
        let (Some(fields), Some(rebase)) = (&file.usage_fields, &file.usage_rebase) else {
            return Err(RulesError::Unknown("usage.usageFields".into()));
        };
        if !truthy(result) {
            return Ok(TokenUsage::default());
        }
        let usage = match result.get("usage") {
            Some(nested @ (Value::Object(_) | Value::Array(_))) => nested,
            _ => result,
        };
        let read = |field: &UsageField| {
            field.paths.iter().find_map(|path| {
                number_at(usage, path).filter(|&n| field.positive_only != Some(true) || n > 0.0)
            })
        };
        let mut input = read(&fields.input).unwrap_or(0.0);
        let output = read(&fields.output).unwrap_or(0.0);
        let reasoning = read(&fields.reasoning);
        let cache_creation = read(&fields.cache_creation);
        let mut cache_read = read(&fields.cache_read);
        if cache_read.is_none() {
            if let Some(cached) = read(&fields.cache_read_included_in_input) {
                if cached <= input {
                    cache_read = Some(cached);
                    input = (input - cached).max(0.0);
                }
            }
        }
        refuse_coerced(usage, &rebase.cache_write, true)?;
        let present = |path: &String| at(usage, path).is_some();
        if (cache_read.is_some() || cache_creation.is_some())
            && !rebase.unless_any_present.iter().any(present)
            && rebase.when_any_present.iter().any(present)
        {
            input = number_at(usage, &rebase.uncached_input).unwrap_or_else(|| {
                let write = number_at(usage, &rebase.cache_write).unwrap_or(0.0);
                (input - cache_read.unwrap_or(0.0) - write).max(0.0)
            });
        }
        let total = read(&fields.total)
            .unwrap_or(input + cache_read.unwrap_or(0.0) + cache_creation.unwrap_or(0.0) + output);
        let cache_savings_percent = savings_percent(cache_read, input);
        Ok(TokenUsage {
            input,
            output,
            total,
            cache_creation_tokens: cache_creation,
            cache_read_tokens: cache_read,
            reasoning,
            cache_savings_percent,
        })
    }
}

fn parent<'a>(source: &'a mut Value, path: &str) -> Option<(&'a mut Map<String, Value>, String)> {
    let (head, last) = match path.rsplit_once('.') {
        Some((head, last)) => (Some(head), last),
        None => (None, path),
    };
    let mut current = source;
    for key in head.into_iter().flat_map(|head| head.split('.')) {
        current = current.get_mut(key)?;
    }
    Some((current.as_object_mut()?, last.to_string()))
}

fn remove(source: &mut Value, path: &str) {
    if let Some((fields, key)) = parent(source, path) {
        fields.shift_remove(&key);
    }
}

fn replace(source: &mut Value, path: &str, value: f64) {
    if let Some((fields, key)) = parent(source, path) {
        fields.insert(key, value.into());
    }
}
