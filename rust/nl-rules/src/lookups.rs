//! Table lookups: finish reasons, tool choices and names, model families,
//! sampling, token limits, retry policies.

use serde_json::Value;

use crate::connection::Env;
use crate::error::RulesError;
use crate::pattern::JsRegex;
use crate::registry::{ProviderKind, Rules};
use crate::schema::{
    ChatProfile, FinishReasonMap, ModelRules, RetryPolicy, ToolChoiceMap, ToolNameRules,
};

/// What a chat profile's hook would change.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Lookup {
    Connection,
    Request,
    ClassifyError,
    ToolSupport,
}

/// The lookups a named hook takes part in. A hook this crate does not know
/// blocks all of them.
fn hook_blocks(hook: &str, lookup: Lookup) -> bool {
    match hook {
        "azure.endpoint" => matches!(lookup, Lookup::Connection | Lookup::Request),
        "nvidia-nim.extraBody" | "nvidia-nim.stripRejectedField" => lookup == Lookup::Request,
        "litellm.modelAccessDenied" => lookup == Lookup::ClassifyError,
        "openrouter.modelCapabilities" => lookup == Lookup::ToolSupport,
        // Embeddings, image generation and runtime token limits do not change
        // any of these answers.
        "cohere.embeddings"
        | "litellm.embeddings"
        | "litellm.modelInfoToLimits"
        | "ollama.embeddings"
        | "openai.embeddings"
        | "openai.imageGeneration" => false,
        _ => true,
    }
}

fn parse_timeout_ms(text: &str) -> Option<f64> {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let unit_at = text
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(text.len());
    let (number, unit) = text.split_at(unit_at);
    let valid = match number.split_once('.') {
        None => digits(number),
        Some((whole, fraction)) => digits(whole) && digits(fraction),
    };
    if !valid {
        return None;
    }
    let value: f64 = number.parse().ok()?;
    let ms = match unit {
        "" | "ms" => value,
        "s" => value * 1000.0,
        "m" => value * 60.0 * 1000.0,
        "h" => value * 60.0 * 60.0 * 1000.0,
        _ => return None,
    };
    (ms > 0.0 && ms <= 2_147_483_647.0).then_some(ms)
}

/// How a tool choice arrives.
#[derive(Debug, Clone, Copy)]
pub enum ToolChoiceForm<'a> {
    /// `"auto"`, `"none"`, `"required"` or another string.
    Mode(&'a str),
    /// `{ type: "tool", toolName }`.
    Tool(&'a str),
}

/// A provider's tool name rules, ready to apply.
#[derive(Debug)]
pub struct ToolNames {
    valid: JsRegex,
    allowed: JsRegex,
    first: JsRegex,
    max_length: usize,
}

impl ToolNames {
    fn new(rules: &ToolNameRules) -> Result<Self, RulesError> {
        // Only patterns that cannot give up: the lookups below answer yes or no.
        let compile = |source: String| match JsRegex::new(&source, false) {
            Ok(regex) if !regex.backtracks() => Ok(regex),
            Ok(_) => Err(RulesError::Refused(format!("tool name pattern /{source}/"))),
            Err(error) => Err(RulesError::Refused(error)),
        };
        let allowed = compile(format!("^[{}]$", rules.allowed_chars))?;
        // JavaScript tests each half of a surrogate pair. A class that takes
        // one would keep half a character.
        if linear(&allowed, "\u{E000}") {
            return Err(RulesError::Refused(format!(
                "tool name characters [{}]",
                rules.allowed_chars
            )));
        }
        Ok(Self {
            valid: compile(format!(
                "^[{}][{}]{{0,{}}}$",
                rules.first_chars,
                rules.allowed_chars,
                rules.max_length.saturating_sub(1)
            ))?,
            allowed,
            first: compile(format!("^[{}]", rules.first_chars))?,
            max_length: rules.max_length,
        })
    }

    pub fn is_valid(&self, name: &str) -> bool {
        linear(&self.valid, name)
    }

    /// The name the wire accepts.
    pub fn sanitize(&self, name: &str) -> String {
        if linear(&self.valid, name) {
            return name.to_string();
        }
        let mut out = String::new();
        for c in name.chars() {
            if linear(&self.allowed, c.encode_utf8(&mut [0; 4])) {
                out.push(c);
            } else {
                // JavaScript replaces each UTF-16 unit.
                out.extend(std::iter::repeat_n('_', c.len_utf16()));
            }
        }
        if !linear(&self.first, &out) {
            out.insert(0, '_');
        }
        out.chars().take(self.max_length).collect()
    }

    /// `base`, or `base` with the first free `_2`, `_3`, ... suffix. A cut
    /// that would leave half a surrogate pair is refused.
    pub fn unique(&self, base: &str, taken: impl Fn(&str) -> bool) -> Result<String, RulesError> {
        if !taken(base) {
            return Ok(base.to_string());
        }
        // Counted once: there is a suffix to try for every name taken.
        let length = base.encode_utf16().count();
        let mut suffix = 2u64;
        loop {
            let tail = format!("_{suffix}");
            // `base.slice(0, maxLength - tail.length)`: UTF-16 units, and a
            // negative end counts from the end of the text.
            let end = match self.max_length.checked_sub(tail.len()) {
                Some(end) => end,
                None => length.saturating_sub(tail.len() - self.max_length),
            };
            let head = utf16_prefix(base, end).ok_or_else(|| {
                RulesError::Unsupported("a tool name cut inside a surrogate pair".into())
            })?;
            let candidate = format!("{head}{tail}");
            if !taken(&candidate) {
                return Ok(candidate);
            }
            suffix += 1;
        }
    }
}

/// The first `end` UTF-16 units of `text`, or `None` where that splits a
/// character.
fn utf16_prefix(text: &str, end: usize) -> Option<&str> {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        if units >= end {
            return (units == end).then(|| &text[..at]);
        }
        units += c.len_utf16();
    }
    (units <= end).then_some(text)
}

/// The tool name patterns are character classes, which need no backtracking.
fn linear(regex: &JsRegex, text: &str) -> bool {
    matches!(regex.is_match(text), Ok(true))
}

fn fill_tool_name(value: &Value, name: &str) -> Value {
    match value {
        Value::String(text) if text == "{toolName}" => name.into(),
        Value::Array(items) => items.iter().map(|v| fill_tool_name(v, name)).collect(),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, v)| (key.clone(), fill_tool_name(v, name)))
                .collect(),
        ),
        other => other.clone(),
    }
}

impl Rules {
    pub(crate) fn refuse_hooks(
        &self,
        profile: &ChatProfile,
        lookup: Lookup,
    ) -> Result<(), RulesError> {
        match profile
            .hooks
            .iter()
            .flatten()
            .find(|hook| hook_blocks(hook, lookup))
        {
            Some(hook) => Err(RulesError::Hook(hook.clone())),
            None => Ok(()),
        }
    }

    /// The hooks a provider's chat profile names.
    pub fn hooks(&self, provider: &str) -> Result<Vec<String>, RulesError> {
        let summary = self.require(provider)?;
        Ok(self
            .profiles
            .get(&summary.name)
            .and_then(|p| p.hooks.clone())
            .unwrap_or_default())
    }

    /// Whether a provider takes tools for a model. `Ok(None)` means TypeScript
    /// asks its model registry.
    pub fn supports_tools(&self, provider: &str, model: &str) -> Result<Option<bool>, RulesError> {
        let summary = self.require(provider)?;
        match summary.kind {
            ProviderKind::Catalog => {
                let Some(entry) = self.catalog.get(&summary.name) else {
                    return Err(RulesError::Unknown(summary.name.clone()));
                };
                if let Some(tools) = entry.models.catalog.get(model).and_then(|m| m.tools) {
                    return Ok(Some(tools));
                }
                Ok(match entry.capabilities.as_ref().map(|c| &c.tools) {
                    Some(crate::schema::ToolCapability::Flag(flag)) => Some(*flag),
                    _ => None,
                })
            }
            ProviderKind::ChatProfile => {
                let profile = self.profile(&summary.name)?;
                self.refuse_hooks(profile, Lookup::ToolSupport)?;
                match profile.request.as_ref().and_then(|r| r.tools) {
                    Some(_) => Err(RulesError::TypeScriptData(format!(
                        "tool support of {} models",
                        summary.name
                    ))),
                    None => Ok(None),
                }
            }
            _ => Err(RulesError::TypeScriptData(format!(
                "tool support of {}",
                summary.name
            ))),
        }
    }

    /// Request timeouts in milliseconds, where the files set them.
    pub fn timeouts(&self, provider: &str, stream: bool) -> Result<Option<u64>, RulesError> {
        let summary = self.require(provider)?;
        let timeouts = match self.catalog.get(&summary.name) {
            Some(entry) => entry.timeouts.as_ref(),
            None => self
                .descriptors()
                .iter()
                .find(|row| row.name == summary.name)
                .and_then(|row| row.timeouts.as_ref()),
        };
        Ok(timeouts.and_then(|t| if stream { t.stream_ms } else { t.generate_ms }))
    }

    /// The timeout in milliseconds the environment sets for a profile that has
    /// a variable for it, read as TypeScript's `parseTimeout` reads it: a
    /// number with an optional unit (`ms`, `s`, `m` or `h`), above zero and at
    /// most `2147483647`. Anything else is `None`.
    pub fn profile_timeout_ms(&self, provider: &str, env: &Env) -> Option<f64> {
        let summary = self.resolve(provider)?;
        let name = self
            .profiles
            .get(&summary.name)?
            .request
            .as_ref()?
            .timeout_env
            .as_ref()?;
        parse_timeout_ms(crate::connection::js_trim(env.get(name)?))
    }

    /// A finish reason table of a rules file.
    pub fn finish_reason_map(&self, id: &str, table: &str) -> Result<&FinishReasonMap, RulesError> {
        self.file(id)?
            .finish_reasons
            .as_ref()
            .and_then(|tables| tables.get(table))
            .ok_or_else(|| RulesError::Unknown(format!("{id}.finishReasons.{table}")))
    }

    /// Translates one finish reason through a table.
    pub fn finish_reason(
        &self,
        id: &str,
        table: &str,
        raw: Option<&str>,
        had_tool_calls_at_cap: bool,
    ) -> Result<Option<String>, RulesError> {
        let table = self.finish_reason_map(id, table)?;
        let key = raw.map(|raw| {
            if table.lowercase == Some(true) {
                raw.to_lowercase()
            } else {
                raw.to_string()
            }
        });
        if let Some(mapped) = key.as_ref().and_then(|key| table.map.get(key)) {
            return Ok(mapped.clone());
        }
        if key.is_none() {
            if let Some(when_absent) = &table.when_absent {
                return Ok(when_absent.clone());
            }
        }
        if had_tool_calls_at_cap {
            if let Some(reason) = &table.default_at_tool_cap {
                return Ok(Some(reason.clone()));
            }
        }
        if table.passthrough_unknown == Some(true) {
            if let Some(raw) = raw {
                return Ok(Some(raw.to_string()));
            }
        }
        Ok(table.default.clone())
    }

    fn tool_choice_map(&self, id: &str, table: &str) -> Result<&ToolChoiceMap, RulesError> {
        self.file(id)?
            .tool_choices
            .as_ref()
            .and_then(|tables| tables.get(table))
            .ok_or_else(|| RulesError::Unknown(format!("{id}.toolChoices.{table}")))
    }

    /// The wire spelling of a tool choice. `None` means nothing is sent.
    pub fn tool_choice(
        &self,
        id: &str,
        table: &str,
        choice: ToolChoiceForm<'_>,
    ) -> Result<Option<Value>, RulesError> {
        let table = self.tool_choice_map(id, table)?;
        let mode = |name: &str| match name {
            "auto" => Some(table.modes.auto.clone()),
            "none" => Some(table.modes.none.clone()),
            "required" => Some(table.modes.required.clone()),
            _ => None,
        };
        // A mode the table lists as `null` is listed, and sends nothing. One
        // it does not list is not one of its modes.
        let fallback = || (!table.fallback.is_null()).then(|| table.fallback.clone());
        Ok(match choice {
            ToolChoiceForm::Mode(name) => {
                match mode(name).flatten().filter(|_| table.accept_strings) {
                    Some(value) => value,
                    None if table.passthrough_strings == Some(true) => Some(name.into()),
                    None => fallback(),
                }
            }
            ToolChoiceForm::Tool(name) => {
                if !table.tool_requires_name || !name.is_empty() {
                    Some(fill_tool_name(&table.tool, name))
                } else if let Some(value) =
                    mode("tool").flatten().filter(|_| table.accept_mode_objects)
                {
                    value
                } else {
                    fallback()
                }
            }
        })
    }

    /// A provider file's tool name rules.
    pub fn tool_names(&self, id: &str) -> Result<ToolNames, RulesError> {
        let rules = self
            .file(id)?
            .tool_names
            .as_ref()
            .ok_or_else(|| RulesError::Unknown(format!("{id}.toolNames")))?;
        ToolNames::new(rules)
    }

    /// Whether a model id belongs to a named family.
    pub fn in_family(&self, family: &str, model: &str) -> Result<bool, RulesError> {
        crate::reserved::refuse(model)?;
        let file = self.file("model-families")?;
        let patterns = file
            .model_families
            .as_ref()
            .and_then(|families| families.get(family))
            .ok_or_else(|| RulesError::Unknown(format!("model family {family}")))?;
        let exact = file
            .case_sensitive_families
            .iter()
            .flatten()
            .any(|name| name == family);
        self.matches_any(patterns, !exact, model)
    }

    /// The `temperature` and `top_p` TypeScript's sampling rule leaves a
    /// caller that asks by `provider`'s name.
    /// Some of TypeScript's `openai` model registry rows drop both on their
    /// own flag, which no JSON file holds, so a lookup by that name of a
    /// listed model that would keep one is refused.
    pub fn sampling_params(
        &self,
        provider: &str,
        model: &str,
        temperature: Option<f64>,
        top_p: Option<f64>,
    ) -> Result<(Option<f64>, Option<f64>), RulesError> {
        let kept = self.wire_sampling_params(provider, model, temperature, top_p)?;
        if kept != (None, None)
            && provider.to_lowercase() == "openai"
            && self.lists_registry_model("openai", model)
        {
            return Err(RulesError::TypeScriptData(
                "samplingParams of an openai model registry row".into(),
            ));
        }
        Ok(kept)
    }

    /// The `temperature` and `top_p` to send on a chat completions request.
    /// The chat completions client asks by one name for every provider, so a
    /// model registry row's own `samplingParams` flag does not apply here.
    pub(crate) fn wire_sampling_params(
        &self,
        provider: &str,
        model: &str,
        temperature: Option<f64>,
        top_p: Option<f64>,
    ) -> Result<(Option<f64>, Option<f64>), RulesError> {
        crate::reserved::refuse(model)?;
        if model.is_empty() || (temperature.is_none() && top_p.is_none()) {
            return Ok((temperature, top_p));
        }
        self.require(provider)?;
        let lower = model.to_lowercase();
        // An alias counts as the model it stands for, whoever lists it.
        if self.in_family("samplingParamsRejected", self.aliased_model(&lower))?
            || self.in_family("samplingParamsRejected", &lower)?
        {
            return Ok((None, None));
        }
        if temperature.is_some()
            && top_p.is_some()
            && self.in_family("samplingExclusive", &lower)?
        {
            return Ok((temperature, None));
        }
        Ok((temperature, top_p))
    }

    fn first_rule(&self, rules: &ModelRules, model: &str) -> Result<u64, RulesError> {
        for rule in &rules.rules {
            if self.matches(&rule.r#match, true, model)? {
                return Ok(rule.value);
            }
        }
        Ok(rules.default)
    }

    /// The most output tokens a Claude model takes on Anthropic's wire.
    pub fn claude_output_ceiling(&self, model: &str) -> Result<u64, RulesError> {
        crate::reserved::refuse(model)?;
        let rules = self
            .file("anthropic")?
            .output_token_ceilings
            .as_ref()
            .ok_or_else(|| RulesError::Unknown("anthropic.outputTokenCeilings".into()))?;
        self.first_rule(rules, &model.to_lowercase())
    }

    /// Whether a model has the 32K-class hard output limit.
    pub fn has_restricted_output_limit(&self, model: &str) -> Result<bool, RulesError> {
        crate::reserved::refuse(model)?;
        if model.is_empty() {
            return Ok(false);
        }
        if self.in_family("restrictedOutput", model)? {
            return Ok(true);
        }
        let images = self
            .file("model-families")?
            .model_lists
            .as_ref()
            .and_then(|lists| lists.get("imageGeneration"))
            .ok_or_else(|| RulesError::Unknown("modelLists.imageGeneration".into()))?;
        let lower = model.to_ascii_lowercase();
        Ok(images
            .iter()
            .any(|prefix| lower.starts_with(&prefix.to_ascii_lowercase())))
    }

    /// The `maxOutputTokens` a catalog provider lists for a model, by the
    /// provider's id or alias.
    pub fn catalog_output_ceiling(&self, provider: &str, model: &str) -> Option<u64> {
        let wanted = provider.to_lowercase();
        let entry = self
            .catalog
            .values()
            .filter(|e| e.decide.is_none())
            .find(|e| {
                e.id.to_lowercase() == wanted
                    || e.aliases.iter().any(|a| a.to_lowercase() == wanted)
            })?;
        let ceilings = || {
            entry
                .models
                .catalog
                .iter()
                .filter_map(|(id, spec)| Some((id, spec.max_output_tokens.filter(|&n| n > 0)?)))
        };
        let lower = model.to_lowercase();
        let exact = |wanted: &str| ceilings().find(|(id, _)| *id == wanted).map(|(_, n)| n);
        let folded = |wanted: &str| {
            ceilings()
                .filter(|(id, _)| id.to_lowercase() == wanted)
                .map(|(_, n)| n)
                .min()
        };
        exact(model)
            .or_else(|| folded(model))
            .or_else(|| exact(&lower))
            .or_else(|| folded(&lower))
    }

    /// The output token budget TypeScript would use, from the JSON facts. A
    /// limit a server reports at run time is not included.
    pub fn safe_max_tokens(
        &self,
        provider: &str,
        model: Option<&str>,
        requested: Option<u64>,
    ) -> Result<Option<u64>, RulesError> {
        crate::reserved::refuse(provider)?;
        crate::reserved::refuse(model.unwrap_or_default())?;
        let model = model.filter(|m| !m.is_empty());
        if let Some(model) = model {
            if self.has_restricted_output_limit(model)? {
                let limit = self
                    .file("gemini")?
                    .reasoning
                    .as_ref()
                    .ok_or_else(|| RulesError::Unknown("gemini.reasoning".into()))?
                    .restricted_output_token_limit;
                return Ok(Some(requested.map_or(limit, |n| n.min(limit))));
            }
        }
        let canonical = self
            .resolve(provider)
            .filter(|p| self.trait_list("canonicalLimitLookup").contains(&p.name))
            .map_or(provider, |p| p.name.as_str());
        if let Some(limit) = self.provider_max_tokens(canonical, model)? {
            return Ok(Some(requested.map_or(limit, |n| n.min(limit))));
        }
        let ceiling = model.and_then(|m| self.catalog_output_ceiling(provider, m));
        match ceiling {
            Some(ceiling) => Ok(requested.map(|n| n.min(ceiling))),
            // Sent back as given, so it has to be a number JavaScript holds.
            None if requested.is_some_and(|n| !crate::numbers::exact(n.into())) => Err(
                RulesError::Unsupported("a token limit JavaScript cannot hold".into()),
            ),
            None => Ok(requested),
        }
    }

    /// The ceiling `limits.json` (`providerMaxTokens`) holds for a provider,
    /// which is also the limit sent when none is asked for. `None` for a
    /// provider without a row. A provider whose unlisted ids TypeScript
    /// reduces to a listed one in code (Bedrock) refuses those ids.
    fn provider_max_tokens(
        &self,
        provider: &str,
        model: Option<&str>,
    ) -> Result<Option<u64>, RulesError> {
        let table = self
            .file("limits")?
            .provider_max_tokens
            .as_ref()
            .ok_or_else(|| RulesError::Unknown("limits.providerMaxTokens".into()))?;
        // TypeScript keeps the fallback in the same object as the rows.
        if provider == "default" {
            return Ok(Some(table.default));
        }
        let Some(row) = table.providers.get(provider) else {
            return Ok(None);
        };
        let Some(model) = model.filter(|m| *m != "default") else {
            return Ok(Some(row.default));
        };
        if let Some(limit) = row.models.get(model) {
            return Ok(Some(*limit));
        }
        if self
            .trait_list("canonicalLimitLookup")
            .iter()
            .any(|n| n == provider)
        {
            return Err(RulesError::TypeScriptData(format!(
                "bedrockModelIdForLookup of an unlisted {provider} model"
            )));
        }
        Ok(Some(row.default))
    }

    /// The provider and model tables of `limits.json` (`outputTokenLimits`).
    /// Bedrock inference profile ids are reduced in TypeScript code, so an
    /// unlisted id of such a table is refused.
    pub fn provider_token_limit(
        &self,
        provider: &str,
        model: Option<&str>,
    ) -> Result<u64, RulesError> {
        crate::reserved::refuse(provider)?;
        crate::reserved::refuse(model.unwrap_or_default())?;
        let limits = self
            .file("limits")?
            .output_token_limits
            .as_ref()
            .ok_or_else(|| RulesError::Unknown("limits.outputTokenLimits".into()))?;
        let normalized: String = provider
            .to_lowercase()
            .chars()
            .filter(|c| !matches!(c, '-' | '_'))
            .collect();
        let Some((name, table)) = limits
            .provider_tables
            .get(&normalized)
            .and_then(|name| Some((name, limits.tables.get(name)?)))
        else {
            return Ok(limits.default);
        };
        let model = model.filter(|m| !m.is_empty());
        if let Some(&limit) = model.and_then(|m| table.get(m)).filter(|&&n| n > 0) {
            return Ok(limit);
        }
        if let Some(model) = model {
            let profiled = limits
                .inference_profile_tables
                .iter()
                .flatten()
                .any(|n| n == name);
            if profiled
                && (model.contains('.')
                    || model.starts_with("arn:")
                    || self.is_bedrock_alias(model)?)
            {
                return Err(RulesError::TypeScriptData(
                    "Bedrock inference profile ids".into(),
                ));
            }
        }
        Ok(table
            .get("default")
            .copied()
            .filter(|&n| n > 0)
            .unwrap_or(limits.default))
    }

    /// Whether `models.json` lists `model` as an alias of a Bedrock model.
    fn is_bedrock_alias(&self, model: &str) -> Result<bool, RulesError> {
        let lower = model.to_lowercase();
        let file = self.file("models")?;
        Ok([&file.model_aliases, &file.manifest_aliases]
            .into_iter()
            .filter_map(|block| block.as_ref()?.get("bedrock"))
            .any(|models| models.values().any(|aliases| aliases.contains(&lower))))
    }

    /// The static context window tables: `limits.json`, with each catalog
    /// provider's own windows over it. TypeScript consults its model manifests
    /// and discovered limits before these.
    pub fn context_window_table(&self, key: &str) -> Option<crate::schema::Map<u64>> {
        if let Some(entry) = self.catalog.get(key).filter(|e| e.decide.is_none()) {
            let mut table = crate::schema::Map::new();
            table.insert("_default".to_string(), entry.models.default_context_window?);
            for (id, spec) in &entry.models.catalog {
                if let Some(window) = spec.context_window {
                    table.insert(id.clone(), window);
                }
            }
            return Some(table);
        }
        self.files
            .get("limits")?
            .context_windows
            .as_ref()?
            .get(key)
            .cloned()
    }

    /// The retry policy of a provider.
    pub fn retry_policy(&self, provider: &str) -> Result<&RetryPolicy, RulesError> {
        let policies = self
            .file("retry")?
            .retry_policies
            .as_ref()
            .ok_or_else(|| RulesError::Unknown("retry.retryPolicies".into()))?;
        let normalized: String = provider
            .to_lowercase()
            .chars()
            .filter(|c| !matches!(c, '-' | '_'))
            .collect();
        Ok(policies
            .provider_tables
            .get(&normalized)
            .and_then(|table| policies.tables.get(table))
            .unwrap_or(&policies.default))
    }
}
