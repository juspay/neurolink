//! The JSON files, as types. Every struct refuses a field it does not know.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A list in file order.
pub type Map<T> = IndexMap<String, T>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum OneOrMany<T> {
    One(T),
    Many(Vec<T>),
}

impl<T: PartialEq> OneOrMany<T> {
    pub fn contains(&self, value: &T) -> bool {
        match self {
            Self::One(one) => one == value,
            Self::Many(many) => many.contains(value),
        }
    }

    pub fn values(&self) -> &[T] {
        match self {
            Self::One(one) => std::slice::from_ref(one),
            Self::Many(many) => many,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorClass {
    Authentication,
    RateLimit,
    InvalidModel,
    Network,
    Provider,
}

impl ErrorClass {
    /// The TypeScript class name.
    pub fn name(self) -> &'static str {
        match self {
            Self::Authentication => "AuthenticationError",
            Self::RateLimit => "RateLimitError",
            Self::InvalidModel => "InvalidModelError",
            Self::Network => "NetworkError",
            Self::Provider => "ProviderError",
        }
    }
}

// ------------------------------------------------------------- rules files

macro_rules! json_struct {
    ($(#[$meta:meta])* $name:ident { $($(#[$field_meta:meta])* $field:ident: $ty:ty),* $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        pub struct $name {
            $($(#[$field_meta])* pub $field: $ty,)*
        }
    };
}

json_struct!(ErrorRule {
    status: Option<OneOrMany<u16>>,
    status_range: Option<(u16, u16)>,
    message_status: Option<OneOrMany<u16>>,
    error_name: Option<OneOrMany<String>>,
    error_code: Option<OneOrMany<String>>,
    body_error_type: Option<OneOrMany<String>>,
    #[serde(default, deserialize_with = "only_true")]
    always: Option<bool>,
    pattern: Option<String>,
    all_patterns: Option<Vec<String>>,
    not_pattern: Option<String>,
    case_sensitive: Option<bool>,
    search_response_body: Option<bool>,
    pattern_statuses: Option<Vec<u16>>,
    pattern_when_no_status: Option<bool>,
    class: ErrorClass,
    message: Option<String>,
    message_when: Option<Vec<MessageWhen>>,
    message_hook: Option<String>,
});

impl ErrorRule {
    /// A rule with only its class.
    pub(crate) fn empty(class: ErrorClass) -> Self {
        Self {
            status: None,
            status_range: None,
            message_status: None,
            error_name: None,
            error_code: None,
            body_error_type: None,
            always: None,
            pattern: None,
            all_patterns: None,
            not_pattern: None,
            case_sensitive: None,
            search_response_body: None,
            pattern_statuses: None,
            pattern_when_no_status: None,
            class,
            message: None,
            message_when: None,
            message_hook: None,
        }
    }
}

json_struct!(MessageWhen {
    pattern: String,
    message: String,
});

json_struct!(TimeoutRule {
    class: ErrorClass,
    message: String,
});

/// A field that may hold only one value.
macro_rules! only {
    ($name:ident, $value:literal) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
        pub enum $name {
            #[serde(rename = $value)]
            Only,
        }
    };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StatusSource {
    CauseChain,
    TopLevel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MessageSource {
    Composed,
    TopLevel,
}

json_struct!(ErrorRules {
    status_from: Option<StatusSource>,
    message_from: Option<MessageSource>,
    timeout: Option<TimeoutRule>,
    use_defaults: Option<bool>,
    rules: Vec<ErrorRule>,
});

json_struct!(FinishReasonMap {
    map: Map<Option<String>>,
    default: Option<String>,
    /// Outer `None`: the field is absent. Inner `None`: it is `null`.
    #[serde(default, deserialize_with = "present")]
    when_absent: Option<Option<String>>,
    default_at_tool_cap: Option<String>,
    passthrough_unknown: Option<bool>,
    lowercase: Option<bool>,
});

fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}

/// The strings of a field, each of which a closed set has to hold.
trait Strings {
    fn strings(&self) -> Vec<&str>;
}

impl Strings for String {
    fn strings(&self) -> Vec<&str> {
        vec![self]
    }
}

impl Strings for Vec<String> {
    fn strings(&self) -> Vec<&str> {
        self.iter().map(String::as_str).collect()
    }
}

impl Strings for Map<String> {
    fn strings(&self) -> Vec<&str> {
        self.values().map(String::as_str).collect()
    }
}

impl<T: Strings> Strings for Option<T> {
    fn strings(&self) -> Vec<&str> {
        self.iter().flat_map(Strings::strings).collect()
    }
}

fn within<E: serde::de::Error>(allowed: &[&str], found: &[&str]) -> Result<(), E> {
    match found.iter().find(|value| !allowed.contains(value)) {
        Some(value) => Err(E::custom(format!(
            "\"{value}\" is not one of {}",
            allowed.join(", ")
        ))),
        None => Ok(()),
    }
}

/// A deserializer for a field the TypeScript schema limits to some strings.
macro_rules! closed {
    ($name:ident, $($value:literal),+ $(,)?) => {
        fn $name<'de, D, T>(d: D) -> Result<T, D::Error>
        where
            D: serde::Deserializer<'de>,
            T: Deserialize<'de> + Strings,
        {
            let value = T::deserialize(d)?;
            within(&[$($value),+], &value.strings())?;
            Ok(value)
        }
    };
}

closed!(
    inference_kinds,
    "generate",
    "stream",
    "decide",
    "transcribe"
);
closed!(
    tool_supports,
    "native",
    "prompt-only",
    "none",
    "model-dependent"
);
closed!(health_checks, "env-only", "models-probe", "live-generate");
closed!(service, "service");
closed!(openai_chat, "openai-chat");
closed!(
    native_wire,
    "bedrock-converse",
    "anthropic-messages",
    "gemini",
    "hf-tgi"
);
closed!(native_generate, "json", "stream");
closed!(native_stream, "stream", "stream-or-synthetic");
closed!(
    native_system,
    "system-blocks",
    "system",
    "systemInstruction",
    "inputs"
);
closed!(recovery_action, "schemaInSystemPrompt", "schemalessJson");
closed!(
    omitted_field,
    "maxTokens",
    "temperature",
    "topP",
    "presencePenalty",
    "frequencyPenalty",
    "seed",
    "stopSequences",
);
closed!(
    credential_check,
    "aws",
    "vertex",
    "openai",
    "anthropic",
    "azure",
    "google-ai",
    "huggingface",
    "mistral",
    "none",
);
closed!(
    billing,
    "free-tier",
    "free-with-card",
    "no-free-tier",
    "promotional-credit"
);
closed!(decide_dialect, "system-one", "openai-decisions");
closed!(url_normalize, "strip-trailing-slash", "strip-v1-suffix");
closed!(url_shape, "origin");
closed!(model_placement, "body", "body-unless-alias");
closed!(auth_header_kind, "bearer", "x-api-key");
closed!(state_encodings, "text");
closed!(
    question_type,
    "boolean",
    "choice",
    "score",
    "value",
    "choice-unknown"
);
closed!(
    error_kind,
    "authentication",
    "invalid_request",
    "max_tokens_exceeded",
    "rate_limit",
    "overloaded",
    "server",
    "timeout",
    "network",
);
closed!(body_formatter, "fastapi-validation");
closed!(base_url_field, "baseURL");
closed!(transport_rules, "transport");
closed!(routing_rules, "routing");
closed!(family_rules, "model-families");
closed!(wire_rules, "openai-chat");
closed!(structured_rules, "structured-output");
closed!(limit_rules, "limits");
closed!(recovery_rules, "recovery");
closed!(discovery_rules, "discovery");
closed!(models_caches, "litellm.models", "openrouter.models");
closed!(model_info_caches, "litellm.modelInfo");
closed!(
    configuration_models,
    "resolved-or-default",
    "resolved-or-fallback"
);
closed!(
    validations,
    "api-key",
    "models",
    "models-without-placeholder"
);

/// The keys of `traitLists`.
const TRAIT_LISTS: &[&str] = &[
    "costEfficient",
    "openWeights",
    "noTextOutput",
    "geminiSchemaExclusion",
    "geminiSchemaUnlessClaude",
    "nativeMessagesSchemaExclusion",
    "healthKeyBypass",
    "canonicalLimitLookup",
    "stripAnthropicPricingPrefix",
    "geminiPricingFallback",
    "openaiImageDataUri",
    "googleImageBase64",
    "anthropicImageBase64",
    "vertexImageBase64",
    "familyImageLimits",
    "proxyVisionBypass",
    "handVisionModels",
    "conversePdf",
    "studioVideo",
    "vertexVideo",
    "defaultVeoModel",
    "perplexityAttribution",
    "trustedRouterAttribution",
    "proxyMessages",
    "nativeResponseSchema",
    "noToolHistory",
    "replaysThoughtSignature",
    "proxyVertex",
    "proxyCodex",
    "proxyOmitThinking",
    "proxyGeminiThinkingOnly",
    "proxyDropOpenLargeImages",
    "handSetup",
    "setupHandlers",
    "configHandlers",
    "setupAnthropicHint",
    "setupHuggingFaceHint",
    "subscriptionLogin",
    "anthropicLogin",
    "grokMessages",
    "grokVertex",
    "grokOpenAI",
];

fn trait_names<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Map<Vec<String>>>, D::Error> {
    let lists = Option::<Map<Vec<String>>>::deserialize(d)?;
    let names: Vec<&str> = lists
        .iter()
        .flat_map(|l| l.keys().map(String::as_str))
        .collect();
    within(TRAIT_LISTS, &names)?;
    Ok(lists)
}

/// A flag the TypeScript schema allows only one way round.
fn literal_flag<'de, D: serde::Deserializer<'de>>(
    d: D,
    only: bool,
) -> Result<Option<bool>, D::Error> {
    let flag = Option::<bool>::deserialize(d)?;
    match flag {
        Some(value) if value != only => Err(serde::de::Error::custom(format!("only {only}"))),
        _ => Ok(flag),
    }
}

fn only_true<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    literal_flag(d, true)
}

fn only_false<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    literal_flag(d, false)
}

json_struct!(WireUsage {
    input: String,
    output: String,
    total: Option<String>,
    cache_read: Option<String>,
    reasoning: Option<String>,
    reasoning_in_output: bool,
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Pick {
    Truthy,
    Defined,
}

json_struct!(UsageDialect {
    input: Vec<String>,
    output: Vec<String>,
    total: Vec<String>,
    pick: Pick,
});

json_struct!(UsageField {
    paths: Vec<String>,
    positive_only: Option<bool>,
});

json_struct!(UsageFields {
    input: UsageField,
    output: UsageField,
    total: UsageField,
    reasoning: UsageField,
    cache_creation: UsageField,
    cache_read: UsageField,
    cache_read_included_in_input: UsageField,
});

json_struct!(UsageRebase {
    when_any_present: Vec<String>,
    unless_any_present: Vec<String>,
    uncached_input: String,
    cache_write: String,
});

json_struct!(ToolChoiceModes {
    /// Outer `None`: the mode is not listed. Inner `None`: it is `null`.
    #[serde(default, deserialize_with = "present")]
    auto: Option<Option<Value>>,
    #[serde(default, deserialize_with = "present")]
    none: Option<Option<Value>>,
    #[serde(default, deserialize_with = "present")]
    required: Option<Option<Value>>,
});

json_struct!(ToolChoiceMap {
    modes: ToolChoiceModes,
    accept_strings: bool,
    accept_mode_objects: bool,
    tool: Value,
    tool_requires_name: bool,
    passthrough_strings: Option<bool>,
    fallback: Value,
});

json_struct!(ToolNameRules {
    first_chars: String,
    allowed_chars: String,
    max_length: usize,
});

json_struct!(TokenLimit {
    input: u64,
    output: u64,
});

json_struct!(OutputTokenLimits {
    tables: Map<Map<u64>>,
    default: u64,
    provider_tables: Map<String>,
    inference_profile_tables: Option<Vec<String>>,
});

json_struct!(RetryPolicy {
    max_attempts: u32,
    base_delay: u64,
    max_delay: u64,
    multiplier: f64,
});

json_struct!(RetryPolicies {
    tables: Map<RetryPolicy>,
    default: RetryPolicy,
    provider_tables: Map<String>,
});

json_struct!(ModelRule {
    r#match: String,
    value: u64,
});

json_struct!(ModelRules {
    rules: Vec<ModelRule>,
    default: u64,
});

json_struct!(LabelRule {
    r#match: String,
    label: String,
});

json_struct!(LabelRules {
    rules: Vec<LabelRule>,
    default: String,
});

json_struct!(BudgetRange { min: u64, max: u64 });

json_struct!(BudgetRangeRule {
    r#match: String,
    min: u64,
    max: u64,
});

json_struct!(BudgetRanges {
    rules: Vec<BudgetRangeRule>,
    fallback: BudgetRange,
});

json_struct!(Reasoning {
    default_level: String,
    default_budget_tokens: u64,
    level_fractions: Map<f64>,
    max_budget_tokens: ModelRules,
    budget_ranges: BudgetRanges,
    restricted_output_token_limit: u64,
    unrequested_thinking_headroom_tokens: Option<u64>,
    unrequested_thinking_headroom_below_max_tokens: Option<u64>,
});

json_struct!(ThinkingLimits {
    min_budget_tokens: u64,
    answer_reserve_tokens: u64,
});

json_struct!(RequestDefaults {
    temperature: Option<f64>,
    top_p: Option<f64>,
    system_prompt: Option<String>,
    large_output_threshold_tokens: Option<u64>,
    large_output_timeout_floor_ms: Option<u64>,
    client_timeout_ms: Option<u64>,
    finalization_min_tokens: Option<u64>,
    finalization_headroom_tokens: Option<u64>,
});

json_struct!(RequestFields {
    max_tokens: String,
    temperature: String,
    top_p: String,
    stop_sequences: String,
    presence_penalty: Option<String>,
    frequency_penalty: Option<String>,
    seed: Option<String>,
    max_completion_tokens: Option<String>,
    reasoning_effort: Option<String>,
    tool_schema: Option<String>,
});

json_struct!(RequestFieldRules {
    #[serde(default, deserialize_with = "omitted_field")]
    omit_while_thinking: Option<Vec<String>>,
});

json_struct!(ToolResults {
    error_template: String,
    error_flag: String,
});

json_struct!(ContextTexts {
    elision_note: String,
});

json_struct!(FinalResultInstructions {
    must_call: String,
    call_when_ready: String,
    no_longer_available: String,
});

json_struct!(FinalResultTool {
    name: String,
    description: String,
    instructions: FinalResultInstructions,
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthScheme {
    Bearer,
    Header,
}

json_struct!(Auth {
    scheme: AuthScheme,
    header: Option<String>,
    clear: Option<Vec<String>>,
});

json_struct!(Transport {
    #[serde(rename = "defaultBaseURL")]
    default_base_url: Option<String>,
    auth: Option<Auth>,
});

json_struct!(VertexHosts {
    global: String,
    regional: String,
});

json_struct!(MaxBreakpoints { max: u64 });

json_struct!(VertexLocation {
    global_env: String,
    image_env: String,
    global: String,
});

json_struct!(ImageModelRule {
    r#match: String,
    max_n: u64,
    sizes: Option<Map<String>>,
});

json_struct!(ImageDefault {
    max_n: u64,
    size: String,
});

json_struct!(ImagePathRule {
    r#match: String,
    path: String,
});

json_struct!(AllOf {
    all_of: Vec<String>,
});

json_struct!(AnyOf {
    any_of: Vec<String>,
    exact: Vec<String>,
});

json_struct!(EmbeddingKinds {
    nova_multimodal: AllOf,
    multimodal: AnyOf,
});

json_struct!(OverflowPatterns {
    provider: String,
    patterns: Vec<String>,
});

json_struct!(OverflowRefit { margin_tokens: u64 });

json_struct!(Recovery {
    on_signals: Vec<String>,
    #[serde(deserialize_with = "recovery_action")]
    action: String,
});

json_struct!(FieldRejection {
    fields: Vec<String>,
    keywords: Vec<String>,
    window_chars: u64,
});

json_struct!(GeoRule {
    r#match: String,
    prefix: String,
});

json_struct!(InferenceProfiles {
    geo: Vec<GeoRule>,
    fallback: String,
});

json_struct!(EnvVars {
    api_key: Option<String>,
    fallbacks: Option<Vec<String>>,
    #[serde(rename = "baseURL")]
    base_url: Option<String>,
    #[serde(rename = "baseURLFallbacks")]
    base_url_fallbacks: Option<Vec<String>>,
    model: Option<String>,
    model_fallbacks: Option<Vec<String>>,
    extra_required: Option<Vec<String>>,
    extra_required_fallbacks: Option<Vec<OneOrMany<String>>>,
    extra_required_credential_fields: Option<Map<String>>,
    optional: Option<bool>,
});

// Blocks of the native wires and of `decide`. Nothing reads them; they are
// typed so that an unknown field still fails the load.

json_struct!(NativeRoute {
    #[serde(deserialize_with = "native_wire")]
    wire: String,
    #[serde(deserialize_with = "native_generate")]
    generate: String,
    #[serde(deserialize_with = "native_stream")]
    stream: String,
    #[serde(deserialize_with = "native_system")]
    system: String,
    transport_hook: String,
    history_hook: String,
    overrides: Option<Vec<NativeOverride>>,
});

json_struct!(NativeOverride {
    family: String,
    #[serde(deserialize_with = "native_wire")]
    wire: String,
    #[serde(deserialize_with = "native_generate")]
    generate: String,
    #[serde(deserialize_with = "native_stream")]
    stream: String,
    #[serde(deserialize_with = "native_system")]
    system: String,
    transport_hook: String,
    history_hook: String,
});

json_struct!(DecisionLimits {
    max_state_tokens: Option<u64>,
    max_questions: Option<u64>,
    advisory: Option<bool>,
    non_ascii_tokens_per_char: Option<f64>,
    digit_tokens_per_char: Option<f64>,
    symbol_tokens_per_char: Option<f64>,
    astral_tokens_per_char: Option<f64>,
    #[serde(default, deserialize_with = "question_type")]
    question_types: Option<Vec<String>>,
    max_score_levels: Option<u64>,
    max_choice_options: Option<u64>,
    media: Option<DecisionMedia>,
    models: Option<Map<DecisionLimits>>,
});

json_struct!(DecisionMedia {
    max_images: Option<u64>,
    video: Option<bool>,
    max_request_bytes: Option<u64>,
    audio: Option<DecisionAudio>,
});

json_struct!(DecisionAudio { max_seconds: u64 });

json_struct!(AmbientKeyGuard {
    #[serde(rename = "baseURLEnvVars")]
    base_url_env_vars: Vec<String>,
    trusted_origins: Vec<String>,
    #[serde(rename = "credentialBaseURLs")]
    credential_base_urls: Vec<CredentialField>,
});

json_struct!(CredentialField {
    key: String,
    #[serde(deserialize_with = "base_url_field")]
    field: String,
});

json_struct!(DecideBlock {
    #[serde(deserialize_with = "decide_dialect")]
    dialect: String,
    order: i64,
    #[serde(rename = "baseURLRequired")]
    base_url_required: Option<bool>,
    #[serde(rename = "baseURLNormalize", default, deserialize_with = "url_normalize")]
    base_url_normalize: Option<Vec<String>>,
    #[serde(rename = "baseURLShape", default, deserialize_with = "url_shape")]
    base_url_shape: Option<String>,
    endpoint: String,
    model: DecideModel,
    request_id_headers: Option<Vec<String>>,
    response: Option<DecideResponse>,
    errors: DecideErrors,
    media: Option<DecideMedia>,
    capable_model: Option<CapableModel>,
    ambient_key_guard: Option<AmbientKeyGuard>,
    #[serde(default, deserialize_with = "auth_header_kind")]
    auth_header: Option<String>,
    #[serde(default, deserialize_with = "state_encodings")]
    state_encoding: Option<String>,
});

json_struct!(DecideModel {
    #[serde(deserialize_with = "model_placement")]
    placement: String,
    alias: Option<String>,
});

json_struct!(DecideResponse {
    model_paths: Vec<String>,
});

json_struct!(DecideMedia {
    images_key: String,
    video_key: Option<String>,
    audio_key: Option<String>,
});

json_struct!(CapableModel {
    model: String,
    #[serde(deserialize_with = "question_type")]
    question_types: Vec<String>,
});

json_struct!(DecideErrors {
    rules: Vec<DecideErrorRule>,
    #[serde(deserialize_with = "error_kind")]
    default: String,
    body_shapes: Vec<DecideBodyShape>,
});

json_struct!(DecideErrorRule {
    status: Option<OneOrMany<u16>>,
    status_min: Option<u16>,
    #[serde(deserialize_with = "error_kind")]
    kind: String,
    message_pattern: Option<String>,
    retryable: Option<bool>,
    hint: Option<String>,
});

json_struct!(DecideBodyShape {
    path: String,
    is_array: Option<bool>,
    #[serde(default, deserialize_with = "body_formatter")]
    formatter: Option<String>,
    #[serde(default, deserialize_with = "error_kind")]
    kind: Option<String>,
    retryable: Option<bool>,
});

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ImageLimit {
    All(u64),
    ByFamily(Map<u64>),
}

json_struct!(Descriptor {
    name: String,
    aliases: Vec<String>,
    #[serde(default, deserialize_with = "inference_kinds")]
    inference_kinds: Option<Vec<String>>,
    credentials_key: String,
    env_vars: EnvVars,
    default_model: Option<String>,
    default_model_from: Option<String>,
    #[serde(deserialize_with = "tool_supports")]
    tool_support: String,
    #[serde(default, deserialize_with = "openai_chat")]
    wire: Option<String>,
    /// The native wire route. Checked, not read: native wires are not served.
    native: Option<NativeRoute>,
    local_runtime: bool,
    #[serde(deserialize_with = "health_checks")]
    health_check: String,
    default_health_sweep_priority: Option<i64>,
    #[serde(default, deserialize_with = "only_true")]
    exclude_from_health_sweep: Option<bool>,
    auto_select_preference: Option<i64>,
    setup_url: Option<String>,
    timeouts: Option<Timeouts>,
    /// Checked, not read: `decide` is not served.
    decision_limits: Option<DecisionLimits>,
    decide_order: Option<i64>,
    ambient_key_guard: Option<AmbientKeyGuard>,
    auto_select_priority: Option<i64>,
    api_key_format: Option<String>,
    credentials_resolved_externally: Option<bool>,
    hooks: Option<Vec<String>>,
    #[serde(default, deserialize_with = "service")]
    availability_probe: Option<String>,
    #[serde(default, deserialize_with = "only_false")]
    live_status_check: Option<bool>,
    notes: Option<Map<String>>,
});

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Timeouts {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generate_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decide_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decide_ms_per_k_state_tokens: Option<u64>,
}

json_struct!(ModelEnvGroup {
    r#match: Vec<String>,
    label: String,
    vars: Vec<String>,
});

json_struct!(ProviderMaxTokens {
    default: u64,
    providers: Map<ProviderTokenRow>,
});

json_struct!(ProviderTokenRow {
    default: u64,
    models: Map<u64>,
});

json_struct!(RulesFile {
    #[serde(rename = "$schema")]
    schema: Option<String>,
    id: String,
    errors: Option<ErrorRules>,
    finish_reasons: Option<Map<FinishReasonMap>>,
    usage: Option<WireUsage>,
    usage_dialects: Option<Map<UsageDialect>>,
    usage_fields: Option<UsageFields>,
    context_windows: Option<Map<Map<u64>>>,
    context_window_notes: Option<Map<Map<String>>>,
    provider_aliases: Option<Map<String>>,
    output_token_limits: Option<OutputTokenLimits>,
    output_token_limit_notes: Option<Map<String>>,
    descriptors: Option<Vec<Descriptor>>,
    descriptor_notes: Option<Map<String>>,
    model_env_groups: Option<Vec<ModelEnvGroup>>,
    #[serde(default, deserialize_with = "trait_names")]
    trait_lists: Option<Map<Vec<String>>>,
    retry_policies: Option<RetryPolicies>,
    retry_policy_notes: Option<Map<String>>,
    #[serde(default, deserialize_with = "credential_check")]
    credential_checks: Option<Map<String>>,
    model_token_limits: Option<Map<TokenLimit>>,
    usage_rebase: Option<UsageRebase>,
    tool_choices: Option<Map<ToolChoiceMap>>,
    tool_names: Option<ToolNameRules>,
    model_families: Option<Map<Vec<String>>>,
    case_sensitive_families: Option<Vec<String>>,
    model_family_notes: Option<Map<String>>,
    /// A number per provider, or a number per model family.
    image_limits: Option<Map<ImageLimit>>,
    image_limit_default: Option<u64>,
    image_limit_notes: Option<Map<String>>,
    proxy_providers: Option<Vec<String>>,
    vision_models: Option<Map<Vec<String>>>,
    vision_model_notes: Option<Map<Map<String>>>,
    vision_families: Option<Map<String>>,
    model_family_labels: Option<LabelRules>,
    model_lists: Option<Map<Vec<String>>>,
    model_list_notes: Option<Map<String>>,
    output_token_ceilings: Option<ModelRules>,
    output_token_ceiling_notes: Option<Map<String>>,
    reasoning: Option<Reasoning>,
    reasoning_notes: Option<Map<String>>,
    api_key_formats: Option<Map<String>>,
    api_key_lengths: Option<Map<u64>>,
    oauth_token_formats: Option<Map<String>>,
    credential_format_notes: Option<Map<String>>,
    thinking_limits: Option<ThinkingLimits>,
    thinking_limit_notes: Option<Map<String>>,
    default_model: Option<String>,
    default_model_note: Option<String>,
    registry_default_model: Option<String>,
    registry_default_model_note: Option<String>,
    factory_default_model: Option<String>,
    factory_default_model_note: Option<String>,
    model_aliases: Option<Map<Map<Vec<String>>>>,
    manifest_aliases: Option<Map<Map<Vec<String>>>>,
    alias_precedence: Option<Map<String>>,
    shorthand_aliases: Option<Map<String>>,
    extra_aliases: Option<Map<String>>,
    model_alias_notes: Option<Map<String>>,
    provider_max_tokens: Option<ProviderMaxTokens>,
    provider_max_token_notes: Option<Map<String>>,
    fallback_model: Option<String>,
    fallback_model_note: Option<String>,
    family_default_models: Option<Map<String>>,
    family_default_model_notes: Option<Map<String>>,
    error_signals: Option<Map<Vec<String>>>,
    error_signal_notes: Option<Map<String>>,
    request_defaults: Option<RequestDefaults>,
    request_default_notes: Option<Map<String>>,
    request_fields: Option<RequestFields>,
    request_field_rules: Option<RequestFieldRules>,
    request_field_notes: Option<Map<String>>,
    tool_results: Option<ToolResults>,
    context_texts: Option<ContextTexts>,
    final_result_tool: Option<FinalResultTool>,
    final_result_tool_notes: Option<Map<String>>,
    topic_notes: Option<Map<String>>,
    transport: Option<Map<Transport>>,
    vertex_hosts: Option<VertexHosts>,
    health_check_models: Option<Map<Vec<String>>>,
    health_check_model_env: Option<Map<String>>,
    cache_durations_ms: Option<Map<u64>>,
    anthropic_cache_breakpoints: Option<MaxBreakpoints>,
    tool_support_fallback: Option<Map<Vec<String>>>,
    vertex_location: Option<VertexLocation>,
    vertex_max_tokens_issues: Option<Vec<String>>,
    image_models: Option<Map<Vec<ImageModelRule>>>,
    image_model_defaults: Option<Map<ImageDefault>>,
    image_paths: Option<Map<Vec<ImagePathRule>>>,
    embedding_kinds: Option<Map<EmbeddingKinds>>,
    model_provider_guess: Option<Map<Vec<String>>>,
    context_overflow_patterns: Option<Vec<OverflowPatterns>>,
    context_overflow_refit: Option<OverflowRefit>,
    recover: Option<Map<Vec<Recovery>>>,
    field_rejection: Option<Map<FieldRejection>>,
    bedrock_inference_profiles: Option<InferenceProfiles>,
});

// ----------------------------------------------------------- catalog files

json_struct!(Wire {
    #[serde(rename = "baseURL")]
    base_url: Option<String>,
    #[serde(rename = "baseURLTemplate")]
    base_url_template: Option<String>,
    extra_credentials: Option<Vec<String>>,
    missing_credential_message: Option<String>,
    api_key_fallback_env_vars: Option<Vec<String>>,
    env_overrides: Option<EnvOverrides>,
});

json_struct!(EnvOverrides {
    api_key: Option<String>,
    #[serde(rename = "baseURL")]
    base_url: Option<String>,
    model: Option<String>,
});

json_struct!(Pricing {
    input: f64,
    output: f64,
    cached_input: Option<f64>,
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelStatus {
    Production,
    Preview,
    Retired,
}

json_struct!(ModelSpec {
    context_window: Option<u64>,
    max_output_tokens: Option<u64>,
    #[serde(rename = "pricingPerMTok")]
    pricing_per_mtok: Option<Pricing>,
    vision: bool,
    tools: Option<bool>,
    status: ModelStatus,
    description: String,
    enum_member: Option<String>,
});

json_struct!(Models {
    default: String,
    fallbacks: Option<Vec<String>>,
    fallback_model_name: Option<String>,
    registry_default_model: Option<String>,
    default_context_window: Option<u64>,
    default_max_output_tokens: Option<u64>,
    catalog: Map<ModelSpec>,
    top_models: Option<Vec<String>>,
    vision_model: Option<String>,
    test_model: Option<String>,
});

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ToolCapability {
    Flag(bool),
    Named(ModelDependent),
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub enum ModelDependent {
    #[serde(rename = "model-dependent")]
    ModelDependent,
}

json_struct!(Capabilities {
    text: bool,
    streaming: bool,
    tools: ToolCapability,
    tools_with_streaming: bool,
    structured_output: bool,
    structured_output_with_tools: bool,
    embeddings: bool,
    thinking: bool,
});

json_struct!(CatalogErrorRule {
    status: Option<u16>,
    pattern: Option<String>,
    pattern_statuses: Option<Vec<u16>>,
    class: ErrorClass,
    message: String,
});

only!(MaxTokensField, "max_completion_tokens");
only!(ProviderTimeout, "provider");
only!(StringContent, "string");
only!(JsonSchemaDowngrade, "json-schema-to-json-object");
only!(ApiKeyHeader, "x-api-key");

json_struct!(Quirks {
    max_tokens_field: Option<MaxTokensField>,
    omit_stream_options: Option<bool>,
    timeout_error_class: Option<ProviderTimeout>,
    message_content_format: Option<StringContent>,
    registry_default_ignores_model_env_var: Option<bool>,
    response_format_downgrade: Option<JsonSchemaDowngrade>,
    replay_reasoning_content: Option<bool>,
    reject_required_tool_choice: Option<bool>,
    auth_header_style: Option<ApiKeyHeader>,
});

json_struct!(Setup {
    url: String,
    api_key_format: Option<String>,
    #[serde(deserialize_with = "billing")]
    billing_policy: String,
    instructions: Vec<String>,
    description: Option<String>,
});

json_struct!(ProbeEvidence {
    date: String,
    status: Option<f64>,
    code: Option<String>,
    method: Option<String>,
});

json_struct!(LiveMatrix {
    date: String,
    result: String,
});

json_struct!(Evidence {
    roster_verified: ProbeEvidence,
    auth_probe: Option<ProbeEvidence>,
    billing_probe: Option<ProbeEvidence>,
    /// Present in every entry, `null` when no matrix has run.
    #[serde(deserialize_with = "Option::deserialize")]
    live_matrix: Option<LiveMatrix>,
    #[serde(rename = "addedInPR")]
    added_in_pr: String,
});

json_struct!(CatalogEntry {
    #[serde(rename = "$schema")]
    schema: Option<String>,
    id: String,
    display_name: String,
    enum_type_name: Option<String>,
    credentials_key: Option<String>,
    aliases: Vec<String>,
    tier: Option<u8>,
    #[serde(default, deserialize_with = "inference_kinds")]
    inference_kinds: Option<Vec<String>>,
    wire: Wire,
    models: Models,
    capabilities: Option<Capabilities>,
    error_rules: Option<Vec<CatalogErrorRule>>,
    quirks: Option<Quirks>,
    timeouts: Option<Timeouts>,
    auto_select_priority: Option<i64>,
    /// Checked, not read: `decide` is not served.
    decision_limits: Option<DecisionLimits>,
    decide: Option<DecideBlock>,
    setup: Setup,
    /// Probe records. Nothing reads them at run time.
    evidence: Evidence,
});

// ------------------------------------------------------------ chat profiles

json_struct!(ProfileRules {
    #[serde(deserialize_with = "transport_rules")]
    transport: String,
    #[serde(default, deserialize_with = "routing_rules")]
    routing: Option<String>,
    #[serde(default, deserialize_with = "family_rules")]
    families: Option<String>,
    #[serde(deserialize_with = "wire_rules")]
    request: String,
    #[serde(default, deserialize_with = "family_rules")]
    exclusions: Option<String>,
    #[serde(default, deserialize_with = "wire_rules")]
    reasoning: Option<String>,
    #[serde(default, deserialize_with = "structured_rules")]
    structured: Option<String>,
    #[serde(default, deserialize_with = "limit_rules")]
    limits: Option<String>,
    #[serde(deserialize_with = "wire_rules")]
    decode: String,
    errors: String,
    #[serde(default, deserialize_with = "recovery_rules")]
    recover: Option<String>,
    #[serde(default, deserialize_with = "discovery_rules")]
    discovery: Option<String>,
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ValuePolicy {
    Nullish,
    Nonempty,
    Trimmed,
}

json_struct!(Resolution {
    credential: ValuePolicy,
    env: ValuePolicy,
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum KeySource {
    Validated,
    Required,
    Placeholder,
    RequiredPair,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum UrlSource {
    Transport,
    RequiredPair,
    Deployment,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Normalize {
    CanonicalOpenaiV1,
    EnsureV1,
}

json_struct!(ProfileCredentials {
    api_key: Resolution,
    #[serde(rename = "baseURL")]
    base_url: Resolution,
    key_source: KeySource,
    url_source: UrlSource,
    normalize: Option<Normalize>,
    auth: AuthScheme,
    referer_env: Option<String>,
    title_env: Option<String>,
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FallbackFrom {
    Default,
    Rules,
}

json_struct!(ProfileModels {
    default: Option<String>,
    env: Option<String>,
    fallback_model_name: Option<String>,
    fallback_from: Option<FallbackFrom>,
    fallbacks: Option<Vec<String>>,
    fallbacks_env: Option<String>,
    embedding_default: Option<String>,
    embedding_env: Option<String>,
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CompletionBudget {
    #[serde(rename = "maxCompletionTokens")]
    MaxCompletionTokens,
    DeploymentOverride,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OmitMaxTokens {
    #[serde(rename = "gemini25")]
    Gemini25,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ToolPolicy {
    ModelConfig,
    Discovered,
}

json_struct!(ProfileRequest {
    completion_budget: Option<CompletionBudget>,
    omit_max_tokens_for: Option<OmitMaxTokens>,
    reasoning_off_for_tools: Option<bool>,
    responses_api_for_tools: Option<bool>,
    structured_output_with_tools: Option<bool>,
    streaming_generate_env: Option<String>,
    tools: Option<ToolPolicy>,
    timeout_env: Option<String>,
});

json_struct!(ProfileDiscovery {
    #[serde(default, deserialize_with = "models_caches")]
    models_cache: Option<String>,
    #[serde(default, deserialize_with = "model_info_caches")]
    model_info_cache: Option<String>,
    #[serde(default, deserialize_with = "configuration_models")]
    configuration_model: Option<String>,
});

json_struct!(ChatProfile {
    #[serde(rename = "$schema")]
    schema: Option<String>,
    id: String,
    rules: ProfileRules,
    credentials: ProfileCredentials,
    models: ProfileModels,
    request: Option<ProfileRequest>,
    discovery: Option<ProfileDiscovery>,
    #[serde(default, deserialize_with = "validations")]
    validation: Option<String>,
    hooks: Option<Vec<String>>,
});
