//! Where a chat request goes and how it authenticates.

use std::collections::BTreeMap;

use indexmap::IndexMap;
use url::Url;

use crate::error::RulesError;
use crate::registry::{catalog_env, extra_credential, EnvKind, ProviderKind, Rules};
use crate::schema::{
    AuthScheme, CatalogEntry, ChatProfile, Descriptor, FallbackFrom, KeySource, Normalize,
    Resolution, UrlSource, ValuePolicy,
};

/// The environment, passed in. The crate never reads the process environment.
pub type Env = BTreeMap<String, String>;

/// Credentials given for one call.
#[derive(Debug, Clone, Default)]
pub struct Credentials {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub account_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ConnectionRequest {
    pub credentials: Credentials,
    pub model: Option<String>,
    pub env: Env,
}

/// A resolved connection. `Debug` hides the key.
#[derive(Clone)]
pub struct Connection {
    pub provider: String,
    pub base_url: String,
    pub api_key: String,
    /// Empty when the provider picks a model from its `/models` list.
    pub model: String,
    /// What TypeScript uses when the `/models` list gives nothing.
    pub fallback_model_name: String,
    /// Authentication and attribution headers, in order.
    pub headers: IndexMap<String, String>,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection")
            .field("provider", &self.provider)
            .field("model", &self.model)
            .finish_non_exhaustive()
    }
}

impl Connection {
    pub fn chat_completions_url(&self) -> String {
        format!("{}/chat/completions", self.base_url.trim_end_matches('/'))
    }
}

/// JavaScript's `String.prototype.trim`.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}')
}

fn value_of(value: Option<&str>, policy: ValuePolicy) -> Option<String> {
    match policy {
        ValuePolicy::Nullish => value.map(str::to_string),
        ValuePolicy::Nonempty => value.filter(|v| !v.is_empty()).map(str::to_string),
        ValuePolicy::Trimmed => value
            .map(js_trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string),
    }
}

fn resolve_value(
    credential: Option<&str>,
    env: Option<&str>,
    policy: &Resolution,
) -> Option<String> {
    value_of(credential, policy.credential).or_else(|| value_of(env, policy.env))
}

fn set<'a>(env: &'a Env, name: &str) -> Option<&'a str> {
    env.get(name).map(String::as_str).filter(|v| !v.is_empty())
}

fn trimmed(value: Option<&str>) -> Option<&str> {
    value.map(js_trim).filter(|v| !v.is_empty())
}

fn missing(variable: &str) -> RulesError {
    RulesError::Refused(format!("missing credential: set {variable}"))
}

/// The placeholder key of a provider that needs none.
fn placeholder(id: &str) -> Option<&'static str> {
    match id {
        "llamacpp" => Some("llamacpp"),
        "lm-studio" => Some("lm-studio"),
        "ollama" => Some("ollama"),
        "litellm" => Some("sk-anything"),
        _ => None,
    }
}

fn normalize_url(raw: String, normalize: Option<Normalize>) -> String {
    match normalize {
        Some(Normalize::EnsureV1) => {
            let root = raw.trim_end_matches('/');
            if root.ends_with("/v1") {
                root.to_string()
            } else {
                format!("{root}/v1")
            }
        }
        Some(Normalize::CanonicalOpenaiV1) => match Url::parse(&raw) {
            Ok(mut url)
                if url.host_str() == Some("api.openai.com") && matches!(url.path(), "" | "/") =>
            {
                url.set_path("/v1");
                url.as_str().trim_end_matches('/').to_string()
            }
            _ => raw,
        },
        None => raw,
    }
}

impl Rules {
    /// The headers that carry `key` in a provider's scheme.
    pub fn auth_headers(
        &self,
        id: &str,
        key: &str,
    ) -> Result<IndexMap<String, String>, RulesError> {
        let auth = self
            .file("transport")?
            .transport
            .as_ref()
            .and_then(|t| t.get(id))
            .and_then(|t| t.auth.as_ref())
            .ok_or_else(|| RulesError::Unknown(format!("transport.{id}.auth")))?;
        let (name, value) = match (auth.scheme, &auth.header) {
            (AuthScheme::Bearer, _) => ("Authorization".to_string(), format!("Bearer {key}")),
            (AuthScheme::Header, Some(header)) => (header.clone(), key.to_string()),
            (AuthScheme::Header, None) => {
                return Err(RulesError::Unknown(format!("transport.{id}.auth.header")))
            }
        };
        Ok(IndexMap::from([(name, value)]))
    }

    /// The base URL used when none is configured.
    pub fn default_base_url(&self, id: &str) -> Result<&str, RulesError> {
        self.file("transport")?
            .transport
            .as_ref()
            .and_then(|t| t.get(id))
            .and_then(|t| t.default_base_url.as_deref())
            .ok_or_else(|| RulesError::Unknown(format!("transport.{id}.defaultBaseURL")))
    }

    /// Resolves key, base URL, model and headers for a chat completions provider.
    pub fn connect(
        &self,
        provider: &str,
        request: &ConnectionRequest,
    ) -> Result<Connection, RulesError> {
        let summary = self.require(provider)?;
        if let Some(model) = &request.model {
            crate::reserved::refuse(model)?;
        }
        // Only a model the caller names is read as an alias; one from the
        // environment is sent as it stands.
        let aliased = request
            .model
            .as_deref()
            .and_then(|model| self.model_alias(&summary.name, model));
        let rewritten;
        let request = match aliased {
            Some(id) => {
                rewritten = ConnectionRequest {
                    model: Some(id.to_string()),
                    ..request.clone()
                };
                &rewritten
            }
            None => request,
        };
        let connection = match summary.kind {
            ProviderKind::Catalog => {
                let entry = self
                    .catalog
                    .get(&summary.name)
                    .ok_or_else(|| RulesError::Unknown(summary.name.clone()))?;
                self.connect_catalog(entry, request)
            }
            ProviderKind::ChatProfile => {
                let profile = self.profile(&summary.name)?;
                self.connect_profile(profile, request)
            }
            ProviderKind::Decide => Err(RulesError::Refused(format!(
                "{} serves decide only, not chat completions",
                summary.name
            ))),
            ProviderKind::Native => Err(RulesError::Refused(format!(
                "{} is not on the chat completions wire",
                summary.name
            ))),
        }?;
        // A blank name is no name: TypeScript lists the server's models.
        if js_trim(&connection.model).is_empty() {
            return Ok(Connection {
                model: String::new(),
                ..connection
            });
        }
        Ok(connection)
    }

    /// The model the provider factory passes a chat profile when the caller
    /// names none: the model variables, then the registry default, then the
    /// descriptor's. `None` leaves it to the profile, which lists the server's
    /// models at run time.
    fn factory_model(&self, row: &Descriptor, env: &Env) -> Option<String> {
        let vars = &row.env_vars;
        let names = vars
            .model
            .iter()
            .chain(vars.model_fallbacks.iter().flatten());
        let from_file = |id: &str| self.files.get(id);
        names
            .filter_map(|name| set(env, name))
            .next()
            .map(str::to_string)
            .or_else(|| {
                from_file(&row.name)
                    .and_then(|f| f.registry_default_model.clone())
                    .or_else(|| row.default_model.clone().filter(|m| !m.is_empty()))
                    .or_else(|| {
                        from_file(row.default_model_from.as_deref()?)?
                            .default_model
                            .clone()
                    })
            })
    }

    fn connect_catalog(
        &self,
        entry: &CatalogEntry,
        request: &ConnectionRequest,
    ) -> Result<Connection, RulesError> {
        let env = &request.env;
        let credentials = &request.credentials;
        let key_env = catalog_env(entry, EnvKind::ApiKey);
        let api_key = trimmed(credentials.api_key.as_deref())
            .or_else(|| set(env, &key_env))
            .or_else(|| {
                entry
                    .wire
                    .api_key_fallback_env_vars
                    .iter()
                    .flatten()
                    .find_map(|name| set(env, name))
            })
            .ok_or_else(|| missing(&key_env))?
            .to_string();
        let explicit = trimmed(credentials.base_url.as_deref()).map(str::to_string);
        let base_url = if let Some(template) = &entry.wire.base_url_template {
            match explicit {
                Some(url) => url,
                None => {
                    let (extra, extra_env) = extra_credential(entry);
                    let value = js_trim(
                        credentials
                            .account_id
                            .as_deref()
                            .or_else(|| env.get(&extra_env).map(String::as_str))
                            .unwrap_or(""),
                    );
                    if value.is_empty() {
                        return Err(RulesError::Refused(
                            entry
                                .wire
                                .missing_credential_message
                                .clone()
                                .unwrap_or_else(|| {
                                    format!("Missing {extra} for {}", entry.display_name)
                                }),
                        ));
                    }
                    template.replace(&format!("{{{extra}}}"), value)
                }
            }
        } else {
            let base_env = catalog_env(entry, EnvKind::BaseUrl);
            explicit
                .or_else(|| trimmed(env.get(&base_env).map(String::as_str)).map(str::to_string))
                .or_else(|| entry.wire.base_url.clone().filter(|u| !u.is_empty()))
                .ok_or_else(|| RulesError::Refused(format!("{}: no base URL", entry.id)))?
        };
        // As the provider registry picks it: the variable, unless the entry
        // ignores it, then the registry default.
        let reads_env = entry
            .quirks
            .as_ref()
            .and_then(|q| q.registry_default_ignores_model_env_var)
            != Some(true);
        let model_env = catalog_env(entry, EnvKind::Model);
        let model = request
            .model
            .as_deref()
            .filter(|m| !m.is_empty())
            .or_else(|| set(env, &model_env).filter(|_| reads_env))
            .or(entry.models.registry_default_model.as_deref())
            .filter(|m| !m.is_empty())
            .unwrap_or(&entry.models.default)
            .to_string();
        let x_api_key = entry
            .quirks
            .as_ref()
            .is_some_and(|q| q.auth_header_style.is_some());
        let mut headers = if x_api_key {
            IndexMap::from([("X-Api-Key".to_string(), api_key.clone())])
        } else {
            self.auth_headers("openai-compatible", &api_key)?
        };
        // Perplexity asks to identify NeuroLink on its own API host only.
        if self
            .trait_list("perplexityAttribution")
            .iter()
            .any(|n| n == &entry.id)
        {
            let url = Url::parse(&base_url)
                .map_err(|_| RulesError::Refused("base URL is not a URL".into()))?;
            if url.host_str() == Some("api.perplexity.ai") {
                headers.insert("X-Pplx-Integration".into(), "neurolink".into());
            }
        }
        // TrustedRouter gets a fixed app title, on its own API host only.
        if self
            .trait_list("trustedRouterAttribution")
            .iter()
            .any(|n| n == &entry.id)
        {
            let url = Url::parse(&base_url)
                .map_err(|_| RulesError::Refused("base URL is not a URL".into()))?;
            if url.host_str() == Some("api.trustedrouter.com") {
                headers.insert("X-Title".into(), "NeuroLink".into());
            }
        }
        let fallbacks = entry.models.fallbacks.as_deref().unwrap_or_default();
        let fallback_model_name = entry
            .models
            .fallback_model_name
            .clone()
            .or_else(|| fallbacks.get(1).or_else(|| fallbacks.first()).cloned())
            .unwrap_or_default();
        Ok(Connection {
            provider: entry.id.clone(),
            base_url,
            api_key,
            model,
            fallback_model_name,
            headers,
        })
    }

    pub(crate) fn profile(&self, id: &str) -> Result<&ChatProfile, RulesError> {
        self.profiles
            .get(id)
            .ok_or_else(|| RulesError::Unknown(format!("chat profile {id}")))
    }

    fn connect_profile(
        &self,
        profile: &ChatProfile,
        request: &ConnectionRequest,
    ) -> Result<Connection, RulesError> {
        let id = profile.id.as_str();
        self.refuse_hooks(profile, crate::lookups::Lookup::Connection)?;
        let row = self
            .descriptors()
            .iter()
            .find(|row| row.name == id)
            .ok_or_else(|| RulesError::Unknown(format!("descriptor of {id}")))?;
        let env = &request.env;
        let policy = &profile.credentials;
        let given_key = request.credentials.api_key.as_deref();
        let given_url = request.credentials.base_url.as_deref();
        let key_env = row
            .env_vars
            .api_key
            .clone()
            .unwrap_or_else(|| format!("{}_API_KEY", crate::registry::env_prefix(id)));
        let url_env = row.env_vars.base_url.as_deref();
        let env_value = |name: &str| env.get(name).map(String::as_str);
        let (api_key, base_url) = if policy.key_source == KeySource::RequiredPair {
            // A partial override still requires both environment values.
            let both = given_key.is_some_and(|k| !k.is_empty())
                && given_url.is_some_and(|u| !u.is_empty());
            let (pair_key, pair_url) = if both {
                (given_key, given_url)
            } else {
                let url_env = url_env
                    .ok_or_else(|| RulesError::Unknown(format!("base URL variable of {id}")))?;
                let url = set(env, url_env).ok_or_else(|| missing(url_env))?;
                let key = set(env, &key_env).ok_or_else(|| missing(&key_env))?;
                (Some(key), Some(url))
            };
            (
                resolve_value(given_key, pair_key, &policy.api_key),
                resolve_value(given_url, pair_url, &policy.base_url),
            )
        } else {
            let mut api_key = resolve_value(given_key, env_value(&key_env), &policy.api_key);
            if api_key.is_none() {
                api_key = match policy.key_source {
                    KeySource::Placeholder => placeholder(id).map(str::to_string),
                    KeySource::Validated => Some(
                        set(env, &key_env)
                            .ok_or_else(|| missing(&key_env))?
                            .to_string(),
                    ),
                    _ => return Err(missing(&key_env)),
                };
            }
            let mut base_url = None;
            if policy.url_source == UrlSource::Transport {
                base_url = resolve_value(given_url, url_env.and_then(env_value), &policy.base_url);
                if base_url.is_none() {
                    base_url = Some(self.default_base_url(id)?.to_string());
                }
            }
            (api_key, base_url)
        };
        let (Some(api_key), Some(base_url)) = (api_key, base_url) else {
            return Err(RulesError::Refused(format!(
                "Incomplete chat transport for {id}"
            )));
        };
        let base_url = normalize_url(base_url, policy.normalize);
        let models = &profile.models;
        let initial = match (&models.default, &row.default_model_from) {
            (Some(model), _) => model.clone(),
            (None, Some(from)) => self
                .file(from)?
                .default_model
                .clone()
                .ok_or_else(|| RulesError::Unknown(format!("{from}.defaultModel")))?,
            (None, None) => row.default_model.clone().unwrap_or_default(),
        };
        let default_model = models
            .env
            .as_deref()
            .and_then(|name| set(env, name))
            .map_or(initial, str::to_string);
        let fallback_model_name = match models.fallback_from {
            Some(FallbackFrom::Default) => default_model.clone(),
            Some(FallbackFrom::Rules) => self
                .file(id)?
                .fallback_model
                .clone()
                .ok_or_else(|| RulesError::Unknown(format!("{id}.fallbackModel")))?,
            None => models
                .fallback_model_name
                .clone()
                .unwrap_or_else(|| "gpt-3.5-turbo".into()),
        };
        let has_auth = self
            .file("transport")?
            .transport
            .as_ref()
            .and_then(|t| t.get(id))
            .is_some_and(|t| t.auth.is_some());
        let auth_id = if has_auth { id } else { "openai-compatible" };
        let mut headers = self.auth_headers(auth_id, &api_key)?;
        for (variable, header) in [
            (&policy.referer_env, "HTTP-Referer"),
            (&policy.title_env, "X-Title"),
        ] {
            let value = variable
                .as_deref()
                .and_then(|name| trimmed(env_value(name)));
            if let Some(value) = value {
                headers.insert(header.to_string(), value.to_string());
            }
        }
        let model = request
            .model
            .clone()
            .filter(|m| !m.is_empty())
            .or_else(|| self.factory_model(row, env))
            .unwrap_or(default_model);
        Ok(Connection {
            provider: id.to_string(),
            base_url,
            api_key,
            model,
            fallback_model_name,
            headers,
        })
    }
}
