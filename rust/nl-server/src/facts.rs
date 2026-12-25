//! Provider facts, read at run time from the repository's JSON files.
//! `FactsSource` is the seam a typed rules crate can take over.

use std::path::PathBuf;

use fancy_regex::Regex;
use serde_json::Value;

/// Everything this server needs to know about one provider.
pub struct ProviderFacts {
    pub id: String,
    pub base_url: String,
    pub base_url_env: String,
    pub api_key_envs: Vec<String>,
    pub x_api_key_header: bool,
    /// `None` means it depends on the model.
    pub supports_tools: Option<bool>,
    pub tool_models: Vec<(String, bool)>,
    pub structured_output_with_tools: bool,
    pub json_schema_to_json_object: bool,
    pub reject_required_tool_choice: bool,
    pub max_tokens_field: String,
    pub temperature_field: String,
    pub top_p_field: String,
    pub stop_field: String,
    pub omit_stream_options: bool,
    /// The endpoint takes message content only as a plain string.
    pub content_as_string: bool,
    pub stream_timeout_ms: Option<u64>,
    /// Upstream finish reason to the internal name, and the default.
    pub finish_in: (Vec<(String, String)>, String),
    /// Internal finish reason to the name sent to the caller, and the default.
    pub finish_out: (Vec<(String, Option<String>)>, String),
    pub sampling_rejected: Vec<Regex>,
    pub sampling_exclusive: Vec<Regex>,
    pub overflow_patterns: Vec<Regex>,
    pub overflow_margin: i64,
}

pub trait FactsSource {
    fn load(&self, provider: &str) -> Result<ProviderFacts, String>;
}

/// Reads `catalog/<id>.json` and `rules/*.json` under the given directory.
pub struct JsonDir(pub PathBuf);

const KNOWN_QUIRKS: &[&str] = &[
    "autoSelectPriority",
    "authHeaderStyle",
    "maxTokensField",
    "messageContentFormat",
    "omitStreamOptions",
    "registryDefaultIgnoresModelEnvVar",
    "rejectRequiredToolChoice",
    "replayReasoningContent",
    "responseFormatDowngrade",
    "timeoutErrorClass",
    "timeouts",
];

impl JsonDir {
    fn read(&self, relative: &str) -> Result<Value, String> {
        let path = self.0.join(relative);
        let text = std::fs::read_to_string(&path)
            .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        serde_json::from_str(&text).map_err(|e| format!("{} is not JSON: {e}", path.display()))
    }
}

fn pairs(value: &Value) -> Vec<(String, Option<String>)> {
    value
        .as_object()
        .map(|map| {
            map.iter()
                .map(|(k, v)| (k.clone(), v.as_str().map(str::to_owned)))
                .collect()
        })
        .unwrap_or_default()
}

fn regexes(value: &Value, what: &str) -> Result<Vec<Regex>, String> {
    value
        .as_array()
        .ok_or_else(|| format!("{what} is missing"))?
        .iter()
        .map(|p| {
            let pattern = p.as_str().ok_or_else(|| format!("{what}: not a string"))?;
            Regex::new(&format!("(?i){pattern}")).map_err(|e| format!("{what}: {e}"))
        })
        .collect()
}

impl FactsSource for JsonDir {
    fn load(&self, provider: &str) -> Result<ProviderFacts, String> {
        if provider.is_empty()
            || !provider
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        {
            return Err("provider id must use a-z, 0-9 and '-'".into());
        }
        let entry = self.read(&format!("catalog/{provider}.json"))?;
        let refuse = |why: &str| format!("provider '{provider}' is not supported here: {why}");

        if entry["tier"].as_u64() != Some(2) || !entry["kind"].is_null() {
            return Err(refuse("only plain OpenAI-compatible chat entries are"));
        }
        if let Some(quirks) = entry["quirks"].as_object() {
            if let Some(key) = quirks.keys().find(|k| !KNOWN_QUIRKS.contains(&k.as_str())) {
                return Err(refuse(&format!("unknown quirk '{key}'")));
            }
        }
        let wire = &entry["wire"];
        if !wire["baseURLTemplate"].is_null() || !wire["extraCredentials"].is_null() {
            return Err(refuse("it builds its URL from extra credentials"));
        }
        if entry["capabilities"]["text"].as_bool() != Some(true) {
            return Err(refuse("it has no text capability"));
        }
        let descriptors = self.read("rules/descriptors.json")?;
        if contains_trait(&descriptors, "perplexityAttribution", provider) {
            return Err(refuse("it adds a request header from TypeScript code"));
        }

        let upper = provider.to_ascii_uppercase().replace('-', "_");
        let env = |kind: &str, suffix: &str| {
            wire["envOverrides"][kind]
                .as_str()
                .map_or_else(|| format!("{upper}_{suffix}"), str::to_owned)
        };
        let mut api_key_envs = vec![env("apiKey", "API_KEY")];
        if let Some(more) = wire["apiKeyFallbackEnvVars"].as_array() {
            api_key_envs.extend(more.iter().filter_map(|v| v.as_str().map(str::to_owned)));
        }

        let chat = self.read("rules/openai-chat.json")?;
        let proxy = self.read("rules/proxy.json")?;
        let families = self.read("rules/model-families.json")?;
        let recovery = self.read("rules/recovery.json")?;

        let field = |name: &str| {
            chat["requestFields"][name]
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| format!("requestFields.{name} is missing"))
        };
        let quirks = &entry["quirks"];
        let max_tokens_field = match quirks["maxTokensField"].as_str() {
            Some(name) => name.to_owned(),
            None => field("maxTokens")?,
        };
        let finish_default = |v: &Value| v["default"].as_str().unwrap_or("stop").to_owned();
        let chat_finish = &chat["finishReasons"]["chatCompletions"];
        let proxy_finish = &proxy["finishReasons"]["toOpenAI"];

        let mut overflow_patterns = Vec::new();
        for group in recovery["contextOverflowPatterns"]
            .as_array()
            .ok_or("contextOverflowPatterns is missing")?
        {
            overflow_patterns.extend(regexes(&group["patterns"], "contextOverflowPatterns")?);
        }

        let tool_models = entry["models"]["catalog"]
            .as_object()
            .map(|models| {
                models
                    .iter()
                    .filter_map(|(id, m)| m["tools"].as_bool().map(|t| (id.clone(), t)))
                    .collect()
            })
            .unwrap_or_default();

        Ok(ProviderFacts {
            id: provider.to_owned(),
            base_url: wire["baseURL"]
                .as_str()
                .ok_or_else(|| refuse("it has no base URL"))?
                .to_owned(),
            base_url_env: env("baseURL", "BASE_URL"),
            api_key_envs,
            x_api_key_header: quirks["authHeaderStyle"].as_str() == Some("x-api-key"),
            supports_tools: entry["capabilities"]["tools"].as_bool(),
            tool_models,
            structured_output_with_tools: entry["capabilities"]["structuredOutputWithTools"]
                .as_bool()
                == Some(true),
            json_schema_to_json_object: quirks["responseFormatDowngrade"].as_str()
                == Some("json-schema-to-json-object"),
            reject_required_tool_choice: quirks["rejectRequiredToolChoice"].as_bool() == Some(true),
            max_tokens_field,
            temperature_field: field("temperature")?,
            top_p_field: field("topP")?,
            stop_field: field("stopSequences")?,
            omit_stream_options: quirks["omitStreamOptions"].as_bool() == Some(true),
            content_as_string: quirks["messageContentFormat"].as_str() == Some("string"),
            stream_timeout_ms: quirks["timeouts"]["streamMs"].as_u64(),
            finish_in: (
                pairs(&chat_finish["map"])
                    .into_iter()
                    .filter_map(|(k, v)| v.map(|v| (k, v)))
                    .collect(),
                finish_default(chat_finish),
            ),
            finish_out: (pairs(&proxy_finish["map"]), finish_default(proxy_finish)),
            sampling_rejected: regexes(
                &families["modelFamilies"]["samplingParamsRejected"],
                "samplingParamsRejected",
            )?,
            sampling_exclusive: regexes(
                &families["modelFamilies"]["samplingExclusive"],
                "samplingExclusive",
            )?,
            overflow_patterns,
            overflow_margin: recovery["contextOverflowRefit"]["marginTokens"]
                .as_i64()
                .ok_or("contextOverflowRefit.marginTokens is missing")?,
        })
    }
}

/// True when some object key `name` anywhere lists `provider`.
fn contains_trait(value: &Value, name: &str, provider: &str) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(k, v)| {
            (k == name
                && v.as_array()
                    .is_some_and(|a| a.iter().any(|p| p.as_str() == Some(provider))))
                || contains_trait(v, name, provider)
        }),
        Value::Array(items) => items.iter().any(|v| contains_trait(v, name, provider)),
        _ => false,
    }
}
