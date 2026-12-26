//! The shapes sent back to the caller.

use serde_json::{json, Value};

use crate::facts::ProviderFacts;
use crate::request::{Mode, Refusal};
use crate::upstream::{Failure, Reply, ToolCall};

/// Characters of tool arguments per streamed piece: `CHUNK_SIZE` in
/// `src/lib/proxy/openaiFormat.ts`.
const ARGUMENT_PIECE: usize = 100;

/// The route's message, from `src/lib/proxy/proxyTranslationEngine.ts`.
pub const UPSTREAM_FAILED: &str = "Upstream generation failed";

fn random_id(prefix: &str) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let tail: String = (0..16)
        .map(|_| char::from(ALPHABET[fastrand::usize(..ALPHABET.len())]))
        .collect();
    format!("{prefix}{tail}")
}

pub fn refusal_body(refusal: &Refusal) -> Value {
    let mut error = json!({"message": refusal.message, "type": "invalid_request_error"});
    error["code"] = refusal.code.map_or(Value::Null, Value::from);
    if let Some(retryable) = refusal.retryable {
        error["retryable"] = retryable.into();
    }
    json!({"error": error})
}

/// The body for a failed generation. `None` is a failure with no evidence.
pub fn failure_body(failure: Option<&Failure>) -> Value {
    let kind = match failure.map(|f| f.status) {
        Some(400) => "invalid_request_error",
        Some(403) => "permission_error",
        Some(429) => "rate_limit_error",
        _ => "server_error",
    };
    let mut error = json!({"type": kind, "message": UPSTREAM_FAILED});
    if let Some(code) = failure.and_then(|f| f.code) {
        error["code"] = code.into();
    }
    if let Some(retryable) = failure.and_then(|f| f.retryable) {
        error["retryable"] = retryable.into();
    }
    json!({"error": error})
}

/// A reply with no text and no tool call is a failure.
pub fn is_empty(reply: &Reply, mode: Mode) -> bool {
    reply.text.trim().is_empty() && (mode == Mode::TsCompat || reply.tool_calls.is_empty())
}

pub fn finish_reason(facts: &ProviderFacts, reply: &Reply, mode: Mode) -> Value {
    let upstream = reply.finish_reason.as_deref().unwrap_or("stop");
    let (map, default) = &facts.finish_in;
    let internal = map
        .iter()
        .find(|(k, _)| k == upstream)
        .map_or(default.as_str(), |(_, v)| v.as_str());
    // The TypeScript tables lose content_filter on this route.
    if mode == Mode::OpenAi && internal == "content-filter" {
        return "content_filter".into();
    }
    let (map, default) = &facts.finish_out;
    map.iter().find(|(k, _)| k == internal).map_or_else(
        || Value::from(default.as_str()),
        |(_, v)| v.clone().map_or(Value::Null, Value::from),
    )
}

/// The upstream's own usage object, or the zeros the TypeScript route reports.
/// `None` when the upstream sent none.
fn usage(reply: &Reply, mode: Mode) -> Option<Value> {
    match mode {
        Mode::OpenAi => reply.usage.clone(),
        Mode::TsCompat => {
            Some(json!({"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}))
        }
    }
}

pub fn completion(facts: &ProviderFacts, reply: &Reply, model: &str, mode: Mode) -> Value {
    let calls: &[ToolCall] = if mode == Mode::OpenAi {
        &reply.tool_calls
    } else {
        &[]
    };
    let mut message = json!({"role": "assistant"});
    message["content"] = if reply.text.is_empty() && !calls.is_empty() {
        Value::Null
    } else {
        reply.text.clone().into()
    };
    if !calls.is_empty() {
        message["tool_calls"] = calls
            .iter()
            .map(|c| {
                json!({"id": c.id, "type": "function",
                       "function": {"name": c.name, "arguments": c.arguments}})
            })
            .collect();
    }
    let mut choice = json!({
        "index": 0,
        "message": message,
        "finish_reason": finish_reason(facts, reply, mode),
    });
    if mode == Mode::OpenAi {
        // Both are required, though nullable, in the OpenAI response.
        choice["message"]["refusal"] = Value::Null;
        choice["logprobs"] = Value::Null;
    }
    let mut body = json!({
        "id": random_id("chatcmpl-"),
        "object": "chat.completion",
        "created": chrono::Utc::now().timestamp(),
        "model": reply.model.as_deref().unwrap_or(model),
        "choices": [choice],
    });
    if let Some(usage) = usage(reply, mode) {
        body["usage"] = usage;
    }
    body
}

/// One stream's chunks.
pub struct Chunks {
    id: String,
    created: i64,
    model: String,
}

impl Chunks {
    pub fn new(model: &str) -> Self {
        Chunks {
            id: random_id("chatcmpl-"),
            created: chrono::Utc::now().timestamp(),
            model: model.to_owned(),
        }
    }

    fn chunk(&self, delta: Value, finish: Value) -> Value {
        json!({
            "id": self.id,
            "object": "chat.completion.chunk",
            "created": self.created,
            "model": self.model,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
        })
    }

    pub fn role(&self) -> Value {
        self.chunk(json!({"role": "assistant"}), Value::Null)
    }

    pub fn text(&self, text: &str) -> Value {
        self.chunk(json!({"content": text}), Value::Null)
    }

    /// The pieces of one tool call: its name, then its arguments.
    fn call<'a>(&'a self, index: usize, call: &'a ToolCall) -> impl Iterator<Item = Value> + 'a {
        let head = self.chunk(
            json!({"tool_calls": [{"index": index, "id": call.id, "type": "function",
                                   "function": {"name": call.name, "arguments": ""}}]}),
            Value::Null,
        );
        let mut rest = call.arguments.as_str();
        let pieces = std::iter::from_fn(move || {
            if rest.is_empty() {
                return None;
            }
            let end = rest
                .char_indices()
                .nth(ARGUMENT_PIECE)
                .map_or(rest.len(), |(i, _)| i);
            let (piece, tail) = rest.split_at(end);
            rest = tail;
            Some(self.chunk(
                json!({"tool_calls": [{"index": index, "function": {"arguments": piece}}]}),
                Value::Null,
            ))
        });
        std::iter::once(head).chain(pieces)
    }

    /// The tool calls and the closing chunks, made as they are sent. In the
    /// default mode usage comes only when asked for, in its own chunk with no
    /// choices, as OpenAI sends it.
    pub fn finish<'a>(
        &'a self,
        facts: &ProviderFacts,
        reply: &'a Reply,
        mode: Mode,
        include_usage: bool,
    ) -> impl Iterator<Item = Value> + 'a {
        let calls: &[ToolCall] = if mode == Mode::OpenAi {
            &reply.tool_calls
        } else {
            &[]
        };
        let mut last = self.chunk(json!({}), finish_reason(facts, reply, mode));
        let mut counted = None;
        match (mode, usage(reply, mode)) {
            (Mode::TsCompat, Some(usage)) => last["usage"] = usage,
            (Mode::OpenAi, Some(usage)) if include_usage => {
                let mut chunk = self.chunk(Value::Null, Value::Null);
                chunk["choices"] = json!([]);
                chunk["usage"] = usage;
                counted = Some(chunk);
            }
            _ => {}
        }
        calls
            .iter()
            .enumerate()
            .flat_map(|(index, call)| self.call(index, call))
            .chain(std::iter::once(last))
            .chain(counted)
    }
}
