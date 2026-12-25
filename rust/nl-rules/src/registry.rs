//! Loads the files and resolves provider names.

use std::collections::HashMap;
use std::path::Path;

use serde::de::DeserializeOwned;

use crate::alias::ModelAliases;
use crate::error::{LoadError, RulesError};
use crate::pattern::JsRegex;
use crate::schema::{
    CatalogEntry, ChatProfile, Descriptor, EnvVars, Map, ModelStatus, RulesFile, ToolCapability,
};

#[cfg(feature = "embed")]
const EMBEDDED: &[(&str, &str)] = include!(concat!(env!("OUT_DIR"), "/embedded.rs"));

/// How a provider is described in the repository.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderKind {
    /// `catalog/<id>.json`, on the OpenAI Chat Completions wire.
    Catalog,
    /// `catalog/chat/<id>.json`.
    ChatProfile,
    /// A `decide`-only catalog entry.
    Decide,
    /// Described in `rules/descriptors.json` only (a native or media wire).
    Native,
}

/// The identity facts of one provider, as the TypeScript descriptor holds them.
#[derive(Debug, Clone)]
pub struct ProviderSummary {
    pub name: String,
    pub aliases: Vec<String>,
    pub kind: ProviderKind,
    pub credentials_key: String,
    pub default_model: String,
    /// `native`, `model-dependent`, `prompt-only` or `none`.
    pub tool_support: String,
    pub api_key_env: Option<String>,
    pub api_key_fallback_envs: Vec<String>,
    pub base_url_env: Option<String>,
    pub model_env: Option<String>,
    pub extra_required_env: Vec<String>,
    pub setup_url: Option<String>,
}

/// One model of a catalog provider.
#[derive(Debug, Clone)]
pub struct ModelInfo {
    pub id: String,
    pub context_window: Option<u64>,
    pub max_output_tokens: Option<u64>,
    pub vision: bool,
    pub tools: Option<bool>,
    pub status: ModelStatus,
}

/// Every provider fact read from the repository's JSON files.
#[derive(Debug)]
pub struct Rules {
    pub(crate) catalog: Map<CatalogEntry>,
    pub(crate) profiles: Map<ChatProfile>,
    pub(crate) files: Map<RulesFile>,
    pub(crate) providers: Vec<ProviderSummary>,
    aliases: HashMap<String, usize>,
    pub(crate) model_aliases: ModelAliases,
    patterns: HashMap<(String, bool), JsRegex>,
}

/// The files a providers folder must hold. Catalog entries are not listed: a
/// new provider is one new file.
const RULES_FILES: &[&str] = &[
    "anthropic",
    "azure",
    "bedrock",
    "cohere",
    "credentials",
    "descriptors",
    "discovery",
    "gemini",
    "google-ai",
    "limits",
    "litellm",
    "llamacpp",
    "lm-studio",
    "model-families",
    "models",
    "nvidia-nim",
    "ollama",
    "openai-chat",
    "openai-compatible",
    "openai",
    "openrouter",
    "proxy",
    "recovery",
    "retry",
    "routing",
    "sagemaker",
    "structured-output",
    "transport",
    "usage",
    "vertex",
    "vision",
];
const CHAT_PROFILES: &[&str] = &[
    "azure",
    "cohere",
    "litellm",
    "llamacpp",
    "lm-studio",
    "nvidia-nim",
    "ollama",
    "openai-compatible",
    "openai",
    "openrouter",
];

fn parse<T: DeserializeOwned>(file: &str, text: &str) -> Result<T, LoadError> {
    let mut json = serde_json::Deserializer::from_str(text);
    let value = serde_path_to_error::deserialize(&mut json).map_err(|error| {
        LoadError::new(file, format!("field `{}`: {}", error.path(), error.inner()))
    })?;
    json.end()
        .map_err(|error| LoadError::new(file, error.to_string()))?;
    // A whole number a double would round is read differently by TypeScript.
    if crate::numbers::writes_inexact(text) {
        return Err(LoadError::new(
            file,
            "a whole number JavaScript cannot hold",
        ));
    }
    Ok(value)
}

/// The values of a catalog entry the TypeScript schema fixes together: a
/// `decide` entry names that kind and no other, and `tier` is 2.
fn check_entry(file: &str, entry: &CatalogEntry) -> Result<(), LoadError> {
    let kinds = entry.inference_kinds.as_deref();
    let decide_only = kinds.is_some_and(|k| k.len() == 1 && k[0] == "decide");
    if (entry.decide.is_some() && !decide_only) || (entry.decide.is_none() && kinds.is_some()) {
        return Err(LoadError::new(file, "field `inferenceKinds`"));
    }
    if entry.tier.is_some_and(|tier| tier != 2) {
        return Err(LoadError::new(file, "field `tier`: only 2"));
    }
    Ok(())
}

fn read_folder(root: &Path, folder: &str) -> Result<Vec<(String, String)>, LoadError> {
    let fail = |error: std::io::Error| LoadError::new(folder, error.to_string());
    let mut files = Vec::new();
    for entry in std::fs::read_dir(root.join(folder)).map_err(fail)? {
        let path = entry.map_err(fail)?.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if name.ends_with(".json") && !name.ends_with(".schema.json") {
            let text = std::fs::read_to_string(&path).map_err(fail)?;
            files.push((format!("{folder}/{name}"), text));
        }
    }
    files.sort();
    Ok(files)
}

impl Rules {
    /// Reads a providers folder (`src/lib/providers`).
    pub fn load_dir(providers: impl AsRef<Path>) -> Result<Self, LoadError> {
        let mut files = Vec::new();
        for folder in ["catalog", "catalog/chat", "rules"] {
            files.extend(read_folder(providers.as_ref(), folder)?);
        }
        Self::from_files(files.iter().map(|(n, t)| (n.as_str(), t.as_str())))
    }

    /// The files embedded at build time.
    #[cfg(feature = "embed")]
    pub fn embedded() -> Result<Self, LoadError> {
        Self::from_files(EMBEDDED.iter().copied())
    }

    fn from_files<'a>(files: impl Iterator<Item = (&'a str, &'a str)>) -> Result<Self, LoadError> {
        let mut catalog = Map::new();
        let mut profiles = Map::new();
        let mut rules = Map::new();
        for (file, text) in files {
            let (folder, name) = file
                .rsplit_once('/')
                .ok_or_else(|| LoadError::new(file, "file outside a known folder"))?;
            let id = name.strip_suffix(".json").unwrap_or(name).to_string();
            let found = match folder {
                "catalog" => {
                    let entry: CatalogEntry = parse(file, text)?;
                    check_entry(file, &entry)?;
                    let found = entry.id.clone();
                    catalog.insert(id.clone(), entry);
                    found
                }
                "catalog/chat" => {
                    let entry: ChatProfile = parse(file, text)?;
                    let found = entry.id.clone();
                    profiles.insert(id.clone(), entry);
                    found
                }
                "rules" => {
                    let entry: RulesFile = parse(file, text)?;
                    let found = entry.id.clone();
                    rules.insert(id.clone(), entry);
                    found
                }
                _ => return Err(LoadError::new(file, "file outside a known folder")),
            };
            if found != id {
                return Err(LoadError::new(
                    file,
                    format!("field `id`: \"{found}\" does not match the file name"),
                ));
            }
        }
        let mut this = Self {
            catalog,
            profiles,
            files: rules,
            providers: Vec::new(),
            aliases: HashMap::new(),
            model_aliases: ModelAliases::default(),
            patterns: HashMap::new(),
        };
        this.compile_patterns()?;
        for id in RULES_FILES {
            if !this.files.contains_key(*id) {
                return Err(LoadError::new(
                    format!("rules/{id}.json"),
                    "file is missing",
                ));
            }
        }
        for id in CHAT_PROFILES {
            if !this.profiles.contains_key(*id) {
                return Err(LoadError::new(
                    format!("catalog/chat/{id}.json"),
                    "file is missing",
                ));
            }
        }
        if this.catalog.is_empty() {
            return Err(LoadError::new("catalog", "no catalog files"));
        }
        this.check_native_families()?;
        for (id, profile) in &this.profiles {
            let fail =
                |reason: &str| Err(LoadError::new(format!("catalog/chat/{id}.json"), reason));
            if !CHAT_PROFILES.contains(&id.as_str()) {
                return fail("field `id`: not a known chat profile");
            }
            if &profile.rules.errors != id {
                return fail("field `rules.errors`: not this provider's rules");
            }
        }
        this.index()?;
        this.index_model_aliases();
        Ok(this)
    }

    /// A native override names a model family of `model-families.json`.
    fn check_native_families(&self) -> Result<(), LoadError> {
        let families = self
            .files
            .get("model-families")
            .and_then(|f| f.model_families.as_ref());
        let named = self
            .descriptors()
            .iter()
            .filter_map(|row| row.native.as_ref()?.overrides.as_ref())
            .flatten();
        for route in named {
            if !families.is_some_and(|f| f.contains_key(&route.family)) {
                return Err(LoadError::new(
                    "rules/descriptors.json",
                    format!("field `native.overrides.family`: \"{}\"", route.family),
                ));
            }
        }
        Ok(())
    }

    fn compile_patterns(&mut self) -> Result<(), LoadError> {
        let mut wanted: Vec<(String, String, bool)> = Vec::new();
        for (id, file) in &self.files {
            let name = format!("rules/{id}.json");
            let mut push = |source: &str, ignore_case: bool| {
                wanted.push((name.clone(), source.to_string(), ignore_case));
            };
            if let Some(errors) = &file.errors {
                for rule in &errors.rules {
                    let ignore = rule.case_sensitive != Some(true);
                    rule.pattern.iter().for_each(|p| push(p, ignore));
                    rule.not_pattern.iter().for_each(|p| push(p, ignore));
                    rule.message_status
                        .iter()
                        .flat_map(|s| s.values())
                        .filter_map(|&code| crate::classify::status_pattern(code))
                        .for_each(|p| push(&p, true));
                    rule.all_patterns
                        .iter()
                        .flatten()
                        .for_each(|p| push(p, ignore));
                    rule.message_when
                        .iter()
                        .flatten()
                        .for_each(|c| push(&c.pattern, ignore));
                }
            }
            for (family, sources) in file.model_families.iter().flatten() {
                let exact = file
                    .case_sensitive_families
                    .iter()
                    .flatten()
                    .any(|n| n == family);
                sources.iter().for_each(|p| push(p, !exact));
            }
            file.error_signals
                .iter()
                .flatten()
                .flat_map(|(_, sources)| sources)
                .for_each(|p| push(p, true));
            file.context_overflow_patterns
                .iter()
                .flatten()
                .flat_map(|entry| &entry.patterns)
                .for_each(|p| push(p, true));
            file.model_provider_guess
                .iter()
                .flatten()
                .flat_map(|(_, sources)| sources)
                .for_each(|p| push(p, false));
            let model_rules = file
                .output_token_ceilings
                .iter()
                .chain(file.reasoning.iter().map(|r| &r.max_budget_tokens));
            for rule in model_rules.flat_map(|r| &r.rules) {
                push(&rule.r#match, true);
            }
            for rule in file.model_family_labels.iter().flat_map(|r| &r.rules) {
                push(&rule.r#match, true);
            }
            for rule in file.reasoning.iter().flat_map(|r| &r.budget_ranges.rules) {
                push(&rule.r#match, true);
            }
            for source in file
                .api_key_formats
                .iter()
                .chain(&file.oauth_token_formats)
                .flatten()
                .map(|(_, source)| source)
            {
                push(source, false);
            }
            for rule in file.image_models.iter().flatten().flat_map(|(_, r)| r) {
                push(&rule.r#match, false);
            }
            for rule in file.image_paths.iter().flatten().flat_map(|(_, r)| r) {
                push(&rule.r#match, false);
            }
            for rule in file.bedrock_inference_profiles.iter().flat_map(|p| &p.geo) {
                push(&rule.r#match, false);
            }
        }
        for (id, entry) in &self.catalog {
            for rule in entry.error_rules.iter().flatten() {
                if let Some(source) = &rule.pattern {
                    wanted.push((format!("catalog/{id}.json"), source.clone(), true));
                }
            }
        }
        for (file, source, ignore_case) in wanted {
            if let std::collections::hash_map::Entry::Vacant(slot) =
                self.patterns.entry((source, ignore_case))
            {
                let compiled = JsRegex::new(&slot.key().0, ignore_case)
                    .map_err(|reason| LoadError::new(file, format!("pattern {reason}")))?;
                slot.insert(compiled);
            }
        }
        Ok(())
    }

    /// Every pattern of the files with its case rule, in no particular order.
    pub fn patterns(&self) -> impl Iterator<Item = (&str, bool)> {
        self.patterns.keys().map(|(s, i)| (s.as_str(), *i))
    }

    /// Whether a pattern of the files matches. Patterns are compiled on load.
    pub(crate) fn matches(
        &self,
        source: &str,
        ignore_case: bool,
        text: &str,
    ) -> Result<bool, RulesError> {
        self.patterns
            .get(&(source.to_string(), ignore_case))
            .ok_or_else(|| RulesError::Unknown(format!("pattern /{source}/")))?
            .is_match(text)
    }

    /// Whether any of the patterns matches.
    pub(crate) fn matches_any<'a>(
        &self,
        sources: impl IntoIterator<Item = &'a String>,
        ignore_case: bool,
        text: &str,
    ) -> Result<bool, RulesError> {
        for source in sources {
            if self.matches(source, ignore_case, text)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub(crate) fn file(&self, id: &str) -> Result<&RulesFile, RulesError> {
        self.files
            .get(id)
            .ok_or_else(|| RulesError::Unknown(format!("rules file {id}.json")))
    }

    pub(crate) fn descriptors(&self) -> &[Descriptor] {
        self.files
            .get("descriptors")
            .and_then(|file| file.descriptors.as_deref())
            .unwrap_or_default()
    }

    pub(crate) fn trait_list(&self, name: &str) -> &[String] {
        self.files
            .get("descriptors")
            .and_then(|file| file.trait_lists.as_ref())
            .and_then(|lists| lists.get(name))
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    fn index(&mut self) -> Result<(), LoadError> {
        let mut providers = Vec::new();
        let file = "rules/descriptors.json";
        for row in self.descriptors() {
            let default_model = match &row.default_model_from {
                Some(from) => self
                    .files
                    .get(from.as_str())
                    .and_then(|f| f.default_model.clone())
                    .ok_or_else(|| {
                        LoadError::new(file, format!("{from}.json has no defaultModel"))
                    })?,
                None => row.default_model.clone().unwrap_or_default(),
            };
            let kind = match row.wire.as_deref() {
                Some("openai-chat") => ProviderKind::ChatProfile,
                Some(other) => {
                    return Err(LoadError::new(file, format!("field `wire`: \"{other}\"")))
                }
                None => ProviderKind::Native,
            };
            if kind == ProviderKind::ChatProfile && !self.profiles.contains_key(&row.name) {
                return Err(LoadError::new(
                    file,
                    format!("{} has no catalog/chat profile", row.name),
                ));
            }
            providers.push(summary(row, kind, default_model));
        }
        for (id, entry) in &self.catalog {
            providers.push(catalog_summary(id, entry));
        }
        for (index, provider) in providers.iter().enumerate() {
            self.aliases.insert(provider.name.to_lowercase(), index);
            for alias in &provider.aliases {
                self.aliases.insert(alias.to_lowercase(), index);
            }
        }
        self.providers = providers;
        Ok(())
    }

    /// Every provider: the hand-described ones, then the catalog.
    pub fn providers(&self) -> &[ProviderSummary] {
        &self.providers
    }

    /// A provider by name or alias, in any case.
    pub fn resolve(&self, name: &str) -> Option<&ProviderSummary> {
        self.aliases
            .get(&name.to_lowercase())
            .map(|&index| &self.providers[index])
    }

    pub(crate) fn require(&self, name: &str) -> Result<&ProviderSummary, RulesError> {
        crate::reserved::refuse(name)?;
        self.resolve(name)
            .ok_or_else(|| RulesError::Unknown(format!("provider {name}")))
    }

    /// The models a catalog provider lists, in file order.
    pub fn models(&self, provider: &str) -> Result<Vec<ModelInfo>, RulesError> {
        let provider = self.require(provider)?;
        let entry = self.catalog.get(&provider.name).ok_or_else(|| {
            RulesError::TypeScriptData(format!("model list of {}", provider.name))
        })?;
        Ok(entry
            .models
            .catalog
            .iter()
            .map(|(id, spec)| ModelInfo {
                id: id.clone(),
                context_window: spec.context_window,
                max_output_tokens: spec.max_output_tokens,
                vision: spec.vision,
                tools: spec.tools,
                status: spec.status,
            })
            .collect())
    }
}

fn summary(row: &Descriptor, kind: ProviderKind, default_model: String) -> ProviderSummary {
    let env: &EnvVars = &row.env_vars;
    ProviderSummary {
        name: row.name.clone(),
        aliases: row.aliases.clone(),
        kind,
        credentials_key: row.credentials_key.clone(),
        default_model,
        tool_support: row.tool_support.clone(),
        api_key_env: env.api_key.clone(),
        api_key_fallback_envs: env.fallbacks.clone().unwrap_or_default(),
        base_url_env: env.base_url.clone(),
        model_env: env.model.clone(),
        extra_required_env: env.extra_required.clone().unwrap_or_default(),
        setup_url: row.setup_url.clone(),
    }
}

/// `TOGETHER_AI` for `together-ai`.
pub(crate) fn env_prefix(id: &str) -> String {
    id.to_uppercase().replace('-', "_")
}

pub(crate) enum EnvKind {
    ApiKey,
    BaseUrl,
    Model,
}

pub(crate) fn catalog_env(entry: &CatalogEntry, kind: EnvKind) -> String {
    let overrides = entry.wire.env_overrides.as_ref();
    let (named, suffix) = match kind {
        EnvKind::ApiKey => (overrides.and_then(|o| o.api_key.clone()), "API_KEY"),
        EnvKind::BaseUrl => (overrides.and_then(|o| o.base_url.clone()), "BASE_URL"),
        EnvKind::Model => (overrides.and_then(|o| o.model.clone()), "MODEL"),
    };
    named.unwrap_or_else(|| format!("{}_{suffix}", env_prefix(&entry.id)))
}

/// The extra value a `baseURLTemplate` needs: its name and env variable.
pub(crate) fn extra_credential(entry: &CatalogEntry) -> (String, String) {
    let extra = entry
        .wire
        .extra_credentials
        .as_ref()
        .and_then(|list| list.first().cloned())
        .unwrap_or_else(|| "accountId".into());
    let snake: String = extra
        .chars()
        .flat_map(|c| c.is_ascii_uppercase().then_some('_').into_iter().chain([c]))
        .collect();
    let env = format!("{}_{}", env_prefix(&entry.id), snake.to_uppercase());
    (extra, env)
}

fn camel_case(id: &str) -> String {
    let mut out = String::new();
    let mut upper = false;
    for c in id.chars() {
        if c == '-' {
            upper = true;
        } else if upper {
            out.push(c.to_ascii_uppercase());
            upper = false;
        } else {
            out.push(c);
        }
    }
    out
}

fn catalog_summary(id: &str, entry: &CatalogEntry) -> ProviderSummary {
    let decide = entry.decide.is_some();
    let templated = entry.wire.base_url_template.is_some();
    let tools = entry.capabilities.as_ref().map(|c| &c.tools);
    let base_url_required = entry.decide.as_ref().and_then(|d| d.base_url_required) == Some(true);
    let extra_required_env = if templated {
        vec![extra_credential(entry).1]
    } else if base_url_required {
        vec![catalog_env(entry, EnvKind::BaseUrl)]
    } else {
        Vec::new()
    };
    ProviderSummary {
        name: id.to_string(),
        aliases: entry.aliases.clone(),
        kind: if decide {
            ProviderKind::Decide
        } else {
            ProviderKind::Catalog
        },
        credentials_key: entry
            .credentials_key
            .clone()
            .unwrap_or_else(|| camel_case(id)),
        default_model: entry
            .models
            .registry_default_model
            .clone()
            .filter(|_| !decide)
            .unwrap_or_else(|| entry.models.default.clone()),
        tool_support: match tools {
            Some(ToolCapability::Named(_)) => "model-dependent",
            Some(ToolCapability::Flag(true)) => "native",
            _ => "none",
        }
        .to_string(),
        api_key_env: Some(catalog_env(entry, EnvKind::ApiKey)),
        api_key_fallback_envs: entry
            .wire
            .api_key_fallback_env_vars
            .clone()
            .unwrap_or_default(),
        base_url_env: (!templated).then(|| catalog_env(entry, EnvKind::BaseUrl)),
        model_env: Some(catalog_env(entry, EnvKind::Model)),
        extra_required_env,
        setup_url: Some(entry.setup.url.clone()),
    }
}
