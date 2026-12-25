//! NeuroLink's provider facts, read from the JSON files under
//! `src/lib/providers/`, with the answers the TypeScript code gives from them.
//!
//! See `README.md` for what is covered, what is refused and how parity with
//! TypeScript is checked.

#![forbid(unsafe_code)]

mod alias;
mod classify;
mod connection;
mod error;
mod json;
mod lookups;
mod numbers;
mod pattern;
mod redact;
mod registry;
mod request;
mod reserved;
mod retry;
pub mod schema;
mod usage;

pub use classify::{ClassifiedError, ProviderFailure};
pub use connection::{Connection, ConnectionRequest, Credentials, Env};
pub use error::{LoadError, RulesError};
pub use lookups::{ToolChoiceForm, ToolNames};
pub use pattern::JsRegex;
pub use redact::{redact_quoted_url_secrets, redact_url_for_error, redact_url_secrets};
pub use registry::{ModelInfo, ProviderKind, ProviderSummary, Rules};
pub use request::ChatRequest;
pub use retry::{parse_retry_after_ms, retry_decision, RetryDecision, MAX_PROVIDER_RETRIES};
pub use usage::{ChatUsage, TokenUsage};
