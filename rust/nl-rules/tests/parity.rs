//! Compares the crate with answers the TypeScript code gave.
//!
//! `cargo test` compares the recorded sample, `tests/sample.json`. To compare
//! the full set from `parity/generate.ts`:
//!
//! `NL_RULES_PARITY=<output.json> cargo test --release -- --nocapture`
//!
//! A `NL_RULES_PARITY` that is empty, unreadable or holds no answer fails.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use nl_rules::{
    parse_retry_after_ms, redact_quoted_url_secrets, redact_url_for_error, redact_url_secrets,
    retry_decision, ChatRequest, ConnectionRequest, Credentials, JsRegex, ProviderFailure,
    RetryDecision, Rules, RulesError, ToolChoiceForm,
};
use serde_json::{json, Map, Value};

/// The number of operations `answer` knows.
const OPERATIONS: usize = 28;

fn providers_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/lib/providers")
}

enum Answer {
    Value(Value),
    Refused(RulesError),
}

fn text(value: &Value) -> Option<&str> {
    value.as_str()
}

fn owned(value: &Value) -> Option<String> {
    value.as_str().map(str::to_string)
}

fn string_map(value: &Value) -> BTreeMap<String, String> {
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| Some((k.clone(), owned(v)?)))
        .collect()
}

fn connection_request(args: &Value) -> ConnectionRequest {
    let credentials = &args["credentials"];
    ConnectionRequest {
        credentials: Credentials {
            api_key: owned(&credentials["apiKey"]),
            base_url: owned(&credentials["baseURL"]),
            account_id: owned(&credentials["accountId"]),
        },
        model: owned(&args["model"]),
        env: string_map(&args["env"]),
    }
}

/// The crate takes a token limit as a whole number, so a caller cannot hand it
/// a negative one, `NaN` or text: those count as refused.
fn token_count(value: &Value) -> Result<(), RulesError> {
    if value.is_null() || value.is_u64() {
        return Ok(());
    }
    Err(RulesError::Unsupported(
        "a token limit that is not a whole number".into(),
    ))
}

fn chat_request(request: &Value) -> ChatRequest {
    let list = |name: &str| request[name].as_array().cloned();
    let number = |name: &str| request[name].as_f64();
    ChatRequest {
        model: owned(&request["model"]).unwrap_or_default(),
        messages: list("messages").unwrap_or_default(),
        max_tokens: request["maxTokens"].as_u64(),
        temperature: number("temperature"),
        top_p: number("topP"),
        presence_penalty: number("presencePenalty"),
        frequency_penalty: number("frequencyPenalty"),
        seed: request["seed"].as_i64(),
        stop: list("stop")
            .unwrap_or_default()
            .iter()
            .filter_map(owned)
            .collect(),
        tools: list("tools"),
        tool_choice: Some(request["toolChoice"].clone()).filter(|v| !v.is_null()),
        response_format: Some(request["responseFormat"].clone()).filter(|v| !v.is_null()),
        stream: request["stream"] == true,
        wire_schemas: request["wireSchemas"] == true,
        max_tokens_resolved: request["maxTokensResolved"] == true,
        model_resolved: request["modelResolved"] == true,
    }
}

fn failure(value: &Value) -> Result<ProviderFailure, RulesError> {
    if value["kind"] == "http" {
        // A list of pairs keeps a repeated header.
        let headers: Vec<(String, String)> = match value["headers"].as_array() {
            Some(pairs) => pairs
                .iter()
                .filter_map(|p| Some((owned(&p[0])?, owned(&p[1])?)))
                .collect(),
            None => string_map(&value["headers"]).into_iter().collect(),
        };
        return ProviderFailure::from_http(
            value["status"].as_u64().unwrap_or(0) as u16,
            headers.iter().map(|(k, v)| (k.as_str(), v.as_str())),
            text(&value["body"]).unwrap_or(""),
        );
    }
    Ok(ProviderFailure {
        message: owned(&value["message"]).unwrap_or_default(),
        status: value["status"].as_u64().map(|s| s as u16),
        response_body: owned(&value["body"]),
        cause_message: owned(&value["causeMessage"]),
        cause_name: owned(&value["causeName"]),
        error_name: owned(&value["errorName"]),
        error_code: owned(&value["errorCode"]),
        timed_out: value["timedOut"] == true,
        ..ProviderFailure::default()
    })
}

fn answer(rules: &Rules, op: &str, args: &Value, now: i64) -> Result<Value, RulesError> {
    let id = text(&args["id"]).unwrap_or("");
    let provider = text(&args["provider"]).unwrap_or("");
    let model = text(&args["model"]).unwrap_or("");
    Ok(match op {
        "provider" => {
            let p = rules
                .resolve(text(&args["name"]).unwrap_or(""))
                .ok_or_else(|| RulesError::Unknown("provider".into()))?;
            json!({
                "name": p.name, "aliases": p.aliases, "credentialsKey": p.credentials_key,
                "defaultModel": p.default_model, "toolSupport": p.tool_support,
                "apiKeyEnv": p.api_key_env, "apiKeyFallbackEnvs": p.api_key_fallback_envs,
                "baseUrlEnv": p.base_url_env, "modelEnv": p.model_env,
                "extraRequiredEnv": p.extra_required_env, "setupUrl": p.setup_url,
            })
        }
        "resolve" => json!(rules
            .resolve(text(&args["name"]).unwrap_or(""))
            .map(|p| p.name.clone())),
        "connect" => {
            let c = rules.connect(provider, &connection_request(args))?;
            let url = c.chat_completions_url();
            json!({
                "baseUrl": c.base_url, "apiKey": c.api_key, "model": c.model,
                "fallbackModelName": c.fallback_model_name, "headers": c.headers, "url": url,
            })
        }
        "body" => {
            token_count(&args["request"]["maxTokens"])?;
            rules.chat_body(provider, &chat_request(&args["request"]))?
        }
        "alias" => json!(rules.model_alias(provider, model)),
        // `stream()` analytics keeps the reason as the wire sent it, so only the
        // counts are a lookup here; "finish" cases compare the table.
        "reply" => {
            let usage = rules.chat_usage(&args["usage"])?.map_or_else(
                || json!({ "input": 0, "output": 0, "total": 0 }),
                |usage| json!(usage.token_usage()),
            );
            json!({ "finish": args["finish"], "usage": usage })
        }
        "classify" => {
            let connection = &args["connection"];
            let resolved = rules.connect(
                text(&connection["provider"]).unwrap_or(""),
                &connection_request(connection),
            )?;
            let e = rules.classify_error(&resolved, &failure(&args["failure"])?, now)?;
            json!({
                "class": e.class, "message": e.message, "status": e.status,
                "retryAfterMs": e.retry_after_ms?,
            })
        }
        "rulesClassify" => {
            let vars: Vec<(&'static str, String)> = ["model", "baseURL", "fallbackModel"]
                .into_iter()
                .map(|name| (name, owned(&args["vars"][name]).unwrap_or_default()))
                .collect();
            let mut failed = failure(&args["failure"])?;
            failed.error_name = Some("Error".into());
            match rules.classify_with_rules_file(id, &failed, model, &vars, now) {
                Ok(e) => json!({ "class": e.class, "message": e.message }),
                Err(RulesError::Hook(_)) => json!({ "hook": true }),
                Err(error) => return Err(error),
            }
        }
        "retry" => {
            let mut reply = args.clone();
            if reply["kind"].is_null() {
                reply["kind"] = "http".into();
            }
            let failed = failure(&reply)?;
            let mut waits = Vec::new();
            while let RetryDecision::Retry { delay_ms } =
                retry_decision(&failed, waits.len() as u32, now)?
            {
                waits.push(delay_ms);
            }
            json!(waits)
        }
        "retryAfter" => {
            let headers = string_map(&args["headers"]).into_iter().collect();
            json!(parse_retry_after_ms(&headers, now)?)
        }
        "profileTimeout" => {
            json!(rules.profile_timeout_ms(provider, &string_map(&args["env"])))
        }
        "retryPolicy" => {
            let p = rules.retry_policy(provider)?;
            json!({
                "maxAttempts": p.max_attempts, "baseDelay": p.base_delay,
                "maxDelay": p.max_delay, "multiplier": p.multiplier,
            })
        }
        "finish" => json!(rules.finish_reason(
            id,
            text(&args["table"]).unwrap_or(""),
            text(&args["raw"]),
            args["cap"] == true,
        )?),
        "toolChoice" => {
            let form = match text(&args["mode"]) {
                Some(mode) => ToolChoiceForm::Mode(mode),
                None => ToolChoiceForm::Tool(text(&args["tool"]).unwrap_or("")),
            };
            json!(rules.tool_choice(id, text(&args["table"]).unwrap_or(""), form)?)
        }
        "toolName" => {
            let names = rules.tool_names(id)?;
            let name = text(&args["name"]).unwrap_or("");
            let clean = names.sanitize(name);
            let keep = args["maxLength"].as_u64().unwrap_or(0).saturating_sub(2);
            let head: String = clean.chars().take(keep as usize).collect();
            let taken = [clean.clone(), format!("{head}_2")];
            let unique = names.unique(&clean, |n| taken.iter().any(|t| t == n))?;
            json!({ "valid": names.is_valid(name), "sanitized": clean, "unique": unique })
        }
        "uniqueName" => {
            let taken: Vec<&str> = args["taken"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(text)
                .collect();
            let base = text(&args["base"]).unwrap_or("");
            json!(rules.tool_names(id)?.unique(base, |n| taken.contains(&n))?)
        }
        "usageCounts" => {
            let dialect = text(&args["dialect"]).unwrap_or("");
            let (a, b, c) = rules.usage_counts(id, dialect, &args["source"])?;
            json!([a, b, c])
        }
        "usage" => json!(rules.extract_token_usage(&args["source"])?),
        "sampling" => {
            let (temperature, top_p) =
                rules.sampling_params(provider, model, Some(0.5), Some(0.9))?;
            let mut out = Map::new();
            temperature.map(|v| out.insert("temperature".into(), v.into()));
            top_p.map(|v| out.insert("topP".into(), v.into()));
            out.into()
        }
        "restricted" => json!(rules.has_restricted_output_limit(model)?),
        "claudeCeiling" => json!(rules.claude_output_ceiling(model)?),
        "families" => {
            let mut found = Vec::new();
            for family in args["families"].as_array().into_iter().flatten() {
                if rules.in_family(text(family).unwrap_or(""), model)? {
                    found.push(family.clone());
                }
            }
            found.into()
        }
        "safeMaxTokens" => {
            token_count(&args["requested"])?;
            json!(rules.safe_max_tokens(
                provider,
                text(&args["model"]),
                args["requested"].as_u64(),
            )?)
        }
        "catalogCeiling" => json!(args["models"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|m| rules.catalog_output_ceiling(provider, text(m).unwrap_or("")))
            .collect::<Vec<_>>()),
        "providerTokenLimit" => {
            json!(rules.provider_token_limit(provider, text(&args["model"]))?)
        }
        "contextWindows" => {
            json!(rules.context_window_table(text(&args["key"]).unwrap_or("")))
        }
        "redact" => {
            let source = text(&args["text"]).unwrap_or("");
            json!({
                "secrets": redact_url_secrets(source),
                "forError": redact_url_for_error(source),
                "quoted": redact_quoted_url_secrets(source, text(&args["quoted"]).unwrap_or("")),
            })
        }
        "pattern" => {
            let source = text(&args["source"]).unwrap_or("");
            let regex = JsRegex::new(source, args["ignoreCase"] == true).map_err(|error| {
                if error.contains("Basic Multilingual Plane") {
                    RulesError::Unsupported("a pattern naming such a character".into())
                } else {
                    RulesError::Refused(error)
                }
            })?;
            args["inputs"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|input| regex.is_match(text(input).unwrap_or("")).map(Value::from))
                .collect::<Result<Vec<_>, _>>()?
                .into()
        }
        _ => return Err(RulesError::Unknown(format!("operation {op}"))),
    })
}

/// The units of a recorded string that is not well-formed.
fn utf16_units(value: &serde_json::Map<String, Value>) -> Option<Vec<u16>> {
    let units = value.get("$utf16")?.as_array()?;
    units
        .iter()
        .map(|unit| unit.as_u64().and_then(|u| u16::try_from(u).ok()))
        .collect()
}

fn holds_half_a_pair(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(holds_half_a_pair),
        Value::Object(fields) => {
            fields.contains_key("$utf16") || fields.values().any(holds_half_a_pair)
        }
        _ => false,
    }
}

/// Equal as JSON, with numbers by value. A field that is `null` is not one that
/// is absent.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        // A JavaScript number is a double, so a whole number of the crate's
        // that no double holds is not TypeScript's, however close.
        (Value::Number(a), Value::Number(b)) => {
            let whole = a.as_i64().map(i128::from);
            let whole = whole.or_else(|| a.as_u64().map(i128::from));
            whole.is_none_or(|n| n as f64 as i128 == n) && a.as_f64() == b.as_f64()
        }
        // Text with half a surrogate pair, sent in a body or cut by TypeScript.
        // Rust holds that half as U+FFFD; `compare` counts these answers apart.
        (Value::String(a), Value::Object(b)) => {
            utf16_units(b).is_some_and(|units| *a == String::from_utf16_lossy(&units))
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| same(v, w)))
        }
        _ => a == b,
    }
}

fn unknown_operation(error: &RulesError) -> bool {
    matches!(error, RulesError::Unknown(what) if what.starts_with("operation "))
}

#[derive(Default)]
struct Report {
    total: usize,
    equal: BTreeMap<String, usize>,
    refused: BTreeMap<String, usize>,
    different: BTreeMap<String, Vec<String>>,
    /// Equal answers where Rust holds U+FFFD for half a surrogate pair.
    half_pairs: usize,
}

impl Report {
    fn differences(&self) -> usize {
        self.different.values().map(Vec::len).sum()
    }
}

fn compare(rules: &Rules, expected: &Value) -> Report {
    let now = expected["now"].as_i64().unwrap_or(0);
    let mut report = Report::default();
    for case in expected["cases"].as_array().into_iter().flatten() {
        let op = text(&case["op"]).unwrap_or("").to_string();
        let args = &case["args"];
        let wanted = &case["expected"];
        report.total += 1;
        let got = match answer(rules, &op, args, now) {
            Ok(value) => Answer::Value(value),
            Err(error) => Answer::Refused(error),
        };
        match got {
            Answer::Value(value) if same(&value, wanted) => {
                report.half_pairs += usize::from(holds_half_a_pair(wanted));
                *report.equal.entry(op).or_default() += 1;
            }
            // Both sides refuse: the wording of the refusal is not compared. An
            // operation `answer` does not know was never asked of the crate.
            Answer::Refused(ref error)
                if wanted.get("threw").is_some() && !unknown_operation(error) =>
            {
                *report.equal.entry(op).or_default() += 1;
            }
            Answer::Refused(
                error @ (RulesError::Hook(_)
                | RulesError::TypeScriptData(_)
                | RulesError::Rewrite(_)
                | RulesError::UnparsedHint(_)
                | RulesError::Unsupported(_)),
            ) => {
                // Grouped by reason, without the name or value refused.
                let reason = match error {
                    RulesError::UnparsedHint(_) => "unparsed retry hint".to_string(),
                    RulesError::Unsupported(what) if what.starts_with("usage") => {
                        "usage count of another type".to_string()
                    }
                    other => other.to_string(),
                };
                *report.refused.entry(format!("{op}: {reason}")).or_default() += 1;
            }
            other => {
                let got = match other {
                    Answer::Value(value) => value.to_string(),
                    Answer::Refused(error) => format!("error: {error}"),
                };
                let line = format!("args {args}\n    typescript {wanted}\n    rust       {got}");
                report.different.entry(op).or_default().push(line);
            }
        }
    }
    report
}

/// The number of patterns, and those whose inputs never matched or always did.
fn pattern_coverage(expected: &Value) -> (usize, Vec<String>) {
    let mut total = 0;
    let mut one_sided = Vec::new();
    for case in expected["cases"].as_array().into_iter().flatten() {
        if case["op"] != "pattern" {
            continue;
        }
        total += 1;
        let answers = case["expected"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        if !answers.iter().any(|a| *a == true) || !answers.iter().any(|a| *a == false) {
            one_sided.push(case["args"]["source"].to_string());
        }
    }
    (total, one_sided)
}

/// The full set when `NL_RULES_PARITY` names it, else the recorded sample.
fn expected() -> Value {
    let path = match std::env::var_os("NL_RULES_PARITY") {
        Some(path) => PathBuf::from(path),
        None => Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/sample.json"),
    };
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("read answers from {path:?}: {error}"));
    let expected: Value = serde_json::from_str(&text).expect("parse the expected answers");
    assert!(
        expected["cases"].as_array().is_some_and(|c| !c.is_empty()),
        "no answers in {path:?}"
    );
    expected
}

#[test]
fn crate_matches_typescript() {
    let rules = Rules::load_dir(providers_dir()).expect("load the provider files");
    let report = compare(&rules, &expected());
    println!("compared: {}", report.total);
    println!("equal by operation: {:?}", report.equal);
    println!("equal: {}", report.equal.values().sum::<usize>());
    println!("refused: {}", report.refused.values().sum::<usize>());
    for (reason, count) in &report.refused {
        println!("  {count:6}  {reason}");
    }
    println!(
        "of the equal, with half a pair as U+FFFD: {}",
        report.half_pairs
    );
    println!("differences: {}", report.differences());
    for (op, lines) in &report.different {
        println!("== {op}: {}", lines.len());
        for line in lines.iter().take(6) {
            println!("  {line}");
        }
    }
    let (patterns, one_sided) = pattern_coverage(&expected());
    println!("patterns: {patterns}, without both a match and a non-match: {one_sided:?}");
    assert!(report.total > 0, "no cases");
    assert_eq!(report.differences(), 0);
    assert!(!report.equal.is_empty(), "nothing was equal");
}

/// Changes one rule in a temporary copy of the files: the comparison must fail.
#[test]
fn a_changed_rule_is_reported() {
    let copy = tempfile::tempdir().expect("temporary folder");
    for folder in ["catalog", "catalog/chat", "rules"] {
        let target = copy.path().join(folder);
        std::fs::create_dir_all(&target).expect("create folder");
        for entry in std::fs::read_dir(providers_dir().join(folder)).expect("list folder") {
            let path = entry.expect("entry").path();
            if path.extension().is_some_and(|e| e == "json") {
                let name = path.file_name().expect("file name");
                std::fs::copy(&path, target.join(name)).expect("copy file");
            }
        }
    }
    let file = copy.path().join("rules/openai-chat.json");
    let original = std::fs::read_to_string(&file).expect("read the copy");
    let changed = original.replacen(
        "\"stopSequences\": \"stop\"",
        "\"stopSequences\": \"halt\"",
        1,
    );
    assert_ne!(original, changed, "the rule to change was not found");
    std::fs::write(&file, changed).expect("write the copy");

    let rules = Rules::load_dir(copy.path()).expect("load the changed copy");
    let mut expected = expected();
    if let Some(cases) = expected["cases"].as_array_mut() {
        cases.retain(|case| case["op"] == "body");
    }
    let report = compare(&rules, &expected);
    println!(
        "differences with one rule changed: {}",
        report.differences()
    );
    assert!(report.different.contains_key("body"));
}

/// Every operation and every provider is in the recorded sample.
#[test]
fn the_sample_covers_every_operation_and_provider() {
    let rules = Rules::load_dir(providers_dir()).expect("load the provider files");
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/sample.json");
    let text = std::fs::read_to_string(path).expect("read the sample");
    let sample: Value = serde_json::from_str(&text).expect("parse the sample");
    let cases = sample["cases"].as_array().expect("cases");
    let ops: std::collections::BTreeSet<&str> =
        cases.iter().filter_map(|c| c["op"].as_str()).collect();
    assert_eq!(ops.len(), OPERATIONS, "{ops:?}");
    for provider in rules.providers() {
        assert!(
            cases
                .iter()
                .any(|c| c["op"] == "provider" && c["args"]["name"] == provider.name.as_str()),
            "no case for {}",
            provider.name
        );
    }
}

#[test]
fn what_typescript_would_rewrite_is_refused() {
    let rules = Rules::load_dir(providers_dir()).expect("load the provider files");
    let request = |body: Value| rules.chat_body("groq", &chat_request(&body));
    let tools = request(json!({ "model": "m", "tools": [{ "type": "function" }] }));
    assert_eq!(tools, Err(RulesError::Rewrite("normalizeWireToolSchema")));
    let schema = request(json!({ "model": "m", "responseFormat": { "type": "json_schema" } }));
    assert_eq!(schema, Err(RulesError::Rewrite("v3ResponseFormatToOpenAI")));
    assert!(request(json!({ "model": "m", "tools": [] })).is_ok());
}

#[test]
fn an_alias_is_sent_as_its_model() {
    let rules = Rules::load_dir(providers_dir()).expect("load the provider files");
    let sent = |model: &str, model_resolved: bool| {
        let request = ChatRequest {
            model: model.into(),
            model_resolved,
            ..ChatRequest::default()
        };
        rules.chat_body("openai", &request).expect("a body")["model"].clone()
    };
    assert_eq!(sent("gpt4o", false), "gpt-4o");
    assert_eq!(sent("gpt4o", true), "gpt4o");
    // Another provider's alias is left alone.
    assert_eq!(rules.model_alias("groq", "gpt4o"), None);
}

/// A named alias is rewritten; the same name from the environment is not.
#[test]
fn only_a_named_model_is_read_as_an_alias() {
    let rules = Rules::load_dir(providers_dir()).expect("load the provider files");
    let connect = |model: Option<&str>, variable: &str| {
        let request = ConnectionRequest {
            model: model.map(str::to_string),
            env: [("OLLAMA_MODEL".to_string(), variable.to_string())].into(),
            ..ConnectionRequest::default()
        };
        rules.connect("ollama", &request).expect("connect").model
    };
    assert_eq!(connect(Some("local"), ""), "llama3.2:latest");
    assert_eq!(connect(None, "local"), "local");
}

#[test]
fn a_bedrock_id_that_code_would_reduce_is_refused() {
    let rules = Rules::load_dir(providers_dir()).expect("load the provider files");
    let refused = rules.safe_max_tokens("bedrock", Some("us.amazon.nova-pro-v1:0"), None);
    assert!(
        matches!(refused, Err(RulesError::TypeScriptData(_))),
        "{refused:?}"
    );
}

#[test]
fn a_blank_model_name_is_no_name() {
    let rules = Rules::load_dir(providers_dir()).expect("load the provider files");
    for blank in [" ", "\t\n", "\u{a0}", "\u{feff}"] {
        let request = ConnectionRequest {
            model: Some(blank.into()),
            credentials: Credentials {
                api_key: Some("sk-test-not-real".into()),
                ..Credentials::default()
            },
            ..ConnectionRequest::default()
        };
        assert_eq!(rules.connect("groq", &request).expect("connect").model, "");
        let body = rules.chat_body("groq", &chat_request(&json!({ "model": blank })));
        assert!(
            matches!(body, Err(RulesError::Unsupported(_))),
            "{blank:?}: {body:?}"
        );
    }
    // JavaScript's `trim()` leaves this one, so it is a name.
    let body = rules.chat_body("groq", &chat_request(&json!({ "model": "\u{85}" })));
    assert!(body.is_ok(), "{body:?}");
}

#[test]
fn a_sampling_flag_held_in_typescript_is_refused() {
    let rules = Rules::load_dir(providers_dir()).expect("load the provider files");
    let refused = rules.sampling_params("openai", "gpt-6.3-astra", Some(0.5), None);
    assert!(
        matches!(refused, Err(RulesError::TypeScriptData(_))),
        "{refused:?}"
    );
}

/// A lenient comparison could hide a difference.
#[test]
fn the_comparison_is_strict() {
    assert!(!same(&json!({ "a": 1 }), &json!({ "a": 1, "tools": null })));
    assert!(!same(&json!({ "a": 1, "tools": null }), &json!({ "a": 1 })));
    let rules = Rules::load_dir(providers_dir()).expect("load the provider files");
    let unknown = json!({ "cases": [
        { "op": "newOperation", "args": {}, "expected": { "threw": "x" } },
    ] });
    assert_eq!(compare(&rules, &unknown).differences(), 1);
}

/// How many answers of the recorded sample are refused, by operation. Refusing
/// more or fewer is a change to review, so either fails.
const REFUSED_IN_SAMPLE: &[(&str, usize)] = &[
    ("body", 22),
    ("classify", 2),
    ("claudeCeiling", 4),
    ("connect", 1),
    ("pattern", 5),
    ("providerTokenLimit", 29),
    ("reply", 21),
    ("restricted", 4),
    ("retry", 6),
    ("retryAfter", 3),
    ("safeMaxTokens", 35),
    ("sampling", 5),
    ("uniqueName", 4),
    ("usageCounts", 11),
];

#[test]
fn the_sample_is_refused_exactly_as_recorded() {
    let rules = Rules::load_dir(providers_dir()).expect("load the provider files");
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/sample.json");
    let text = std::fs::read_to_string(path).expect("read the sample");
    let report = compare(
        &rules,
        &serde_json::from_str(&text).expect("parse the sample"),
    );
    let mut refused: BTreeMap<&str, usize> = BTreeMap::new();
    for (reason, count) in &report.refused {
        let (op, _) = reason.split_once(':').expect("operation: reason");
        *refused.entry(op).or_default() += count;
    }
    assert_eq!(refused.into_iter().collect::<Vec<_>>(), REFUSED_IN_SAMPLE);
    assert_eq!(report.half_pairs, 1, "answers with half a pair as U+FFFD");
}
