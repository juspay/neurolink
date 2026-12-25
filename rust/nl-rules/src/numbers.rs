//! Whole numbers as JavaScript holds them: IEEE doubles.

use serde_json::Value;

/// Whether a double holds `n` exactly.
pub(crate) fn exact(n: i128) -> bool {
    n as f64 as i128 == n
}

/// Whether `value` holds a whole number a double would round.
pub(crate) fn holds_inexact(value: &Value) -> bool {
    match value {
        Value::Number(n) => n
            .as_u64()
            .map(i128::from)
            .or_else(|| n.as_i64().map(i128::from))
            .is_some_and(|n| !exact(n)),
        Value::Array(items) => items.iter().any(holds_inexact),
        Value::Object(fields) => fields.values().any(holds_inexact),
        _ => false,
    }
}

/// Whether the digits of a whole number are the digits of a double.
fn double_writes(digits: &str) -> bool {
    // Under 16 digits is under 2^53.
    digits.len() < 16
        || digits
            .parse::<f64>()
            .is_ok_and(|n| format!("{n:.0}") == digits)
}

/// Whether the JSON `text` writes a whole number a double would round, however
/// large. It reads the text: past `u64` a parsed number is a double already.
/// `text` has to be JSON.
pub(crate) fn writes_inexact(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut at = 0;
    while let Some(&byte) = bytes.get(at) {
        at += 1;
        if byte == b'"' {
            while let Some(&byte) = bytes.get(at) {
                at += if byte == b'\\' { 2 } else { 1 };
                if byte == b'"' {
                    break;
                }
            }
        } else if byte == b'-' || byte.is_ascii_digit() {
            let from = at - 1;
            while bytes
                .get(at)
                .is_some_and(|b| b.is_ascii_digit() || b".eE+-".contains(b))
            {
                at += 1;
            }
            // A fraction or an exponent is a double to both sides.
            let number = &text[from..at];
            if !number.contains(['.', 'e', 'E']) && !double_writes(number.trim_start_matches('-')) {
                return true;
            }
        }
    }
    false
}
