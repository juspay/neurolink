//! Sending the upstream request, retrying it, and reading its stream.

use std::collections::{BTreeMap, HashMap};
use std::error::Error as _;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use serde_json::{Map, Value};

use crate::facts::ProviderFacts;
use crate::sse::SseParser;

/// One more than `MAX_PROVIDER_RETRIES` in `src/lib/utils/providerRetry.ts`.
const MAX_ATTEMPTS: u32 = 3;
/// `BASE_RETRY_DELAY_MS` in `src/lib/utils/providerRetry.ts`.
const BASE_DELAY_MS: u64 = 1_000;
/// `NO_HINT_FLOOR_MS` in `src/lib/utils/providerRetry.ts`.
const NO_HINT_FLOOR_MS: u64 = 10_000;
/// `MAX_RETRY_AFTER_MS` in `src/lib/utils/providerRetry.ts`.
const MAX_RETRY_AFTER_MS: u64 = 60_000;
/// `maxRetries` of `fetchWithRetry` in `src/lib/proxy/proxyFetch.ts`.
const NETWORK_RETRIES: u32 = 3;
/// `baseDelay` of `fetchWithRetry` in `src/lib/proxy/proxyFetch.ts`.
const NETWORK_BASE_DELAY_MS: u64 = 500;
const MAX_ERROR_BODY: usize = 64 * 1024;

pub type Sleep =
    Box<dyn Fn(Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static>;

pub fn real_sleep() -> Sleep {
    Box::new(|d| Box::pin(tokio::time::sleep(d)))
}

/// How an upstream call failed, in the terms the caller is told.
#[derive(Debug, PartialEq, Clone)]
pub struct Failure {
    pub status: u16,
    pub code: Option<&'static str>,
    pub retryable: Option<bool>,
}

impl Failure {
    pub fn status(status: u16) -> Self {
        Failure {
            status,
            code: None,
            retryable: None,
        }
    }

    fn coded(code: &'static str) -> Self {
        Failure {
            status: 502,
            code: Some(code),
            retryable: None,
        }
    }
}

/// Bounds on reading one upstream reply.
#[derive(Clone, Copy)]
pub struct ReadLimits {
    pub max_bytes: usize,
    pub max_event_bytes: usize,
    /// Finish at `[DONE]` without waiting for the connection to end.
    pub stop_at_done: bool,
}

/// How long the tail of a finished reply is drained so the connection can be
/// used again.
const DRAIN: Duration = Duration::from_secs(1);

pub struct Upstream {
    pub client: reqwest::Client,
    pub url: String,
    pub api_key: String,
    pub timeout: Duration,
    pub sleep: Sleep,
}

#[derive(Debug, Default, Clone)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

/// A complete upstream reply.
#[derive(Debug, Default)]
pub struct Reply {
    pub text: String,
    pub model: Option<String>,
    pub finish_reason: Option<String>,
    pub usage: Option<Value>,
    pub tool_calls: Vec<ToolCall>,
}

struct HttpError {
    status: u16,
    message: String,
    kind: Option<String>,
    hint_ms: Option<u64>,
}

/// Milliseconds asked for by one Retry-After value.
fn parse_delay(value: &str) -> Option<u64> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    let plain = value
        .split('.')
        .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        && value.matches('.').count() <= 1;
    if plain {
        return value
            .parse::<f64>()
            .ok()
            .map(|s| (s * 1000.0).round() as u64);
    }
    let date = chrono::DateTime::parse_from_rfc2822(value)
        .or_else(|_| chrono::DateTime::parse_from_rfc3339(value));
    if let Ok(date) = date {
        let wait = date.timestamp_millis() - chrono::Utc::now().timestamp_millis();
        return Some(wait.max(0) as u64);
    }
    parse_duration(value)
}

/// "500ms", "30s", "6m0s", "1h30m".
fn parse_duration(value: &str) -> Option<u64> {
    let mut rest = value;
    let mut total = 0.0;
    while !rest.is_empty() {
        let digits = rest.find(|c: char| !c.is_ascii_digit() && c != '.')?;
        let number: f64 = rest[..digits].parse().ok()?;
        rest = &rest[digits..];
        let (unit, factor) = [
            ("ms", 1.0),
            ("h", 3_600_000.0),
            ("m", 60_000.0),
            ("s", 1000.0),
        ]
        .into_iter()
        .find(|(unit, _)| {
            rest.get(..unit.len())
                .is_some_and(|u| u.eq_ignore_ascii_case(unit))
        })?;
        total += number * factor;
        rest = &rest[unit.len()..];
    }
    Some(f64::round(total) as u64)
}

fn parse_reset(value: &str) -> Option<u64> {
    match value.trim().parse::<f64>() {
        Ok(n) if n.is_finite() && (0.0..1e9).contains(&n) => Some((n * 1000.0).round() as u64),
        Ok(n) if n.is_finite() && n >= 1e9 => {
            let at = if n > 1e12 { n } else { n * 1000.0 };
            let wait = at as i64 - chrono::Utc::now().timestamp_millis();
            Some(wait.max(0) as u64)
        }
        _ => parse_delay(value),
    }
}

pub(crate) fn retry_hint(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    get("retry-after")
        .and_then(parse_delay)
        .or_else(|| get("x-ratelimit-reset").and_then(parse_reset))
        .or_else(|| (get("x-ratelimit-remaining") == Some("0")).then_some(1000))
}

/// The upstream's own words about an error, used only to decide on a re-fit.
fn error_message(body: &Value, status: u16) -> String {
    let message = &body["error"]["message"];
    if let Some(text) = message.as_str().filter(|t| !t.trim().is_empty()) {
        return text.to_owned();
    }
    body["detail"].as_str().map_or_else(
        || format!("OpenAI-compatible request failed with status {status}"),
        str::to_owned,
    )
}

/// The number that follows `phrase`, with digit grouping commas removed.
fn number_after(text: &str, phrase: &str) -> Option<i64> {
    let start = text.find(phrase)? + phrase.len();
    let digits: String = text[start..]
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == ',')
        .filter(char::is_ascii_digit)
        .collect();
    digits.parse().ok()
}

/// The output budget to retry with after a context-overflow 400.
fn refit(facts: &ProviderFacts, error: &HttpError, body: &Map<String, Value>) -> Option<i64> {
    if error.status != 400
        || error.message.len() > 2000
        || !facts
            .overflow_patterns
            .iter()
            .any(|p| p.is_match(&error.message).unwrap_or(false))
    {
        return None;
    }
    let text = error.message.to_ascii_lowercase();
    let window = number_after(&text, "maximum context length is")?;
    let used = number_after(&text, "resulted in")
        .or_else(|| number_after(&text, "prompt contains at least"))?;
    let current = body.get(&facts.max_tokens_field)?.as_i64()?;
    let fit = window - used - facts.overflow_margin;
    (used > 0 && fit > 0 && fit < current).then_some(fit)
}

/// The code the TypeScript client reports for a broken connection.
fn network_code(error: &reqwest::Error) -> &'static str {
    let mut source = error.source();
    while let Some(cause) = source {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            match io.kind() {
                std::io::ErrorKind::ConnectionRefused => return "ECONNREFUSED",
                std::io::ErrorKind::BrokenPipe => return "EPIPE",
                std::io::ErrorKind::TimedOut => return "ETIMEDOUT",
                _ => {}
            }
        }
        source = cause.source();
    }
    "UND_ERR_SOCKET"
}

impl Upstream {
    /// One request, repeated while the connection itself fails.
    async fn send_once(
        &self,
        facts: &ProviderFacts,
        body: &[u8],
    ) -> Result<reqwest::Response, Failure> {
        let mut attempt = 0;
        loop {
            let request = self
                .client
                .post(&self.url)
                .header("content-type", "application/json")
                .body(body.to_vec());
            let request = if facts.x_api_key_header {
                request.header("x-api-key", &self.api_key)
            } else {
                request.bearer_auth(&self.api_key)
            };
            match tokio::time::timeout(self.timeout, request.send()).await {
                Err(_) => return Err(Failure::status(504)),
                Ok(Ok(response)) => return Ok(response),
                Ok(Err(error)) if attempt == NETWORK_RETRIES => {
                    return Err(Failure::coded(network_code(&error)));
                }
                Ok(Err(_)) => {
                    (self.sleep)(Duration::from_millis(NETWORK_BASE_DELAY_MS << attempt)).await;
                    attempt += 1;
                }
            }
        }
    }

    async fn read_error(&self, mut response: reqwest::Response) -> HttpError {
        let status = response.status().as_u16();
        let hint_ms = retry_hint(response.headers());
        let mut bytes = Vec::new();
        while let Ok(Ok(Some(chunk))) = tokio::time::timeout(self.timeout, response.chunk()).await {
            bytes.extend_from_slice(&chunk);
            if bytes.len() > MAX_ERROR_BODY {
                break;
            }
        }
        let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        HttpError {
            status,
            message: error_message(&body, status),
            kind: body["error"]["type"].as_str().map(str::to_owned),
            hint_ms,
        }
    }

    /// Up to three attempts on 429 and 5xx. The error keeps the upstream's
    /// reply when there was one.
    async fn send_with_retry(
        &self,
        facts: &ProviderFacts,
        body: &[u8],
    ) -> Result<reqwest::Response, (Failure, Option<HttpError>)> {
        let mut attempt = 0;
        loop {
            let response = self
                .send_once(facts, body)
                .await
                .map_err(|failure| (failure, None))?;
            if response.status().is_success() {
                return Ok(response);
            }
            // Following one would carry the key, and the prompt, elsewhere.
            // The client is built not to; this reports it.
            if response.status().is_redirection() {
                return Err((Failure::coded("UPSTREAM_REDIRECT"), None));
            }
            let error = self.read_error(response).await;
            let retryable = (error.status == 429 || error.status >= 500)
                && error.kind.as_deref() != Some("insufficient_quota");
            let too_long = error.hint_ms.is_some_and(|ms| ms > MAX_RETRY_AFTER_MS);
            if !retryable || attempt + 1 == MAX_ATTEMPTS || too_long {
                let mut failure = Failure::status(error.status);
                if retryable && too_long && attempt + 1 < MAX_ATTEMPTS {
                    failure.retryable = Some(false);
                }
                return Err((failure, Some(error)));
            }
            let delay = error
                .hint_ms
                .unwrap_or_else(|| (BASE_DELAY_MS << attempt).max(NO_HINT_FLOOR_MS));
            (self.sleep)(Duration::from_millis(delay)).await;
            attempt += 1;
        }
    }

    /// Sends the request and returns the successful response.
    pub async fn open(
        &self,
        facts: &ProviderFacts,
        mut body: Map<String, Value>,
    ) -> Result<reqwest::Response, Failure> {
        let encode =
            |body: &Map<String, Value>| serde_json::to_vec(body).map_err(|_| Failure::status(502));
        let (failure, error) = match self.send_with_retry(facts, &encode(&body)?).await {
            Ok(response) => return Ok(response),
            Err(outcome) => outcome,
        };
        match error.and_then(|e| refit(facts, &e, &body)) {
            Some(max_tokens) => {
                body.insert(facts.max_tokens_field.clone(), max_tokens.into());
                self.send_with_retry(facts, &encode(&body)?)
                    .await
                    .map_err(|(failure, _)| failure)
            }
            None => Err(failure),
        }
    }

    /// Reads the SSE body to its end. `on_text` gets each text delta; when it
    /// returns false the caller has gone and reading stops.
    pub async fn read<F, Fut>(
        &self,
        mut response: reqwest::Response,
        limits: ReadLimits,
        mut on_text: F,
    ) -> Result<Reply, Option<Failure>>
    where
        F: FnMut(String) -> Fut,
        Fut: Future<Output = bool>,
    {
        let mut parser = SseParser::new(limits.max_event_bytes);
        let mut state = Accumulator::default();
        let mut received = 0usize;
        loop {
            let chunk = tokio::time::timeout(self.timeout, response.chunk())
                .await
                .map_err(|_| Some(Failure::status(504)))?
                .map_err(|e| Some(Failure::coded(network_code(&e))))?;
            let Some(chunk) = chunk else { break };
            received = received.saturating_add(chunk.len());
            if received > limits.max_bytes {
                return Err(Some(Failure::coded("UPSTREAM_REPLY_TOO_LARGE")));
            }
            let events = parser
                .feed(&chunk)
                .map_err(|_| Some(Failure::coded("UPSTREAM_EVENT_TOO_LARGE")))?;
            let mut done = false;
            for data in events {
                if let Some(text) = state.event(&data)? {
                    if !on_text(text).await {
                        return Err(None);
                    }
                }
                if let Some(failure) = state.failed.take() {
                    return Err(Some(failure));
                }
                if limits.stop_at_done && data == "[DONE]" {
                    done = true;
                    break;
                }
            }
            if done {
                tokio::spawn(tokio::time::timeout(DRAIN, async move {
                    while let Ok(Some(_)) = response.chunk().await {}
                }));
                break;
            }
        }
        state.finish()
    }
}

#[derive(Default)]
struct Accumulator {
    reply: Reply,
    calls: BTreeMap<u64, ToolCall>,
    keys_by_id: HashMap<String, u64>,
    last_key: Option<u64>,
    next_key: u64,
    bad: bool,
    terminal: bool,
    /// Set by an event that both added text and ended the reply in error.
    failed: Option<Failure>,
}

/// JavaScript truthiness, for the `error` field of a chunk.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        _ => true,
    }
}

impl Accumulator {
    /// Takes one event; returns the text it added, if any.
    fn event(&mut self, data: &str) -> Result<Option<String>, Option<Failure>> {
        if data == "[DONE]" {
            self.terminal = true;
            return Ok(None);
        }
        if data.is_empty() {
            return Ok(None);
        }
        let Ok(chunk) = serde_json::from_str::<Value>(data) else {
            self.bad = true;
            return Ok(None);
        };
        if truthy(&chunk["error"]) {
            return Err(Some(Failure::coded("OPENAI_COMPAT_STREAM_ERROR_FRAME")));
        }
        if chunk["usage"].is_object() {
            self.reply.usage = Some(chunk["usage"].clone());
        }
        if self.reply.model.is_none() {
            self.reply.model = chunk["model"]
                .as_str()
                .filter(|m| !m.is_empty())
                .map(str::to_owned);
        }
        let choice = &chunk["choices"][0];
        let text = choice["delta"]["content"]
            .as_str()
            .filter(|t| !t.is_empty())
            .map(str::to_owned);
        if let Some(text) = &text {
            self.reply.text.push_str(text);
        }
        for call in choice["delta"]["tool_calls"]
            .as_array()
            .into_iter()
            .flatten()
        {
            self.tool_call(call);
        }
        match choice["finish_reason"].as_str() {
            Some("error") => {
                self.failed = Some(Failure::coded("OPENAI_COMPAT_STREAM_FINISH_ERROR"));
            }
            Some(reason) if !reason.is_empty() => {
                self.terminal = true;
                self.reply.finish_reason = Some(reason.to_owned());
            }
            _ => {}
        }
        Ok(text)
    }

    /// Joins the fragments of one tool call, with or without an index.
    fn tool_call(&mut self, call: &Value) {
        let index = match &call["index"] {
            Value::Null => None,
            v => match v.as_u64().filter(|i| *i < 1 << 53) {
                Some(i) => Some(i),
                None => {
                    self.bad = true;
                    return;
                }
            },
        };
        let id = call["id"].as_str().filter(|i| !i.is_empty());
        let name = call["function"]["name"].as_str().filter(|n| !n.is_empty());
        let known = id.and_then(|i| self.keys_by_id.get(i).copied());
        let key = index.or(known).unwrap_or(match self.last_key {
            Some(last) if id.is_none() && name.is_none() => last,
            _ => self.next_key,
        });
        if known.is_some_and(|k| k != key) {
            self.bad = true;
            return;
        }
        self.next_key = self.next_key.max(key + 1);
        self.last_key = Some(key);
        if let (Some(state), Some(id)) = (self.calls.get(&key), id) {
            if state.id != id && self.keys_by_id.contains_key(&state.id) {
                self.bad = true;
                return;
            }
        }
        let state = self.calls.entry(key).or_insert_with(|| ToolCall {
            id: format!("call_{key}_{}", chrono::Utc::now().timestamp_millis()),
            ..ToolCall::default()
        });
        if let Some(id) = id {
            state.id = id.to_owned();
            self.keys_by_id.insert(id.to_owned(), key);
        }
        if let Some(name) = name {
            state.name = name.to_owned();
        }
        if let Some(arguments) = call["function"]["arguments"].as_str() {
            state.arguments.push_str(arguments);
        }
    }

    fn finish(mut self) -> Result<Reply, Option<Failure>> {
        if self.bad {
            return Err(None);
        }
        if !self.terminal {
            return Err(Some(Failure::coded("OPENAI_COMPAT_STREAM_TRUNCATED")));
        }
        self.reply.tool_calls = self.calls.into_values().collect();
        Ok(self.reply)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::{HeaderMap, HeaderValue};

    fn hint(name: &'static str, value: &str) -> Option<u64> {
        let mut headers = HeaderMap::new();
        headers.insert(name, HeaderValue::from_str(value).ok()?);
        retry_hint(&headers)
    }

    #[test]
    fn retry_hints() {
        assert_eq!(hint("retry-after", "1.5"), Some(1500));
        assert_eq!(hint("retry-after", "6m0s"), Some(360_000));
        assert_eq!(hint("retry-after", "500ms"), Some(500));
        assert_eq!(
            hint("retry-after", "Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(0)
        );
        assert_eq!(hint("retry-after", "soon"), None);
        assert_eq!(hint("x-ratelimit-reset", "100"), Some(100_000));
        assert_eq!(hint("x-ratelimit-remaining", "0"), Some(1000));
    }

    #[test]
    fn tool_call_fragments_join() {
        let mut state = Accumulator::default();
        for data in [
            r#"{"choices":[{"delta":{"tool_calls":[{"id":"a","function":{"name":"f","arguments":"{"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"}"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"id":"b","function":{"name":"g"}}]},"finish_reason":"tool_calls"}]}"#,
        ] {
            assert!(state.event(data).is_ok());
        }
        let reply = state.finish().map_err(|_| ()).unwrap_or_default();
        assert_eq!(reply.tool_calls.len(), 2);
        assert_eq!(reply.tool_calls[0].arguments, "{}");
    }
}
