//! Text a file, header, body or model name controls is read in linear time:
//! eight times the input may take no more than about eight times as long.
//!
//! Run by hand, on a machine with cores to spare: these measure elapsed time,
//! which a loaded machine stretches.
//! `cargo test --locked --test growth -- --ignored`

use std::hint::black_box;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use nl_rules::{
    parse_retry_after_ms, redact_quoted_url_secrets, redact_url_for_error, redact_url_secrets,
    ChatRequest, JsRegex, ProviderFailure, Rules,
};

/// Linear work takes 8 times as long for 8 times the input, quadratic work 64.
const FACTOR: f64 = 8.0;
const ALLOWED: f64 = 24.0;
/// Below this a time is mostly noise. Quadratic work on the large input of any
/// case here takes well over `ALLOWED` times as long.
const MEASURABLE: f64 = 500e-6;

/// The tests of this file time themselves, so they run one after another.
fn alone() -> MutexGuard<'static, ()> {
    static ALONE: Mutex<()> = Mutex::new(());
    ALONE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The fastest of three runs.
fn seconds(run: &dyn Fn(&str), text: &str) -> f64 {
    (0..3)
        .map(|_| {
            let from = Instant::now();
            run(black_box(text));
            from.elapsed().as_secs_f64()
        })
        .fold(f64::MAX, f64::min)
}

/// Adds `name` to `slow` when it grows faster than linear. `text` makes an
/// input of about the number of bytes it is given.
fn check_made(
    slow: &mut Vec<String>,
    name: &str,
    size: usize,
    text: &dyn Fn(usize) -> String,
    run: &dyn Fn(&str),
) {
    let (small, large) = (text(size), text(size * FACTOR as usize));
    // Measured again when slow: a busy machine can stretch one measurement.
    let (mut before, mut after) = (f64::MAX, f64::MAX);
    for _ in 0..3 {
        before = before.min(seconds(run, &small));
        after = after.min(seconds(run, &large));
        if after / before.max(MEASURABLE) <= ALLOWED {
            return;
        }
    }
    slow.push(format!("{name}: {before:.6}s then {after:.6}s"));
}

/// `check_made` for one piece of text repeated.
fn check(slow: &mut Vec<String>, name: &str, piece: &str, size: usize, run: &dyn Fn(&str)) {
    let text = |bytes: usize| piece.repeat(bytes / piece.len());
    check_made(slow, &format!("{name} {piece:?}"), size, &text, run);
}

/// URLs that all differ, each with a password and a query to remove.
fn urls(bytes: usize, user: &str) -> String {
    (0..bytes / 32)
        .map(|i| format!("http://{user}:p@h{i:06}.example/?q "))
        .collect()
}

const TEXTS: &[&str] = &[
    "/",
    "//",
    "//a",
    "a://",
    "a",
    "a+.-",
    ":",
    "@",
    "?",
    "x ",
    "http://u@",
    "http://u:p@h.example/p?q=1 ",
    "(http://a@b.example)",
    "http://h.example/?q ",
    "a://[",
    "a://x:",
    "\"a://",
    "://@",
];

const AUTHORITIES: &[&str] = &[
    "@",
    ",a",
    ":1",
    "(",
    ")",
    "a.",
    "a@",
    "a:",
    ";k=",
    "|",
    "&",
    "'",
    "*",
    "]",
    "a,b@",
    "a(@",
    "é",
    "\u{1f600}",
    "\\",
    "{",
];

const PATTERN_PIECES: &[&str] = &[
    "{", "{1", "{1,", "a{", "{,", "{a", "}", "1", "a", "[a-z]", "a|", "\\{", "a{1}",
];

fn rules() -> Rules {
    let providers = concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/lib/providers");
    Rules::load_dir(providers).expect("load the provider files")
}

#[test]
#[ignore = "measures time; run by hand on an idle machine"]
fn a_pattern_is_read_in_linear_time() {
    let _alone = alone();
    let mut slow = Vec::new();
    let compile = |source: &str| {
        let _ = black_box(JsRegex::new(source, true));
    };
    for piece in PATTERN_PIECES {
        check(&mut slow, "pattern", piece, 8_000, &compile);
        let lookaround = |source: &str| compile(&format!("(?=x){source}"));
        check(&mut slow, "lookaround pattern", piece, 8_000, &lookaround);
    }
    for piece in ["{", "a", "a|", "[a-z]"] {
        let unterminated = |source: &str| compile(&format!("[{source}"));
        check(&mut slow, "class", piece, 8_000, &unterminated);
        let group = |source: &str| compile(&format!("(?<{source}"));
        check(&mut slow, "group name", piece, 8_000, &group);
    }
    assert!(slow.is_empty(), "{slow:#?}");
}

#[test]
#[ignore = "measures time; run by hand on an idle machine"]
fn a_message_is_redacted_in_linear_time() {
    let _alone = alone();
    let mut slow = Vec::new();
    let redact = |text: &str| {
        black_box(redact_url_secrets(text));
        black_box(redact_url_for_error(text));
        black_box(redact_quoted_url_secrets(text, text));
    };
    for piece in TEXTS {
        check(&mut slow, "text", piece, 4_000, &redact);
    }
    let quoted = |text: &str| {
        let other = text.replace("//u:", "//v:");
        black_box(redact_quoted_url_secrets(text, &other));
    };
    let made = |bytes| urls(bytes, "u");
    check_made(&mut slow, "many URLs, none quoted", 32_000, &made, &quoted);
    // A host of letters that all differ, which `url` encodes as one label.
    let host = |bytes: usize| {
        let letters = (0x4E00..).filter_map(char::from_u32).take(bytes / 3);
        format!("http://{}.example/", letters.collect::<String>())
    };
    check_made(&mut slow, "long host label", 6_000, &host, &redact);
    for piece in ["../", "a/", "./", "%2e/"] {
        let path = |rest: &str| redact(&format!("file:///{rest}"));
        check(&mut slow, "path", piece, 4_000, &path);
    }
    for piece in AUTHORITIES {
        for start in ["http://", "http://u:p", "http://u@h:", "http://h.example/"] {
            let after = |rest: &str| redact(&format!("{start}{rest}"));
            check(&mut slow, start, piece, 2_000, &after);
            let closed = |rest: &str| redact(&format!("{start}{rest}@h.example?q"));
            check(&mut slow, start, piece, 2_000, &closed);
        }
    }
    assert!(slow.is_empty(), "{slow:#?}");
}

#[test]
#[ignore = "measures time; run by hand on an idle machine"]
fn a_reply_is_read_in_linear_time() {
    let _alone = alone();
    let rules = rules();
    let mut slow = Vec::new();
    let body = |text: &str| {
        black_box(ProviderFailure::from_http(500, [], text).ok());
    };
    for piece in ["[", "{\"a\":", "1,", "\\u0041", "\"", " ", "9"] {
        check(&mut slow, "body", piece, 32_000, &body);
        let in_string = |text: &str| body(&format!("{{\"error\":{{\"message\":\"{text}"));
        check(&mut slow, "body string", piece, 32_000, &in_string);
        let in_array = |text: &str| body(&format!("[{text}0]"));
        check(&mut slow, "body array", piece, 32_000, &in_array);
    }
    let header = |text: &str| {
        let headers = [("retry-after".to_string(), text.to_string())]
            .into_iter()
            .collect();
        black_box(parse_retry_after_ms(&headers, 0).ok());
    };
    for piece in ["1", "1h", "1ms", "1.", " ", "a", ":", "-", "T", ", "] {
        check(&mut slow, "retry-after", piece, 8_000, &header);
    }
    let repeated = |text: &str| {
        let headers = text.split(',').map(|value| ("retry-after", value));
        black_box(ProviderFailure::from_http(429, headers, "").ok());
    };
    check(&mut slow, "repeated header", "1,", 8_000, &repeated);
    let classify = |text: &str| {
        let failure = ProviderFailure {
            message: format!("failed {text}"),
            status: Some(500),
            response_body: Some(text.to_string()),
            cause_message: Some(text.to_string()),
            ..ProviderFailure::default()
        };
        black_box(
            rules
                .classify_with_rules_file("openai", &failure, "m", &[], 0)
                .ok(),
        );
    };
    for piece in TEXTS {
        check(&mut slow, "classify", piece, 2_000, &classify);
    }
    assert!(slow.is_empty(), "{slow:#?}");
}

#[test]
#[ignore = "measures time; run by hand on an idle machine"]
fn a_name_is_read_in_linear_time() {
    let _alone = alone();
    let rules = rules();
    let names = rules.tool_names("openai-chat").expect("tool name rules");
    let mut slow = Vec::new();
    for piece in [
        "a",
        "a/",
        "a.",
        "-",
        "gpt-",
        "claude-",
        "é",
        "\u{1f600}",
        "\n",
    ] {
        let model = |name: &str| {
            black_box(rules.safe_max_tokens("openai", Some(name), Some(1)).ok());
            black_box(rules.provider_token_limit("bedrock", Some(name)).ok());
            black_box(
                rules
                    .sampling_params("openai", name, Some(1.0), Some(1.0))
                    .ok(),
            );
            black_box(rules.supports_tools("ollama", name).ok());
            black_box(rules.claude_output_ceiling(name).ok());
            let request = ChatRequest {
                model: name.to_string(),
                max_tokens: Some(1),
                ..ChatRequest::default()
            };
            black_box(rules.chat_body("openai", &request).ok());
        };
        check(&mut slow, "model", piece, 2_000, &model);
        let tool = |name: &str| {
            black_box(names.sanitize(name));
            black_box(names.unique(name, |taken| taken == name).ok());
        };
        check(&mut slow, "tool name", piece, 8_000, &tool);
        let resolve = |name: &str| {
            black_box(rules.resolve(name));
            black_box(rules.model_alias("openai", name));
        };
        check(&mut slow, "name", piece, 8_000, &resolve);
    }
    assert!(slow.is_empty(), "{slow:#?}");
}
