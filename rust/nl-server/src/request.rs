//! The client request: what is accepted, and the upstream body built from it.
//! Anything not listed here is refused by name.

use std::collections::HashSet;

use serde_json::{json, Map, Value};

use crate::facts::ProviderFacts;

/// How the server treats a request.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    /// Follow the OpenAI contract: messages, tools and response_format go
    /// upstream as sent, and tool calls and usage come back.
    OpenAi,
    /// Match the TypeScript route, defects included, for requests both accept.
    TsCompat,
}

/// `parseOpenAIRequest` in `src/lib/proxy/openaiFormat.ts`.
const DEFAULT_MAX_TOKENS: u64 = 4096;
/// `validateTextGenerationOptions` in `src/lib/utils/parameterValidation.ts`.
const MAX_TOKENS_LIMIT: u64 = 128_000;
/// The most functions the OpenAI API takes in one request.
const MAX_TOOLS: usize = 128;
/// The most values a request body may hold. Each costs far more memory built
/// than sent, so this bounds what a field that is only refused can take.
const MAX_JSON_VALUES: usize = 200_000;

/// System text the TypeScript path adds when a request carries history:
/// `CONVERSATION_INSTRUCTIONS` in `src/lib/config/conversationMemory.ts`.
const HISTORY_INSTRUCTIONS: &str = "\n\nIMPORTANT: You are continuing an ongoing conversation. The previous messages in this conversation contain important context including:\n- Names, personal information, and preferences shared by the user\n- Projects, tasks, and topics discussed previously  \n- Any decisions, agreements, or conclusions reached\n\nAlways reference and build upon this conversation history when relevant. If the user asks about information mentioned earlier in the conversation, refer to those previous messages to provide accurate, contextual responses.";

/// The `json_object` instruction in
/// `src/lib/providers/openaiChatCompletionsClient.ts`.
const JSON_ONLY: &str = "Respond with valid JSON only \u{2014} no prose, no markdown fencing.";

/// A request refused before anything is sent upstream.
#[derive(Debug, PartialEq)]
pub struct Refusal {
    pub message: String,
    pub code: Option<&'static str>,
    pub retryable: Option<bool>,
}

fn refuse(message: impl Into<String>) -> Refusal {
    Refusal {
        message: message.into(),
        code: None,
        retryable: None,
    }
}

#[derive(Debug)]
pub struct Prepared {
    pub model: String,
    pub stream: bool,
    /// The caller asked for a usage chunk at the end of the stream.
    pub include_usage: bool,
    pub body: Map<String, Value>,
    /// The TypeScript route fails this request without calling upstream, with
    /// its generic upstream error. Only set in `TsCompat`.
    pub fails_in_sdk: bool,
}

pub const MISSING_FIELDS: &str = "Request must include 'model' and 'messages' fields";

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

fn only_keys(map: &Map<String, Value>, allowed: &[&str], what: &str) -> Result<(), Refusal> {
    match map.keys().find(|k| !allowed.contains(&k.as_str())) {
        Some(key) => Err(refuse(format!("Unsupported {what} field: '{key}'"))),
        None => Ok(()),
    }
}

/// A present, non-null field.
fn get<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    map.get(key).filter(|v| !v.is_null())
}

struct Message<'a> {
    role: &'a str,
    /// Text of the message, parts joined by a newline.
    text: Option<String>,
    raw: &'a Map<String, Value>,
}

fn text_of(content: &Value, role: &str, mode: Mode) -> Result<String, Refusal> {
    match content {
        Value::String(s) => Ok(s.clone()),
        Value::Array(parts) if role == "user" || mode == Mode::OpenAi => {
            let mut texts = Vec::new();
            for part in parts {
                match (part["type"].as_str(), part["text"].as_str()) {
                    (Some("text"), Some(text)) => texts.push(text),
                    _ => return Err(refuse("Only text content parts are supported")),
                }
            }
            Ok(texts.join("\n"))
        }
        _ => Err(refuse(format!(
            "Unsupported content for a '{role}' message"
        ))),
    }
}

fn parse_message(value: &Value, mode: Mode) -> Result<Message<'_>, Refusal> {
    let raw = value
        .as_object()
        .ok_or_else(|| refuse("Each message must be an object"))?;
    let role = raw
        .get("role")
        .and_then(Value::as_str)
        .ok_or_else(|| refuse("Each message needs a role"))?;
    let allowed: &[&str] = match role {
        "system" | "user" => &["role", "content"],
        // An OpenAI reply echoed back carries `refusal: null`.
        "assistant" if mode == Mode::OpenAi && raw.get("refusal") == Some(&Value::Null) => {
            &["role", "content", "tool_calls", "refusal"]
        }
        "assistant" => &["role", "content", "tool_calls"],
        "tool" => &["role", "content", "tool_call_id"],
        _ => return Err(refuse(format!("Unsupported message role: '{role}'"))),
    };
    only_keys(raw, allowed, "message")?;
    let calls = get(raw, "tool_calls");
    if let Some(calls) = calls {
        let valid = calls.as_array().is_some_and(|calls| {
            calls.iter().all(|c| {
                c["id"].is_string()
                    && c["function"]["name"].is_string()
                    && c["function"]["arguments"].is_string()
            })
        });
        if !valid {
            return Err(refuse("tool_calls must hold function calls"));
        }
    }
    if role == "tool" && !raw.get("tool_call_id").is_some_and(Value::is_string) {
        return Err(refuse("A tool message needs a tool_call_id"));
    }
    let text = match get(raw, "content") {
        Some(content) => Some(text_of(content, role, mode)?),
        None if role == "assistant" => None,
        None => return Err(refuse(format!("A '{role}' message needs content"))),
    };
    Ok(Message { role, text, raw })
}

/// The messages the TypeScript route sends upstream.
fn ts_messages(messages: &[Message<'_>]) -> (Vec<Value>, bool) {
    let system: Vec<&str> = messages
        .iter()
        .filter(|m| m.role == "system")
        .filter_map(|m| m.text.as_deref())
        .collect();
    let mut system = js_trim(&system.join("\n\n")).to_owned();

    let mut turns: Vec<(&str, String)> = Vec::new();
    let mut prompt = String::new();
    for message in messages {
        let text = message.text.clone().unwrap_or_default();
        match message.role {
            "user" => {
                prompt.clone_from(&text);
                turns.push(("user", text));
            }
            "assistant" => {
                let mut parts = Vec::new();
                if !text.is_empty() {
                    parts.push(text);
                }
                for call in message
                    .raw
                    .get("tool_calls")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    parts.push(format!(
                        "[tool_use:{}:{}] {}",
                        call["id"].as_str().unwrap_or_default(),
                        call["function"]["name"].as_str().unwrap_or_default(),
                        call["function"]["arguments"].as_str().unwrap_or_default(),
                    ));
                }
                turns.push(("assistant", parts.join("\n")));
            }
            "tool" => turns.push((
                "user",
                format!(
                    "[tool_result:{}] {text}",
                    message.raw["tool_call_id"].as_str().unwrap_or_default()
                ),
            )),
            _ => {}
        }
    }
    // The route drops the last turn, whatever it is, and re-adds the last
    // user text as the prompt.
    turns.pop();
    if !turns.is_empty() {
        system.push_str(HISTORY_INSTRUCTIONS);
    }

    let mut out = Vec::new();
    let system = js_trim(&system);
    if !system.is_empty() {
        out.push(json!({"role": "system", "content": system}));
    }
    for (role, content) in turns {
        if !js_trim(&content).is_empty() {
            out.push(json!({"role": role, "content": content}));
        }
    }
    let prompt = js_trim(&prompt);
    out.push(json!({"role": "user", "content": prompt}));
    (out, prompt.is_empty())
}

/// Keywords the TypeScript tool path rewrites. A schema holding one is refused
/// in `TsCompat` rather than sent differently. The rewriting is in
/// `src/lib/utils/schemaConversion.ts`.
const REWRITTEN_KEYWORDS: &[&str] = &[
    "$ref",
    "$defs",
    "definitions",
    "$schema",
    "$id",
    "$comment",
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "if",
    "then",
    "else",
    "contains",
    "propertyNames",
    "prefixItems",
    "patternProperties",
];

fn check_schema(node: &Value, root: bool) -> Result<(), Refusal> {
    let Some(map) = node.as_object() else {
        return Err(refuse("A tool schema node must be an object"));
    };
    if let Some(key) = map
        .keys()
        .find(|k| REWRITTEN_KEYWORDS.contains(&k.as_str()))
    {
        return Err(refuse(format!("Unsupported tool schema keyword: '{key}'")));
    }
    if !root && !map.contains_key("type") {
        return Err(refuse("Each nested tool schema node needs a 'type'"));
    }
    if let Some(properties) = map.get("properties").and_then(Value::as_object) {
        for child in properties.values() {
            check_schema(child, false)?;
        }
    }
    for key in ["items", "additionalProperties"] {
        if let Some(child) = map.get(key).filter(|v| v.is_object()) {
            check_schema(child, false)?;
        }
    }
    Ok(())
}

fn valid_tool_name(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= 64
        && name != "__proto__"
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn parse_tools(value: &Value, mode: Mode) -> Result<(Vec<Value>, Vec<&str>), Refusal> {
    let list = value
        .as_array()
        .ok_or_else(|| refuse("tools must be an array"))?;
    if list.len() > MAX_TOOLS {
        return Err(refuse(format!("At most {MAX_TOOLS} tools are supported")));
    }
    let mut wire = Vec::new();
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    for tool in list {
        let tool = tool
            .as_object()
            .ok_or_else(|| refuse("Each tool must be an object"))?;
        only_keys(tool, &["type", "function"], "tool")?;
        if tool.get("type").and_then(Value::as_str) != Some("function") {
            return Err(refuse("Only function tools are supported"));
        }
        let function = tool
            .get("function")
            .and_then(Value::as_object)
            .ok_or_else(|| refuse("A tool needs a function"))?;
        only_keys(
            function,
            &["name", "description", "parameters", "strict"],
            "tool function",
        )?;
        let name = function
            .get("name")
            .and_then(Value::as_str)
            .filter(|n| valid_tool_name(n))
            .ok_or_else(|| refuse("Tool names must match [a-zA-Z_][a-zA-Z0-9_-]{0,63}"))?;
        if !seen.insert(name) {
            return Err(refuse(format!("Duplicate tool name: '{name}'")));
        }
        names.push(name);
        if mode == Mode::OpenAi {
            wire.push(Value::Object(tool.clone()));
            continue;
        }
        let mut parameters = match get(function, "parameters") {
            Some(schema) => {
                check_schema(schema, true)?;
                schema.clone()
            }
            None => json!({"type": "object"}),
        };
        if let Some(map) = parameters.as_object_mut() {
            if !map.contains_key("type") {
                map.insert("type".into(), "object".into());
                map.entry("properties").or_insert_with(|| json!({}));
            }
        }
        let mut wire_function = Map::new();
        wire_function.insert("name".into(), name.into());
        if let Some(text) = get(function, "description")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty())
        {
            wire_function.insert("description".into(), text.into());
        }
        wire_function.insert("parameters".into(), parameters);
        wire.push(json!({"type": "function", "function": wire_function}));
    }
    Ok((wire, names))
}

fn parse_tool_choice(value: &Value, names: &[&str]) -> Result<Value, Refusal> {
    if let Some(mode) = value.as_str() {
        if ["auto", "none", "required"].contains(&mode) {
            return Ok(value.clone());
        }
    } else if value["type"].as_str() == Some("function") {
        if let Some(name) = value["function"]["name"].as_str() {
            if names.contains(&name) {
                return Ok(json!({"type": "function", "function": {"name": name}}));
            }
        }
    }
    Err(refuse(
        "tool_choice must be auto, none, required or one of the offered tools",
    ))
}

fn number(map: &Map<String, Value>, key: &str) -> Result<Option<Value>, Refusal> {
    match get(map, key) {
        None => Ok(None),
        Some(v) if v.is_number() => Ok(Some(v.clone())),
        Some(_) => Err(refuse(format!("{key} must be a number"))),
    }
}

/// `None` when the value is not a positive whole number.
fn positive_integer(value: &Value) -> Option<u64> {
    value.as_u64().filter(|n| *n > 0).or_else(|| {
        value
            .as_f64()
            .filter(|f| f.fract() == 0.0 && *f > 0.0 && *f <= 9_007_199_254_740_991.0)
            .map(|f| f as u64)
    })
}

fn contains_json_word(messages: &[Value]) -> bool {
    let has = |s: &str| {
        s.to_ascii_lowercase()
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .any(|word| word == "json")
    };
    messages.iter().any(|m| match &m["content"] {
        Value::String(s) => has(s),
        Value::Array(parts) => parts.iter().any(|p| p["text"].as_str().is_some_and(has)),
        _ => false,
    })
}

/// Counts the values a JSON text would build, without building them: every
/// array, object and comma outside a string.
fn too_many_values(body: &[u8]) -> bool {
    let (mut in_string, mut escaped, mut count) = (false, false, 0usize);
    for &byte in body {
        if in_string {
            match byte {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => in_string = false,
                _ => {}
            }
        } else {
            match byte {
                b'"' => in_string = true,
                b'[' | b'{' | b',' => count += 1,
                _ => {}
            }
        }
    }
    count > MAX_JSON_VALUES
}

pub fn prepare(body: &[u8], facts: &ProviderFacts, mode: Mode) -> Result<Prepared, Refusal> {
    if too_many_values(body) {
        return Err(refuse("The request holds too many JSON values"));
    }
    let value: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let request = value.as_object().ok_or_else(|| refuse(MISSING_FIELDS))?;
    let model = request
        .get("model")
        .and_then(Value::as_str)
        .filter(|m| !m.is_empty())
        .ok_or_else(|| refuse(MISSING_FIELDS))?;
    let raw_messages = request
        .get("messages")
        .and_then(Value::as_array)
        .filter(|m| !m.is_empty())
        .ok_or_else(|| refuse(MISSING_FIELDS))?;

    let extra: &[&str] = match mode {
        Mode::OpenAi => &["user", "parallel_tool_calls"],
        Mode::TsCompat => &[],
    };
    let known: Vec<&str> = [
        "model",
        "messages",
        "stream",
        "stream_options",
        "n",
        "temperature",
        "top_p",
        "max_tokens",
        "max_completion_tokens",
        "stop",
        "tools",
        "tool_choice",
        "response_format",
    ]
    .iter()
    .chain(extra)
    .copied()
    .collect();
    only_keys(request, &known, "request")?;
    if get(request, "user").is_some_and(|u| !u.is_string()) {
        return Err(refuse("user must be a string"));
    }
    if get(request, "n").is_some_and(|n| n.as_u64() != Some(1)) {
        return Err(refuse("Only n = 1 is supported"));
    }
    let stream = match get(request, "stream") {
        None => false,
        Some(v) => v
            .as_bool()
            .ok_or_else(|| refuse("stream must be a boolean"))?,
    };
    let mut include_usage = false;
    if let Some(options) = get(request, "stream_options") {
        let wanted = options["include_usage"].as_bool();
        match wanted {
            Some(wanted) if stream && *options == json!({"include_usage": wanted}) => {
                include_usage = wanted;
            }
            _ => {
                return Err(refuse(
                    "stream_options supports only include_usage, on a stream",
                ))
            }
        }
    }

    let messages = raw_messages
        .iter()
        .map(|m| parse_message(m, mode))
        .collect::<Result<Vec<_>, _>>()?;

    let budget = get(request, "max_tokens").or_else(|| get(request, "max_completion_tokens"));
    let max_tokens = match budget {
        None => DEFAULT_MAX_TOKENS,
        Some(v) => positive_integer(v).ok_or(Refusal {
            message: "Requested output tokens must be a positive safe integer".into(),
            code: Some("invalid_output_budget"),
            retryable: Some(false),
        })?,
    };

    let mut temperature = number(request, "temperature")?;
    let mut top_p = number(request, "top_p")?;
    let out_of_range = temperature
        .as_ref()
        .and_then(Value::as_f64)
        .is_some_and(|t| !(0.0..=2.0).contains(&t));
    let over_budget = max_tokens > MAX_TOKENS_LIMIT;
    if mode == Mode::OpenAi {
        if out_of_range {
            return Err(refuse("temperature must be between 0 and 2"));
        }
        if over_budget {
            return Err(refuse(format!(
                "max_tokens must be at most {MAX_TOKENS_LIMIT}"
            )));
        }
    }

    let matches = |list: &[fancy_regex::Regex]| {
        list.iter()
            .any(|r| r.is_match(&model.to_ascii_lowercase()).unwrap_or(false))
    };
    if matches(&facts.sampling_rejected) {
        temperature = None;
        top_p = None;
    } else if temperature.is_some() && matches(&facts.sampling_exclusive) {
        top_p = None;
    }

    let stop = match get(request, "stop") {
        None => Vec::new(),
        Some(Value::String(s)) if s.is_empty() => Vec::new(),
        Some(Value::String(s)) => vec![Value::String(s.clone())],
        Some(Value::Array(a)) if a.iter().all(Value::is_string) => a.clone(),
        Some(_) => return Err(refuse("stop must be a string or an array of strings")),
    };

    let (tools, names) = match get(request, "tools") {
        Some(v) => parse_tools(v, mode)?,
        None => (Vec::new(), Vec::new()),
    };
    let mut rejected_choice = false;
    let tool_choice = get(request, "tool_choice")
        .map(|v| parse_tool_choice(v, &names))
        .transpose()?;
    if !tools.is_empty() {
        let supported = facts
            .tool_models
            .iter()
            .find(|(id, _)| id == model)
            .map(|(_, t)| *t)
            .or(facts.supports_tools);
        if supported != Some(true) {
            return Err(refuse(format!(
                "Tools are not supported for provider '{}' with this model",
                facts.id
            )));
        }
        if facts.reject_required_tool_choice
            && tool_choice.as_ref().and_then(Value::as_str) == Some("required")
        {
            if mode == Mode::OpenAi {
                return Err(refuse("tool_choice 'required' is not supported here"));
            }
            // The TypeScript client fails the request before sending it.
            rejected_choice = true;
        }
    }

    let parallel = get(request, "parallel_tool_calls");
    if parallel.is_some_and(|p| !p.is_boolean() || tools.is_empty()) {
        return Err(refuse(
            "parallel_tool_calls must be a boolean, sent together with tools",
        ));
    }

    let response_format = match get(request, "response_format") {
        None => None,
        Some(v) => match v["type"].as_str() {
            Some("text" | "json_object") => Some(v.clone()),
            Some("json_schema") if v["json_schema"]["schema"].is_object() => Some(v.clone()),
            _ => return Err(refuse("Unsupported response_format")),
        },
    };

    let mut fails_in_sdk = false;
    let mut wire_messages = match mode {
        Mode::TsCompat => {
            let (messages, empty_prompt) = ts_messages(&messages);
            fails_in_sdk = empty_prompt || out_of_range || over_budget || rejected_choice;
            messages
        }
        Mode::OpenAi => messages
            .iter()
            .map(|m| {
                let mut raw = m.raw.clone();
                raw.remove("refusal");
                let plain = raw.get("content").is_some_and(Value::is_string);
                if facts.content_as_string && !plain {
                    let parts = raw.get("content").and_then(Value::as_array);
                    let joined: String = parts
                        .into_iter()
                        .flatten()
                        .filter_map(|p| p["text"].as_str())
                        .collect();
                    raw.insert("content".into(), joined.into());
                }
                Value::Object(raw)
            })
            .collect(),
    };

    // The TypeScript route parses response_format and never sends it.
    let mut response_format = response_format.filter(|_| mode == Mode::OpenAi);
    if let Some(format) = &response_format {
        if !tools.is_empty() && !facts.structured_output_with_tools {
            return Err(refuse(format!(
                "Provider '{}' cannot take tools and response_format together",
                facts.id
            )));
        }
        if facts.json_schema_to_json_object && format["type"] == "json_schema" {
            response_format = Some(json!({"type": "json_object"}));
        }
    }
    if response_format
        .as_ref()
        .is_some_and(|f| f["type"] == "json_object")
        && !contains_json_word(&wire_messages)
    {
        wire_messages.insert(0, json!({"role": "system", "content": JSON_ONLY}));
    }

    let mut body = Map::new();
    body.insert("model".into(), model.into());
    body.insert("messages".into(), Value::Array(wire_messages));
    body.insert("stream".into(), true.into());
    if !facts.omit_stream_options {
        body.insert("stream_options".into(), json!({"include_usage": true}));
    }
    body.insert(facts.max_tokens_field.clone(), max_tokens.into());
    if let Some(t) = temperature {
        body.insert(facts.temperature_field.clone(), t);
    }
    if let Some(p) = top_p {
        body.insert(facts.top_p_field.clone(), p);
    }
    if !stop.is_empty() {
        body.insert(facts.stop_field.clone(), Value::Array(stop));
    }
    if !tools.is_empty() {
        body.insert("tools".into(), Value::Array(tools));
        // The TypeScript path always names a choice when tools are offered.
        let choice = tool_choice.or_else(|| (mode == Mode::TsCompat).then(|| "auto".into()));
        if let Some(choice) = choice {
            body.insert("tool_choice".into(), choice);
        }
    }
    for (key, value) in [
        ("user", get(request, "user")),
        ("parallel_tool_calls", parallel),
    ] {
        if let Some(value) = value {
            body.insert(key.into(), value.clone());
        }
    }
    if let Some(format) = response_format {
        body.insert("response_format".into(), format);
    }

    Ok(Prepared {
        model: model.to_owned(),
        stream,
        include_usage,
        body,
        fails_in_sdk,
    })
}
