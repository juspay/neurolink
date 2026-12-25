//! The chat completions request body a provider puts on the wire.

use serde_json::{json, Map, Value};

use crate::connection::Env;
use crate::error::RulesError;
use crate::lookups::Lookup;
use crate::numbers;
use crate::registry::{ProviderKind, Rules};
use crate::schema::{CompletionBudget, OmitMaxTokens, RequestFields};

/// A chat request in OpenAI shape, before any provider rule.
/// The most output tokens TypeScript's option validation lets through.
const MAX_TOKENS_ACCEPTED: u64 = 128_000;

#[derive(Debug, Clone, Default)]
pub struct ChatRequest {
    pub model: String,
    pub messages: Vec<Value>,
    pub max_tokens: Option<u64>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub presence_penalty: Option<f64>,
    pub frequency_penalty: Option<f64>,
    pub seed: Option<i64>,
    pub stop: Vec<String>,
    /// Refused unless `wire_schemas` is set.
    pub tools: Option<Vec<Value>>,
    pub tool_choice: Option<Value>,
    /// A JSON schema here is refused unless `wire_schemas` is set.
    pub response_format: Option<Value>,
    pub stream: bool,
    /// The caller states that `tools` and `response_format` are already what
    /// TypeScript would put on the wire. The crate rewrites neither.
    pub wire_schemas: bool,
    /// The caller states that `max_tokens` is already what TypeScript would
    /// send, and is only valid with `max_tokens` set. Without it the crate
    /// applies the limit and default of the JSON files. For a ceiling only the
    /// caller can know, such as one a LiteLLM proxy advertises.
    pub max_tokens_resolved: bool,
    /// The caller states that `model` is already the id to send, as
    /// `Connection::model` is. Without it the name is read as the caller of
    /// TypeScript would name it, so an alias is rewritten.
    pub model_resolved: bool,
}

const JSON_INSTRUCTION: &str = "Respond with valid JSON only — no prose, no markdown fencing.";

fn has_word_json(text: &str) -> bool {
    let bytes = text.to_ascii_lowercase().into_bytes();
    let word = |b: Option<&u8>| b.is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_');
    (0..bytes.len()).any(|at| {
        bytes[at..].starts_with(b"json")
            && !word(at.checked_sub(1).and_then(|i| bytes.get(i)))
            && !word(bytes.get(at + 4))
    })
}

fn mentions_json(message: &Value) -> bool {
    match message.get("content") {
        Some(Value::String(text)) => has_word_json(text),
        Some(Value::Array(parts)) => parts.iter().any(|part| {
            part.get("text")
                .and_then(Value::as_str)
                .is_some_and(has_word_json)
        }),
        _ => false,
    }
}

/// `model.replace(/^.*\//, "")`: the last `/` of the first line.
fn without_path(model: &str) -> &str {
    let line = model
        .find(['\n', '\r', '\u{2028}', '\u{2029}'])
        .unwrap_or(model.len());
    model[..line]
        .rfind('/')
        .map_or(model, |at| &model[at + 1..])
}

fn flatten_content(message: &Value) -> Value {
    let text = match message.get("content") {
        Some(Value::String(text)) => return text.clone().into(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<String>(),
        _ => String::new(),
    };
    text.into()
}

impl Rules {
    /// The request field names of a wire.
    pub fn request_fields(&self, id: &str) -> Result<&RequestFields, RulesError> {
        self.file(id)?
            .request_fields
            .as_ref()
            .ok_or_else(|| RulesError::Unknown(format!("{id}.requestFields")))
    }

    fn move_budget(&self, body: &mut Map<String, Value>) -> Result<(), RulesError> {
        let fields = self.request_fields("openai-chat")?;
        let completion = fields.max_completion_tokens.as_ref().ok_or_else(|| {
            RulesError::Unknown("openai-chat.requestFields.maxCompletionTokens".into())
        })?;
        if let Some(budget) = body.shift_remove(&fields.max_tokens) {
            body.insert(completion.clone(), budget);
        }
        Ok(())
    }

    /// The JSON body for one chat completions request.
    pub fn chat_body(&self, provider: &str, request: &ChatRequest) -> Result<Value, RulesError> {
        let summary = self.require(provider)?;
        let (entry, profile) = match summary.kind {
            ProviderKind::Catalog => (self.catalog.get(&summary.name), None),
            ProviderKind::ChatProfile => (None, Some(self.profile(&summary.name)?)),
            _ => {
                return Err(RulesError::Refused(format!(
                    "{} is not on the chat completions wire",
                    summary.name
                )))
            }
        };
        if let Some(profile) = profile {
            self.refuse_hooks(profile, Lookup::Request)?;
        }
        let policy = profile.and_then(|p| p.request.as_ref());
        let quirks = entry.and_then(|e| e.quirks.as_ref());
        let values = request
            .messages
            .iter()
            .chain(request.tools.iter().flatten());
        let values = values
            .chain(&request.tool_choice)
            .chain(&request.response_format);
        if request.seed.is_some_and(|s| !numbers::exact(s.into()))
            || values.into_iter().any(numbers::holds_inexact)
        {
            return Err(RulesError::Unsupported(
                "a whole number JavaScript cannot hold".into(),
            ));
        }
        let model = request.model.as_str();
        let fields = self.request_fields("openai-chat")?;

        crate::reserved::refuse(model)?;
        if crate::connection::js_trim(model).is_empty() {
            // `connect` picks the model; a body does not read the environment.
            return Err(RulesError::Unsupported("a request without a model".into()));
        }
        let model = self
            .model_alias(&summary.name, model)
            .filter(|_| !request.model_resolved)
            .unwrap_or(model);

        // The shared client asks as "openai-compatible" whatever the provider.
        let (temperature, top_p) =
            self.wire_sampling_params(&summary.name, model, request.temperature, request.top_p)?;

        if request.max_tokens_resolved && request.max_tokens.is_none() {
            // TypeScript's own default would be missing from the body.
            return Err(RulesError::Unsupported(
                "max_tokens_resolved without max_tokens".into(),
            ));
        }

        // What TypeScript checks before it sends anything.
        if request
            .temperature
            .is_some_and(|t| !(0.0..=2.0).contains(&t))
        {
            return Err(RulesError::Refused(
                "temperature must be between 0 and 2".into(),
            ));
        }
        let mut omit = false;
        if policy.and_then(|p| p.omit_max_tokens_for) == Some(OmitMaxTokens::Gemini25) {
            let short = model.rsplit('/').next().unwrap_or(model);
            omit = !short.is_empty() && self.in_family("gemini25", short)?;
        }
        // An omitted limit is never looked up; only zero still fails in TypeScript.
        let max_tokens = if request.max_tokens_resolved || omit {
            request.max_tokens
        } else {
            self.safe_max_tokens(&summary.name, Some(model), request.max_tokens)?
        };
        if max_tokens == Some(0) || (!omit && max_tokens.is_some_and(|n| n > MAX_TOKENS_ACCEPTED)) {
            return Err(RulesError::Refused(format!(
                "maxTokens must be between 1 and {MAX_TOKENS_ACCEPTED}"
            )));
        }
        let max_tokens = max_tokens.filter(|_| !omit);
        let mut body = Map::new();
        body.insert("model".into(), model.into());
        body.insert("messages".into(), Value::Array(request.messages.clone()));
        if request.stream {
            body.insert("stream".into(), true.into());
            body.insert("stream_options".into(), json!({ "include_usage": true }));
        }
        let mut put = |name: Option<&String>, field: &str, value: Option<Value>| {
            let Some(value) = value else { return Ok(()) };
            let name = name
                .ok_or_else(|| RulesError::Unknown(format!("openai-chat.requestFields.{field}")))?;
            body.insert(name.clone(), value);
            Ok::<_, RulesError>(())
        };
        put(
            Some(&fields.max_tokens),
            "maxTokens",
            max_tokens.map(Value::from),
        )?;
        put(
            Some(&fields.temperature),
            "temperature",
            temperature.map(Value::from),
        )?;
        put(Some(&fields.top_p), "topP", top_p.map(Value::from))?;
        put(
            fields.presence_penalty.as_ref(),
            "presencePenalty",
            request.presence_penalty.map(Value::from),
        )?;
        put(
            fields.frequency_penalty.as_ref(),
            "frequencyPenalty",
            request.frequency_penalty.map(Value::from),
        )?;
        put(fields.seed.as_ref(), "seed", request.seed.map(Value::from))?;
        put(
            Some(&fields.stop_sequences),
            "stopSequences",
            (!request.stop.is_empty()).then(|| json!(request.stop)),
        )?;

        // TypeScript sends no `tools` field for an empty list.
        let tools = request.tools.as_ref().filter(|t| !t.is_empty());
        let has_tools = tools.is_some();
        if let Some(tools) = tools {
            if !request.wire_schemas {
                return Err(RulesError::Rewrite("normalizeWireToolSchema"));
            }
            body.insert("tools".into(), Value::Array(tools.clone()));
        }
        if let Some(choice) = request.tool_choice.as_ref().filter(|_| has_tools) {
            body.insert("tool_choice".into(), choice.clone());
        }

        let with_tools = entry
            .and_then(|e| e.capabilities.as_ref())
            .map(|c| c.structured_output_with_tools)
            .or_else(|| policy.and_then(|p| p.structured_output_with_tools))
            == Some(true);
        if let Some(format) = &request.response_format {
            if !has_tools || with_tools {
                let downgrade = quirks.is_some_and(|q| q.response_format_downgrade.is_some())
                    && format.get("type").and_then(Value::as_str) == Some("json_schema");
                let schema = format.get("type").and_then(Value::as_str) == Some("json_schema");
                if schema && !downgrade && !request.wire_schemas {
                    return Err(RulesError::Rewrite("v3ResponseFormatToOpenAI"));
                }
                let format = if downgrade {
                    json!({ "type": "json_object" })
                } else {
                    format.clone()
                };
                body.insert("response_format".into(), format);
            }
        }

        if let Some(quirks) = quirks {
            if quirks.max_tokens_field.is_some() {
                self.move_budget(&mut body)?;
            }
            if quirks.omit_stream_options == Some(true) {
                body.shift_remove("stream_options");
            }
            if quirks.reject_required_tool_choice == Some(true)
                && has_tools
                && body.get("tool_choice").and_then(Value::as_str) == Some("required")
            {
                return Err(RulesError::Refused(
                    "tool_choice='required' is not supported by this endpoint; use auto, none or a named tool choice".into(),
                ));
            }
            if quirks.message_content_format.is_some() {
                if let Some(Value::Array(messages)) = body.get_mut("messages") {
                    for message in messages {
                        let content = flatten_content(message);
                        if let Some(message) = message.as_object_mut() {
                            message.insert("content".into(), content);
                        }
                    }
                }
            }
        }
        // Some models take function tools only on `/responses`, which this crate
        // does not build. The host is not known here, so a gateway is refused too.
        if has_tools
            && policy.and_then(|p| p.responses_api_for_tools) == Some(true)
            && self.in_family("responsesApiForTools", without_path(model))?
        {
            return Err(RulesError::Unsupported(
                "function tools over the Responses API".into(),
            ));
        }
        // Some reasoning models take function tools here only with reasoning off.
        if has_tools && policy.and_then(|p| p.reasoning_off_for_tools) == Some(true) {
            let short = without_path(model);
            if self.in_family("chatToolsNeedReasoningOff", short)? {
                let name = fields.reasoning_effort.as_ref().ok_or_else(|| {
                    RulesError::Unknown("openai-chat.requestFields.reasoningEffort".into())
                })?;
                body.insert(name.clone(), "none".into());
            }
        }
        if policy.and_then(|p| p.completion_budget) == Some(CompletionBudget::MaxCompletionTokens) {
            let short = without_path(model);
            if self.in_family("maxCompletionTokens", short)? {
                self.move_budget(&mut body)?;
            }
        }

        let json_object = body
            .get("response_format")
            .and_then(|f| f.get("type"))
            .and_then(Value::as_str)
            == Some("json_object");
        if json_object {
            if let Some(Value::Array(messages)) = body.get_mut("messages") {
                if !messages.iter().any(mentions_json) {
                    messages.insert(0, json!({ "role": "system", "content": JSON_INSTRUCTION }));
                }
            }
        }
        Ok(Value::Object(body))
    }

    /// Whether `generate` uses the streaming wire for this provider.
    pub fn streams_generate(&self, provider: &str, env: &Env) -> Result<bool, RulesError> {
        let summary = self.require(provider)?;
        Ok(self
            .profiles
            .get(&summary.name)
            .and_then(|p| p.request.as_ref())
            .and_then(|r| r.streaming_generate_env.as_ref())
            .is_some_and(|name| env.get(name).map(String::as_str) != Some("false")))
    }

    /// Whether earlier reasoning goes back as `reasoning_content`.
    pub fn replays_reasoning(&self, provider: &str) -> Result<bool, RulesError> {
        let summary = self.require(provider)?;
        Ok(self
            .catalog
            .get(&summary.name)
            .and_then(|e| e.quirks.as_ref())
            .and_then(|q| q.replay_reasoning_content)
            == Some(true))
    }
}
