use std::fmt;

/// Why the JSON files could not be read.
#[derive(Debug)]
pub struct LoadError {
    /// The file, relative to the providers folder.
    pub file: String,
    /// What is wrong, with the field path when one is known.
    pub reason: String,
}

impl LoadError {
    pub(crate) fn new(file: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            file: file.into(),
            reason: reason.into(),
        }
    }
}

impl fmt::Display for LoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.file, self.reason)
    }
}

impl std::error::Error for LoadError {}

/// Why a lookup has no answer. A lookup never guesses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RulesError {
    /// The behaviour is a named TypeScript hook.
    Hook(String),
    /// The fact is held in TypeScript code, not in a JSON file.
    TypeScriptData(String),
    /// No such provider, table or entry.
    Unknown(String),
    /// TypeScript would rewrite this part of the request with the named code.
    Rewrite(&'static str),
    /// A retry hint JavaScript's `Date.parse` might read differently.
    UnparsedHint(String),
    /// An input the crate cannot answer as TypeScript answers it.
    Unsupported(String),
    /// A pattern passed the backtracking limit, so it has no answer.
    PatternLimit(String),
    /// The request or configuration is refused, with the reason.
    Refused(String),
}

impl fmt::Display for RulesError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Hook(name) => write!(f, "hook: {name}, not supported"),
            Self::TypeScriptData(what) => {
                write!(f, "held in TypeScript code: {what}, not supported")
            }
            Self::Rewrite(hook) => write!(f, "rewrite needed: TypeScript hook {hook}"),
            Self::UnparsedHint(value) => write!(f, "unparsed retry hint {value:?}, refused"),
            Self::Unsupported(what) => write!(f, "not reproduced: {what}"),
            Self::PatternLimit(pattern) => {
                write!(f, "pattern /{pattern}/ passed the backtracking limit")
            }
            Self::Unknown(what) => write!(f, "unknown: {what}"),
            Self::Refused(why) => f.write_str(why),
        }
    }
}

impl std::error::Error for RulesError {}
