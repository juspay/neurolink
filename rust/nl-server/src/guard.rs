//! Who may call the server. The token is the TypeScript proxy's inbound token
//! (`src/lib/proxy/inboundAuth.ts`): the same variable, headers and refusal
//! marker. Unlike the proxy, loopback is not trusted, because a web page can
//! reach it.

use axum::http::{header, HeaderMap};

/// `INBOUND_TOKEN_ENV` in `src/lib/proxy/inboundAuth.ts`.
pub const TOKEN_ENV: &str = "NEUROLINK_PROXY_INBOUND_TOKEN";
/// `INBOUND_TOKEN_HEADER` in `src/lib/proxy/inboundAuth.ts`.
const TOKEN_HEADER: &str = "x-neurolink-inbound-token";
/// `INBOUND_AUTH_HEADER` in `src/lib/proxy/inboundAuth.ts`.
pub const AUTH_HEADER: &str = "x-neurolink-inbound-auth";

#[derive(Default)]
pub struct Guard {
    /// `None` only when the operator passed `--insecure-no-auth`.
    pub token: Option<String>,
    /// Accepted `Host` values.
    pub hosts: Vec<String>,
    /// Accepted `Origin` values; a browser sends one, other clients do not.
    pub origins: Vec<String>,
}

/// Why a request is turned away before its body is read.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Denial {
    Host,
    Origin,
    Token,
}

/// Compares without revealing where two secrets diverge (`secretsMatch`).
fn secrets_match(expected: &str, presented: &str) -> bool {
    let (expected, presented) = (expected.as_bytes(), presented.as_bytes());
    if expected.len() != presented.len() || expected.is_empty() {
        return false;
    }
    let difference = expected
        .iter()
        .zip(presented)
        .fold(0, |sum, (a, b)| sum | (a ^ b));
    std::hint::black_box(difference) == 0
}

/// The dedicated header, else a bearer (`presentedInboundToken`).
fn presented(headers: &HeaderMap) -> Option<&str> {
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    if let Some(token) = text(TOKEN_HEADER).map(str::trim).filter(|t| !t.is_empty()) {
        return Some(token);
    }
    let value = text(header::AUTHORIZATION.as_str())?.trim();
    let scheme = value.get(..7)?;
    scheme
        .eq_ignore_ascii_case("bearer ")
        .then(|| value[7..].trim())
}

impl Guard {
    pub fn check(&self, headers: &HeaderMap) -> Result<(), Denial> {
        let listed = |list: &[String], value: &axum::http::HeaderValue| {
            value
                .to_str()
                .is_ok_and(|v| list.iter().any(|a| a.eq_ignore_ascii_case(v)))
        };
        let mut hosts = headers.get_all(header::HOST).iter();
        match (hosts.next(), hosts.next()) {
            (Some(host), None) if listed(&self.hosts, host) => {}
            _ => return Err(Denial::Host),
        }
        if !headers
            .get_all(header::ORIGIN)
            .iter()
            .all(|origin| listed(&self.origins, origin))
        {
            return Err(Denial::Origin);
        }
        match &self.token {
            None => Ok(()),
            Some(token) if presented(headers).is_some_and(|p| secrets_match(token, p)) => Ok(()),
            Some(_) => Err(Denial::Token),
        }
    }
}
