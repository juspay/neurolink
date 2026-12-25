//! Turns a provider failure into the error TypeScript would throw.

use std::sync::OnceLock;

use indexmap::map::Entry;
use indexmap::IndexMap;
use serde_json::Value;

use crate::connection::Connection;
use crate::error::RulesError;
use crate::lookups::Lookup;
use crate::pattern::JsRegex;
use crate::redact::{
    redact_quoted_url_secrets, redact_url_for_error, redact_url_secrets, redact_urls_in_text,
};
use crate::registry::{catalog_env, EnvKind, ProviderKind, Rules};
use crate::retry::parse_retry_after_ms;
use crate::schema::{ErrorClass, ErrorRule, ErrorRules, MessageSource};

/// What is known about a failed provider call.
#[derive(Debug, Clone, Default)]
pub struct ProviderFailure {
    pub message: String,
    pub status: Option<u16>,
    pub response_body: Option<String>,
    /// `retry-after` and `x-ratelimit-*` headers.
    pub response_headers: IndexMap<String, String>,
    /// The deepest underlying error of a transport failure.
    pub cause_message: Option<String>,
    /// The name of that error.
    pub cause_name: Option<String>,
    pub error_name: Option<String>,
    pub error_code: Option<String>,
    /// The call ran out of time.
    pub timed_out: bool,
}

/// Whether TypeScript's reader throws on `error.message`: it reads `.msg` of
/// every item of an array and calls `.trim()` on it.
fn reading_throws(parsed: &Value) -> bool {
    let items = parsed.get("error").and_then(|e| e.get("message"));
    items.and_then(Value::as_array).is_some_and(|items| {
        items.iter().any(|item| {
            item.is_null()
                || item
                    .get("msg")
                    .is_some_and(|msg| !msg.is_null() && !msg.is_string())
        })
    })
}

fn body_message(parsed: &Value) -> Option<String> {
    let nonempty = |s: &str| !crate::connection::js_trim(s).is_empty();
    match parsed.get("error").and_then(|e| e.get("message")) {
        Some(Value::String(message)) if nonempty(message) => return Some(message.clone()),
        Some(Value::Array(items)) => {
            let joined: Vec<&str> = items
                .iter()
                .filter_map(|i| i.get("msg").and_then(Value::as_str))
                .map(crate::connection::js_trim)
                .filter(|m| !m.is_empty())
                .collect();
            if !joined.is_empty() {
                return Some(joined.join("; "));
            }
        }
        _ => {}
    }
    parsed
        .get("detail")
        .and_then(Value::as_str)
        .filter(|d| nonempty(d))
        .map(str::to_string)
}

impl ProviderFailure {
    /// The failure for an HTTP error reply on the chat completions wire.
    /// A body TypeScript throws a `TypeError` on is refused.
    pub fn from_http<'a>(
        status: u16,
        headers: impl IntoIterator<Item = (&'a str, &'a str)>,
        body: &str,
    ) -> Result<Self, RulesError> {
        // Node's `Response.text()` drops up to two byte order marks before
        // anything reads the body: one with the bytes, one in the decoder.
        let body = body.strip_prefix('\u{FEFF}').unwrap_or(body);
        let body = body.strip_prefix('\u{FEFF}').unwrap_or(body);
        let parsed = crate::json::parse(body);
        if parsed.as_ref().is_some_and(reading_throws) {
            return Err(RulesError::Unsupported(
                "an error.message array TypeScript throws a TypeError on".into(),
            ));
        }
        let message = parsed
            .as_ref()
            .and_then(body_message)
            .unwrap_or_else(|| format!("OpenAI-compatible request failed with status {status}"));
        // `fetch` trims each value and joins a repeated header with ", ".
        let mut response_headers: IndexMap<String, String> = IndexMap::new();
        for (name, value) in headers {
            let name = name.to_ascii_lowercase();
            if name != "retry-after" && !name.starts_with("x-ratelimit-") {
                continue;
            }
            let value = value.trim_matches(['\t', '\n', '\r', ' ']);
            match response_headers.entry(name) {
                Entry::Occupied(mut joined) => {
                    let joined = joined.get_mut();
                    joined.push_str(", ");
                    joined.push_str(value);
                }
                Entry::Vacant(slot) => {
                    slot.insert(value.to_string());
                }
            }
        }
        Ok(Self {
            message,
            status: Some(status),
            response_body: Some(body.to_string()),
            response_headers,
            error_name: Some("Error".into()),
            ..Self::default()
        })
    }

    /// TypeScript's `isAbortError` on the failure itself.
    fn is_abort(&self) -> bool {
        self.error_name.as_deref() == Some("AbortError") || says_aborted(&self.message)
    }

    /// TypeScript's `isAbortLike`: the failure, or what it wraps, is an abort.
    pub(crate) fn wraps_abort(&self) -> bool {
        self.is_abort()
            || self.cause_name.as_deref() == Some("AbortError")
            || self.cause_message.as_deref().is_some_and(says_aborted)
    }

    /// `error.type` of a JSON response body.
    pub(crate) fn body_error_type(&self) -> Option<String> {
        let parsed = crate::json::parse(self.response_body.as_deref()?)?;
        parsed
            .get("error")?
            .get("type")?
            .as_str()
            .map(str::to_string)
    }
}

/// The error TypeScript throws for a failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClassifiedError {
    /// The TypeScript class name, such as `RateLimitError`.
    pub class: &'static str,
    /// The message, with its `[provider] ` prefix.
    pub message: String,
    pub status: Option<u16>,
    /// An error when the reply's hint cannot be read as TypeScript reads it.
    pub retry_after_ms: Result<Option<u64>, RulesError>,
}

/// The text of one error, as the rules see it.
struct Context<'a> {
    failure: &'a ProviderFailure,
    message: String,
    status: Option<u16>,
    name: Option<&'a str>,
    code: Option<&'a str>,
}

type Vars = Vec<(&'static str, String)>;

const NOT_A_ROUTE: &str =
    r"(?![\s-]+(?:route|gateway|endpoint|url|path|proxy|server|service|api|host)s?(?![\w-]))";

const TRANSIENT_CODES: &[&str] = &[
    "ECONNRESET",
    "ETIMEDOUT",
    "ECONNREFUSED",
    "EPIPE",
    "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT",
];

/// The patterns of TypeScript's `DEFAULT_ERROR_RULES`.
struct Defaults {
    authentication: JsRegex,
    rate_limit: JsRegex,
    model_named: JsRegex,
    model_404: JsRegex,
    network: JsRegex,
    server: JsRegex,
}

fn defaults() -> Option<&'static Defaults> {
    static DEFAULTS: OnceLock<Option<Defaults>> = OnceLock::new();
    DEFAULTS
        .get_or_init(|| {
            let compile = |source: &str| JsRegex::new(source, true).ok();
            let word = format!(r"\bmodel\b{NOT_A_ROUTE}");
            let either = format!(r"\b(?:model|deployment)\b{NOT_A_ROUTE}");
            let named = format!(r"(?:unknown|no such|invalid|unsupported) model{NOT_A_ROUTE}");
            Some(Defaults {
                authentication: compile(
                    "API_KEY_INVALID|Invalid API key|Unauthorized|invalid_api_key",
                )?,
                rate_limit: compile("rate limit")?,
                model_named: compile("model_not_found|model not found")?,
                model_404: compile(&format!(
                    r"model[_ ]?not[_ ]?found|{named}|{either}.{{0,120}}\b(?:does not exist|not found|unavailable|not (?:available|supported))\b|\b(?:does not exist|not found)\b.{{0,120}}{either}|unable to access.{{0,60}}{word}"
                ))?,
                network: compile("ECONNRESET|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|connection")?,
                server: compile(
                    r"server error|bad gateway|service unavailable|gateway timeout|\berror\b\D{0,12}\b5\d\d\b|\b5\d\d\b\D{0,12}\berror\b|\bstatus(?:\s*code)?\b\D{0,12}\b5\d\d\b",
                )?,
            })
        })
        .as_ref()
}

/// The pattern that finds `status` written as an HTTP status in a message.
pub(crate) fn status_pattern(status: u16) -> Option<String> {
    (100..=599).contains(&status).then(|| {
        format!(
            r"^\s*{status}\b|\b(?:error|status(?:\s*code)?)\b\D{{0,12}}\b{status}\b|\bhttp(?:/\d(?:\.\d)?)?[\s:-]{{0,3}}{status}\b|\b{status}\b\D{{0,12}}\berror\b"
        )
    })
}

fn default_class(
    ctx: &Context<'_>,
    said: &str,
    provider: &str,
    model: &str,
) -> Result<(ErrorClass, String), RulesError> {
    let Some(d) = defaults() else {
        return Err(RulesError::Refused("default error patterns".into()));
    };
    let status = ctx.status;
    let text = &ctx.message;
    Ok(if status == Some(401) || d.authentication.is_match(text)? {
        (
            ErrorClass::Authentication,
            format!("Invalid {provider} API key. Please check your credentials."),
        )
    } else if status == Some(429) || d.rate_limit.is_match(text)? {
        (
            ErrorClass::RateLimit,
            format!("{provider} rate limit exceeded. Please try again later."),
        )
    } else if d.model_named.is_match(text)?
        || (status == Some(404) && d.model_404.is_match(text)?)
    {
        let message = if model.is_empty() {
            format!("{provider} model not found.")
        } else {
            format!("{provider} model '{model}' not found.")
        };
        (ErrorClass::InvalidModel, message)
    } else if status == Some(404) {
        (
            ErrorClass::Provider,
            format!("{provider} returned HTTP 404: {said}"),
        )
    } else if d.network.is_match(text)?
        || ctx.code.is_some_and(|code| TRANSIENT_CODES.contains(&code))
    {
        (ErrorClass::Network, format!("Connection error: {said}"))
    } else if status.is_some_and(|s| (500..=599).contains(&s)) || d.server.is_match(text)? {
        (
            ErrorClass::Provider,
            format!("{provider} server error: {said}"),
        )
    } else {
        (ErrorClass::Provider, format!("{provider} error: {said}"))
    })
}

/// Replaces `{name}` placeholders. Unknown names stay as written.
fn fill(template: &str, vars: &Vars, said: &str, provider: &str, model: &str) -> String {
    let mut out = String::new();
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let length = after.bytes().take_while(u8::is_ascii_alphabetic).count();
        if length == 0 || after.as_bytes().get(length) != Some(&b'}') {
            out.push('{');
            rest = after;
            continue;
        }
        let name = &after[..length];
        match vars.iter().find(|(key, _)| *key == name) {
            Some((_, value)) => out.push_str(&redact_url_secrets(value)),
            None => match name {
                "model" => out.push_str(model),
                "message" => out.push_str(said),
                "provider" => out.push_str(provider),
                _ => out.push_str(&rest[open..open + length + 2]),
            },
        }
        rest = &after[length + 1..];
    }
    out.push_str(rest);
    out
}

fn says_aborted(message: &str) -> bool {
    [
        "This operation was aborted",
        "The operation was aborted",
        "The user aborted a request",
        "Request was aborted",
    ]
    .iter()
    .any(|text| message.contains(text))
}

/// TypeScript's providers hand an abort back as it is, before any rule.
fn refuse_abort(failure: &ProviderFailure) -> Result<(), RulesError> {
    if failure.is_abort() {
        return Err(RulesError::Unsupported(
            "an aborted call, which TypeScript does not classify".into(),
        ));
    }
    Ok(())
}

impl Rules {
    fn rule_matches(&self, rule: &ErrorRule, ctx: &Context<'_>) -> Result<bool, RulesError> {
        if rule.always == Some(true) {
            return Ok(true);
        }
        let ignore = rule.case_sensitive != Some(true);
        if let Some(status) = ctx.status {
            if rule.status.as_ref().is_some_and(|s| s.contains(&status)) {
                return Ok(true);
            }
            if rule
                .status_range
                .is_some_and(|(low, high)| (low..=high).contains(&status))
            {
                return Ok(true);
            }
        }
        for &code in rule.message_status.iter().flat_map(|s| s.values()) {
            if let Some(source) = status_pattern(code) {
                if self.matches(&source, true, &ctx.message)? {
                    return Ok(true);
                }
            }
        }
        let one_of = |list: &Option<crate::schema::OneOrMany<String>>, value: Option<&str>| {
            value.is_some_and(|value| {
                list.iter()
                    .flat_map(|l| l.values())
                    .any(|item| item == value)
            })
        };
        if one_of(&rule.error_name, ctx.name) || one_of(&rule.error_code, ctx.code) {
            return Ok(true);
        }
        if one_of(
            &rule.body_error_type,
            ctx.failure.body_error_type().as_deref(),
        ) {
            return Ok(true);
        }
        let group = rule.all_patterns.as_deref().unwrap_or_default();
        if rule.pattern.is_none() && group.is_empty() {
            return Ok(false);
        }
        if rule.pattern_when_no_status == Some(true) && ctx.status.is_some() {
            return Ok(false);
        }
        if let Some(statuses) = &rule.pattern_statuses {
            if !ctx.status.is_some_and(|s| statuses.contains(&s)) {
                return Ok(false);
            }
        }
        let text = if rule.search_response_body == Some(true) {
            format!(
                "{} {}",
                ctx.message,
                ctx.failure.response_body.as_deref().unwrap_or("")
            )
        } else {
            ctx.message.clone()
        };
        if let Some(veto) = &rule.not_pattern {
            if self.matches(veto, ignore, &text)? {
                return Ok(false);
            }
        }
        if let Some(single) = &rule.pattern {
            if self.matches(single, ignore, &text)? {
                return Ok(true);
            }
        }
        for source in group {
            if !self.matches(source, ignore, &text)? {
                return Ok(false);
            }
        }
        Ok(!group.is_empty())
    }

    fn classify(
        &self,
        failure: &ProviderFailure,
        errors: &ErrorRules,
        provider: &str,
        model: &str,
        vars: &Vars,
    ) -> Result<(ErrorClass, String), RulesError> {
        refuse_abort(failure)?;
        if failure.timed_out {
            return Ok(match &errors.timeout {
                Some(rule) => (
                    rule.class,
                    rule.message
                        .replace("{message}", &redact_url_secrets(&failure.message)),
                ),
                None => (
                    ErrorClass::Network,
                    format!(
                        "Request timed out: {}",
                        redact_url_secrets(&failure.message)
                    ),
                ),
            });
        }
        let top_message = errors.message_from == Some(MessageSource::TopLevel);
        let message = match failure.cause_message.as_deref() {
            Some(cause) if !top_message && !cause.is_empty() && cause != failure.message => {
                format!("{}: {}", failure.message, redact_urls_in_text(cause))
            }
            _ => failure.message.clone(),
        };
        let ctx = Context {
            failure,
            message,
            status: failure.status,
            name: failure.error_name.as_deref(),
            code: failure.error_code.as_deref(),
        };
        let said = redact_url_secrets(&ctx.message);
        for rule in &errors.rules {
            if !self.rule_matches(rule, &ctx)? {
                continue;
            }
            if let Some(hook) = &rule.message_hook {
                return Err(RulesError::Hook(hook.clone()));
            }
            let ignore = rule.case_sensitive != Some(true);
            let mut template = rule.message.as_deref().unwrap_or("");
            for choice in rule.message_when.iter().flatten() {
                if self.matches(&choice.pattern, ignore, &said)? {
                    template = &choice.message;
                    break;
                }
            }
            return Ok((rule.class, fill(template, vars, &said, provider, model)));
        }
        if errors.use_defaults == Some(false) {
            return Ok((ErrorClass::Provider, format!("{provider} error: {said}")));
        }
        default_class(&ctx, &said, provider, model)
    }

    fn finish(
        failure: &ProviderFailure,
        provider: &str,
        class: ErrorClass,
        message: &str,
        now_ms: i64,
    ) -> ClassifiedError {
        let message = format!("[{provider}] {message}");
        ClassifiedError {
            class: class.name(),
            message: redact_quoted_url_secrets(&message, &failure.message),
            status: failure.status,
            retry_after_ms: parse_retry_after_ms(&failure.response_headers, now_ms),
        }
    }

    /// Classifies a failure of a chat completions provider. `now_ms` is the
    /// current Unix time, for dated retry hints.
    pub fn classify_error(
        &self,
        connection: &Connection,
        failure: &ProviderFailure,
        now_ms: i64,
    ) -> Result<ClassifiedError, RulesError> {
        let summary = self.require(&connection.provider)?;
        let provider = summary.name.as_str();
        let model = connection.model.as_str();
        let (class, message) = match summary.kind {
            ProviderKind::Catalog => {
                let entry = self
                    .catalog
                    .get(provider)
                    .ok_or_else(|| RulesError::Unknown(provider.to_string()))?;
                let timeout_override = entry
                    .quirks
                    .as_ref()
                    .is_some_and(|q| q.timeout_error_class.is_some());
                refuse_abort(failure)?;
                if failure.timed_out && timeout_override {
                    let text = format!(
                        "{} request timed out: {}",
                        entry.display_name, failure.message
                    );
                    (ErrorClass::Provider, text)
                } else {
                    let rules = entry
                        .error_rules
                        .iter()
                        .flatten()
                        .map(|rule| ErrorRule {
                            status: rule.status.map(crate::schema::OneOrMany::One),
                            pattern: rule.pattern.clone(),
                            pattern_statuses: rule.pattern_statuses.clone(),
                            class: rule.class,
                            message: Some(rule.message.clone()),
                            ..ErrorRule::empty(rule.class)
                        })
                        .collect();
                    let errors = ErrorRules {
                        status_from: None,
                        message_from: None,
                        timeout: None,
                        use_defaults: None,
                        rules,
                    };
                    let vars = vec![
                        ("apiKeyEnvVar", catalog_env(entry, EnvKind::ApiKey)),
                        ("setupUrl", entry.setup.url.clone()),
                    ];
                    self.classify(failure, &errors, provider, model, &vars)?
                }
            }
            ProviderKind::ChatProfile => {
                let profile = self.profile(provider)?;
                self.refuse_hooks(profile, Lookup::ClassifyError)?;
                let errors = self.error_rules(&profile.rules.errors)?;
                let vars = vec![
                    ("model", model.to_string()),
                    ("baseURL", redact_url_for_error(&connection.base_url)),
                    ("fallbackModel", connection.fallback_model_name.clone()),
                ];
                self.classify(failure, errors, provider, model, &vars)?
            }
            _ => {
                return Err(RulesError::Refused(format!(
                    "{provider} is not on the chat completions wire"
                )))
            }
        };
        Ok(Self::finish(failure, provider, class, &message, now_ms))
    }

    fn error_rules(&self, id: &str) -> Result<&ErrorRules, RulesError> {
        self.file(id)?
            .errors
            .as_ref()
            .ok_or_else(|| RulesError::Unknown(format!("{id}.errors")))
    }

    /// Classifies a failure with the `errors` block of a rules file, as a
    /// native provider does. `vars` fill its message placeholders.
    pub fn classify_with_rules_file(
        &self,
        id: &str,
        failure: &ProviderFailure,
        model: &str,
        vars: &[(&'static str, String)],
        now_ms: i64,
    ) -> Result<ClassifiedError, RulesError> {
        let errors = self.error_rules(id)?;
        let (class, message) = self.classify(failure, errors, id, model, &vars.to_vec())?;
        Ok(Self::finish(failure, id, class, &message, now_ms))
    }
}
