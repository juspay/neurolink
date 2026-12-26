//! OpenAI Chat Completions server over OpenAI-compatible providers.
//! The HTTP contract is written down in README.md.

#![forbid(unsafe_code)]

pub mod facts;
pub mod guard;
pub mod listen;
pub mod reply;
pub mod request;
pub mod server;
pub mod sse;
pub mod upstream;
