//! Loading refuses what it does not understand. Uses files written into a
//! temporary folder.

use std::path::Path;

use nl_rules::{Rules, RulesError};

/// A copy of the repository's provider files, in `root`.
fn copy_providers(root: &Path) {
    let from = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/lib/providers");
    for folder in ["catalog", "catalog/chat", "rules"] {
        std::fs::create_dir_all(root.join(folder)).expect("create folder");
        for entry in std::fs::read_dir(from.join(folder)).expect("read folder") {
            let entry = entry.expect("entry");
            if entry.path().extension().is_some_and(|e| e == "json") {
                let to = root.join(folder).join(entry.file_name());
                std::fs::copy(entry.path(), to).expect("copy");
            }
        }
    }
}

fn write(root: &Path, file: &str, text: &str) {
    for folder in ["catalog/chat", "rules"] {
        std::fs::create_dir_all(root.join(folder)).expect("create folder");
    }
    std::fs::write(root.join(file), text).expect("write file");
}

fn failure(file: &str, text: &str) -> String {
    let dir = tempfile::tempdir().expect("temporary folder");
    write(dir.path(), file, text);
    Rules::load_dir(dir.path())
        .expect_err("loading must fail")
        .to_string()
}

#[test]
fn an_unknown_field_names_the_file_and_the_field() {
    let message = failure(
        "rules/openai.json",
        r#"{"id":"openai","errors":{"rules":[{"class":"network","surprise":1}]}}"#,
    );
    assert!(message.starts_with("rules/openai.json: "), "{message}");
    assert!(message.contains("errors.rules[0]"), "{message}");
    assert!(message.contains("surprise"), "{message}");
}

#[test]
fn an_unknown_quirk_value_is_refused() {
    let message = failure(
        "catalog/x.json",
        r#"{"id":"x","displayName":"X","aliases":[],"wire":{},"models":{"default":"m","catalog":{}},
            "quirks":{"maxTokensField":"other"},
            "setup":{"url":"u","apiKeyFormat":null,"billingPolicy":"free-tier","instructions":[]},"evidence":{}}"#,
    );
    assert!(message.contains("quirks.maxTokensField"), "{message}");
}

#[test]
fn a_pattern_that_cannot_be_translated_is_refused() {
    let message = failure(
        "rules/openai.json",
        r#"{"id":"openai","errors":{"rules":[{"class":"network","pattern":"\\p{L}"}]}}"#,
    );
    assert!(message.contains("is not supported"), "{message}");
}

#[test]
fn an_unknown_provider_is_an_error() {
    let dir = tempfile::tempdir().expect("temporary folder");
    copy_providers(dir.path());
    let rules = Rules::load_dir(dir.path()).expect("load");
    let error = rules.timeouts("nope", false).expect_err("unknown provider");
    assert!(matches!(error, RulesError::Unknown(_)), "{error}");
}

#[test]
fn an_empty_or_incomplete_folder_fails() {
    let dir = tempfile::tempdir().expect("temporary folder");
    for folder in ["catalog/chat", "rules"] {
        std::fs::create_dir_all(dir.path().join(folder)).expect("create folder");
    }
    let empty = Rules::load_dir(dir.path()).expect_err("empty folder");
    assert!(empty.to_string().contains("is missing"), "{empty}");

    for file in ["rules/descriptors.json", "catalog/chat/openai.json"] {
        let dir = tempfile::tempdir().expect("temporary folder");
        copy_providers(dir.path());
        std::fs::remove_file(dir.path().join(file)).expect("remove the copy");
        let error = Rules::load_dir(dir.path()).expect_err("missing file");
        assert_eq!(error.to_string(), format!("{file}: file is missing"));
    }
}

#[test]
fn an_unknown_field_in_a_decide_block_fails() {
    for (file, from, to, path) in [
        (
            "catalog/xor.json",
            "\"dialect\"",
            "\"surprise\": 1, \"dialect\"",
            "decide",
        ),
        (
            "rules/descriptors.json",
            "\"historyHook\"",
            "\"surprise\": 1, \"historyHook\"",
            "native",
        ),
        (
            "rules/descriptors.json",
            "\"maxStateTokens\"",
            "\"surprise\": 1, \"maxStateTokens\"",
            "decisionLimits",
        ),
    ] {
        let dir = tempfile::tempdir().expect("temporary folder");
        copy_providers(dir.path());
        let copy = dir.path().join(file);
        let text = std::fs::read_to_string(&copy).expect("read the copy");
        assert!(text.contains(from), "{file} {from}");
        std::fs::write(&copy, text.replacen(from, to, 1)).expect("write the copy");
        let error = Rules::load_dir(dir.path())
            .expect_err("unknown field")
            .to_string();
        assert!(
            error.contains(path) && error.contains("surprise"),
            "{error}"
        );
    }
}

#[cfg(feature = "embed")]
#[test]
fn embedded_files_load() {
    let rules = Rules::embedded().expect("embedded files");
    assert!(rules.resolve("groq").is_some());
}

#[test]
fn a_long_message_still_matches() {
    // A pattern that backtracks takes less text than a linear one.
    let filler = "a model of the word ".repeat(20_000);
    let short = "a model of the word ".repeat(1_000);
    for (source, tail) in [
        (r"\bquota\b", "quota"),
        (r"\berror\b\D{0,12}\b5\d\d\b", "error 503"),
        (r"(?=.*billing)(?=.*quota)", "billing quota"),
        (r"model.{0,120}\bnot found\b", "model x not found"),
    ] {
        let regex = nl_rules::JsRegex::new(source, true).expect("compile");
        let filler = if source.contains("(?=") {
            &short
        } else {
            &filler
        };
        assert_eq!(
            regex.is_match(&format!("{filler}{tail}")),
            Ok(true),
            "{source}"
        );
    }
}

#[test]
fn a_search_past_the_limit_is_an_error() {
    let regex =
        nl_rules::JsRegex::with_backtrack_limit(r"^(?=a)(?:a|a)*b", false, 1_000).expect("compile");
    let found = regex.is_match(&"a".repeat(40));
    assert!(
        matches!(found, Err(RulesError::PatternLimit(_))),
        "{found:?}"
    );
}

#[test]
fn a_doubtful_retry_hint_is_refused() {
    let header = |value: &str| {
        [("retry-after".to_string(), value.to_string())]
            .into_iter()
            .collect()
    };
    for value in ["-1", "1.", "Sunday, 18-Oct-26 12:00:00 GMT", "in 5"] {
        let parsed = nl_rules::parse_retry_after_ms(&header(value), 0);
        assert!(
            matches!(parsed, Err(RulesError::UnparsedHint(_))),
            "{value}"
        );
    }
    assert_eq!(nl_rules::parse_retry_after_ms(&header("soon"), 0), Ok(None));
    assert_eq!(
        nl_rules::parse_retry_after_ms(&header("2s"), 0),
        Ok(Some(2_000))
    );
}

#[test]
fn text_too_long_for_a_backtracking_pattern_is_refused() {
    let regex = nl_rules::JsRegex::new(r"(?=.*a)(?=.*b)", false).expect("compile");
    let found = regex.is_match(&"c".repeat(40_000));
    assert!(
        matches!(found, Err(RulesError::Unsupported(_))),
        "{found:?}"
    );
}

#[test]
fn an_error_body_typescript_throws_on_is_refused() {
    let read = |items: &str| {
        let body = format!(r#"{{"error":{{"message":{items}}}}}"#);
        nl_rules::ProviderFailure::from_http(400, [], &body)
    };
    for items in [
        "[null]",
        r#"[{"msg":5}]"#,
        r#"[{"msg":"a"},null]"#,
        r#"[{"msg":1e400}]"#,
    ] {
        assert!(
            matches!(read(items), Err(RulesError::Unsupported(_))),
            "{items}"
        );
    }
    for items in ["[5]", "[1e400]", r#"["a"]"#, r#"[{"msg":null}]"#] {
        assert!(read(items).is_ok(), "{items}");
    }
}

#[test]
fn a_doubled_suffix_does_not_replace_a_file() {
    let dir = tempfile::tempdir().expect("temporary folder");
    copy_providers(dir.path());
    write(dir.path(), "rules/openai.json.json", r#"{"id":"openai"}"#);
    let message = Rules::load_dir(dir.path())
        .expect_err("loading must fail")
        .to_string();
    assert!(message.starts_with("rules/openai.json.json: "), "{message}");
}

#[test]
fn an_unknown_field_of_a_probe_record_is_refused() {
    let message = failure(
        "catalog/x.json",
        r#"{"id":"x","displayName":"X","aliases":[],"wire":{},"models":{"default":"m","catalog":{}},
            "setup":{"url":"u","apiKeyFormat":null,"billingPolicy":"free-tier","instructions":[]},
            "evidence":{"rosterVerified":{"date":"2026-01-01","surprise":1}}}"#,
    );
    assert!(message.contains("evidence.rosterVerified"), "{message}");
    assert!(message.contains("surprise"), "{message}");
}

/// Each text field the TypeScript schema limits to a set of strings.
#[test]
fn a_value_outside_a_closed_set_is_refused() {
    let dir = tempfile::tempdir().expect("temporary folder");
    copy_providers(dir.path());
    let changes = [
        (
            "descriptors",
            r#""toolSupport": "native""#,
            r#""toolSupport": "bogus""#,
        ),
        (
            "descriptors",
            r#""healthCheck": "env-only""#,
            r#""healthCheck": "bogus""#,
        ),
        (
            "descriptors",
            r#""wire": "openai-chat""#,
            r#""wire": "bogus""#,
        ),
        (
            "descriptors",
            r#""generate": "stream""#,
            r#""generate": "bogus""#,
        ),
        (
            "descriptors",
            r#""liveStatusCheck": false"#,
            r#""liveStatusCheck": true"#,
        ),
        ("descriptors", r#""canonicalLimitLookup""#, r#""bogusList""#),
        ("credentials", r#": "aws""#, r#": "bogus""#),
        (
            "recovery",
            r#""action": "schemalessJson""#,
            r#""action": "bogus""#,
        ),
    ];
    for (file, from, to) in changes {
        let path = dir.path().join(format!("rules/{file}.json"));
        let original = std::fs::read_to_string(&path).expect("read");
        assert!(original.contains(from), "{file}: {from}");
        std::fs::write(&path, original.replacen(from, to, 1)).expect("write");
        let error = Rules::load_dir(dir.path()).expect_err(to).to_string();
        assert!(
            error.starts_with(&format!("rules/{file}.json: ")),
            "{error}"
        );
        std::fs::write(&path, original).expect("restore");
    }
    Rules::load_dir(dir.path()).expect("the restored copy loads");
}

#[test]
fn a_whole_number_javascript_cannot_hold_is_refused() {
    let message = failure(
        "rules/openai.json",
        r#"{"id":"openai","outputTokenCeilings":{"rules":[],"default":9007199254740993}}"#,
    );
    assert!(message.contains("JavaScript cannot hold"), "{message}");
    // Past `u64` too, in a field of any type. The text decides: the same value
    // written as a double, or as text, is JavaScript's own.
    let ceilings = |default: &str, rule: &str| {
        format!(
            r#"{{"id":"openai","outputTokenCeilings":{{"rules":[{rule}],"default":{default}}}}}"#
        )
    };
    let tool = |value: &str| {
        format!(
            r#"{{"id":"openai","toolChoices":{{"t":{{"modes":{{}},"acceptStrings":true,
                "acceptModeObjects":true,"tool":{value},"toolRequiresName":true,"fallback":null}}}}}}"#
        )
    };
    for number in [
        "18446744073709551617",
        "-18446744073709551617",
        "100000000000000000000000000000000001",
    ] {
        let message = failure("rules/openai.json", &tool(number));
        assert!(message.contains("JavaScript cannot hold"), "{message}");
    }
    for number in [
        "18446744073709551616",
        "-9223372036854775808",
        "1e19",
        "9007199254740993.0",
        r#""18446744073709551617 \" 9007199254740993""#,
    ] {
        let dir = tempfile::tempdir().expect("temporary folder");
        copy_providers(dir.path());
        write(
            dir.path(),
            "rules/extra.json",
            &tool(number).replace("openai", "extra"),
        );
        Rules::load_dir(dir.path()).expect(number);
    }
    assert!(
        failure("rules/openai.json", &ceilings("18446744073709551617", "")).contains("default")
    );
    let dir = tempfile::tempdir().expect("temporary folder");
    copy_providers(dir.path());
    let rules = Rules::load_dir(dir.path()).expect("load");
    let asked = |n| rules.safe_max_tokens("unlisted-provider", Some("plain"), Some(n));
    assert_eq!(
        asked(9_007_199_254_740_992),
        Ok(Some(9_007_199_254_740_992))
    );
    let refused = asked(9_007_199_254_740_993);
    assert!(
        matches!(refused, Err(RulesError::Unsupported(_))),
        "{refused:?}"
    );
    let request = nl_rules::ChatRequest {
        model: "m".into(),
        seed: Some(9_007_199_254_740_993),
        ..nl_rules::ChatRequest::default()
    };
    let body = rules.chat_body("groq", &request);
    assert!(matches!(body, Err(RulesError::Unsupported(_))), "{body:?}");
}

#[test]
fn an_aborted_call_is_not_retried_or_classified() {
    let dir = tempfile::tempdir().expect("temporary folder");
    copy_providers(dir.path());
    let rules = Rules::load_dir(dir.path()).expect("load");
    let failure = nl_rules::ProviderFailure {
        status: Some(500),
        error_name: Some("AbortError".into()),
        ..nl_rules::ProviderFailure::default()
    };
    assert_eq!(
        nl_rules::retry_decision(&failure, 0, 0),
        Ok(nl_rules::RetryDecision::Surface)
    );
    let classified = rules.classify_with_rules_file("openai", &failure, "m", &[], 0);
    assert!(
        matches!(classified, Err(RulesError::Unsupported(_))),
        "{classified:?}"
    );
}

#[cfg(feature = "embed")]
#[test]
fn tools_that_need_the_responses_api_are_refused() {
    let rules = Rules::embedded().expect("rules");
    let request = |model: &str, tools: bool| nl_rules::ChatRequest {
        model: model.into(),
        messages: vec![serde_json::json!({ "role": "user", "content": "hello" })],
        tools: tools.then(|| {
            vec![serde_json::json!({
                "type": "function",
                "function": { "name": "lookup", "parameters": { "type": "object" } }
            })]
        }),
        wire_schemas: true,
        ..Default::default()
    };
    for model in ["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra"] {
        let refused = rules.chat_body("openai", &request(model, true));
        assert!(
            matches!(&refused, Err(RulesError::Unsupported(what)) if what.contains("Responses API")),
            "{model}: {refused:?}"
        );
        assert!(rules.chat_body("openai", &request(model, false)).is_ok());
    }
    assert!(rules.chat_body("openai", &request("gpt-5.4", true)).is_ok());
}
