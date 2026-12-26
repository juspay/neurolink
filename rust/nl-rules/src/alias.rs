//! Model aliases, from `models.json`. A named model that is an alias of one of
//! the provider's models is sent as that model, as `createProvider` sends it.

use crate::registry::Rules;
use std::collections::HashMap;

/// The alias tables, built once when the files are loaded.
#[derive(Debug, Default)]
pub(crate) struct ModelAliases {
    /// Lower-cased alias to model id.
    names: HashMap<String, String>,
    /// Model id to the provider that lists it.
    providers: HashMap<String, String>,
}

impl Rules {
    /// The tables of `models.json`, merged in the order its README gives:
    /// the lists of the models, the precedence of a shared alias, the
    /// shorthand names and then the extra ones.
    pub(crate) fn index_model_aliases(&mut self) {
        let mut built = ModelAliases::default();
        if let Some(file) = self.files.get("models") {
            for (provider, models) in file.model_aliases.iter().flatten() {
                for (id, aliases) in models {
                    built.providers.insert(id.clone(), provider.clone());
                    for alias in aliases {
                        built.names.insert(alias.to_lowercase(), id.clone());
                    }
                }
            }
            for (alias, id) in file.alias_precedence.iter().flatten() {
                built.names.insert(alias.clone(), id.clone());
            }
            for (alias, id) in file.shorthand_aliases.iter().flatten() {
                let key = alias.to_lowercase().replace('_', "-");
                built.names.insert(key, id.clone());
            }
            for (alias, id) in file.extra_aliases.iter().flatten() {
                built.names.insert(alias.clone(), id.clone());
            }
        }
        self.model_aliases = built;
    }

    /// The model `provider` sends for the alias `model`. `None` means the name
    /// is sent as given: it is a model id itself, no alias, or an alias of
    /// another provider's model. `provider` is a canonical name.
    pub fn model_alias(&self, provider: &str, model: &str) -> Option<&str> {
        let lower = model.to_lowercase();
        let known = &self.model_aliases.providers;
        if known.contains_key(model) || known.contains_key(&lower) {
            return None;
        }
        let target = self.model_aliases.names.get(&lower)?;
        (known.get(target)? == &provider.to_lowercase()).then_some(target.as_str())
    }

    /// Whether `models.json` lists `model`, or the model it is an alias of,
    /// under `provider`.
    pub(crate) fn lists_registry_model(&self, provider: &str, model: &str) -> bool {
        let lower = model.to_lowercase();
        self.model_aliases
            .providers
            .get(self.aliased_model(&lower))
            .is_some_and(|owner| owner == provider)
    }

    /// The model an alias names, whichever provider lists it, else the name.
    /// The sampling rules read a model this way.
    pub(crate) fn aliased_model<'a>(&'a self, lower: &'a str) -> &'a str {
        self.model_aliases
            .names
            .get(lower)
            .map_or(lower, String::as_str)
    }
}
