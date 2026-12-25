//! Retry-after headers and the decision to try a chat request again.

use indexmap::IndexMap;

use crate::classify::ProviderFailure;
use crate::error::RulesError;

/// Attempts after the first one.
pub const MAX_PROVIDER_RETRIES: u32 = 2;
const BASE_DELAY_MS: u64 = 1_000;
const NO_HINT_FLOOR_MS: u64 = 10_000;
const MAX_RETRY_AFTER_MS: u64 = 60_000;

/// What to do after a failed attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetryDecision {
    /// Wait this long, then try again.
    Retry { delay_ms: u64 },
    /// Give the error to the caller.
    Surface,
}

/// The decision after attempt number `attempt` (0 for the first) failed.
pub fn retry_decision(
    failure: &ProviderFailure,
    attempt: u32,
    now_ms: i64,
) -> Result<RetryDecision, RulesError> {
    let quota = failure.body_error_type().as_deref() == Some("insufficient_quota");
    // An abort first: whatever status a wrapper gave it, it is not tried again.
    let retryable =
        !failure.wraps_abort() && !quota && failure.status.is_some_and(|s| s == 429 || s >= 500);
    if !retryable || attempt >= MAX_PROVIDER_RETRIES {
        return Ok(RetryDecision::Surface);
    }
    Ok(
        match parse_retry_after_ms(&failure.response_headers, now_ms)? {
            Some(hint) if hint > MAX_RETRY_AFTER_MS => RetryDecision::Surface,
            Some(delay_ms) => RetryDecision::Retry { delay_ms },
            None => RetryDecision::Retry {
                delay_ms: (BASE_DELAY_MS << attempt).max(NO_HINT_FLOOR_MS),
            },
        },
    )
}

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// `Math.round`: halves go up, and adding 0.5 first would round the sum.
pub(crate) fn js_round(value: f64) -> f64 {
    let below = value.floor();
    if value - below >= 0.5 {
        below + 1.0
    } else {
        below
    }
}

fn whole_ms(value: f64) -> Option<u64> {
    let rounded = js_round(value);
    (0.0..=MAX_SAFE_INTEGER)
        .contains(&rounded)
        .then_some(rounded as u64)
}

fn number_length(text: &str) -> Option<usize> {
    let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
    let whole = digits(text);
    if whole == 0 {
        return None;
    }
    let fraction = text[whole..]
        .strip_prefix('.')
        .map(digits)
        .filter(|&n| n > 0);
    Some(whole + fraction.map_or(0, |n| n + 1))
}

fn plain_number(text: &str) -> Option<f64> {
    (number_length(text) == Some(text.len()))
        .then(|| text.parse().ok())
        .flatten()
}

/// `6m0s`, `30s`, `1h30m`, `500ms`.
fn duration_ms(text: &str) -> Option<u64> {
    let mut rest = text;
    let mut total = 0.0;
    if rest.is_empty() {
        return None;
    }
    while !rest.is_empty() {
        let length = number_length(rest)?;
        let value: f64 = rest[..length].parse().ok()?;
        rest = &rest[length..];
        // Multiplied one factor at a time, as TypeScript rounds each step.
        let (unit, factors): (&str, &[f64]) = [
            ("ms", &[] as &[f64]),
            ("s", &[1000.0]),
            ("m", &[60.0, 1000.0]),
            ("h", &[3600.0, 1000.0]),
        ]
        .into_iter()
        .find(|(unit, _)| {
            rest.get(..unit.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(unit))
        })?;
        total += factors.iter().fold(value, |total, factor| total * factor);
        rest = &rest[unit.len()..];
    }
    whole_ms(total)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let of_era = year - era * 400;
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let of_era_days = of_era * 365 + of_era / 4 - of_era / 100 + of_year;
    era * 146_097 + of_era_days - 719_468
}

fn month_number(name: &str) -> Option<i64> {
    let months = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let index = months.iter().position(|m| m.eq_ignore_ascii_case(name))?;
    Some(index as i64 + 1)
}

/// A field of exactly `width` digits.
fn digits(text: &str, width: usize) -> Option<i64> {
    (text.len() == width && text.bytes().all(|b| b.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Only dates that exist, from 1970 on, are read.
fn unix_ms(date: (i64, i64, i64), time: (i64, i64, i64), offset_minutes: i64) -> Option<i64> {
    let ((year, month, day), (hour, minute, second)) = (date, time);
    let valid = (1970..=9999).contains(&year)
        && (1..=12).contains(&month)
        && (1..=days_in_month(year, month)).contains(&day)
        && hour < 24
        && minute < 60
        && second < 60;
    valid.then(|| {
        let days = days_from_civil(year, month, day);
        (days * 86_400 + hour * 3_600 + minute * 60 + second - offset_minutes * 60) * 1_000
    })
}

/// `12:00` or `12:00:00`.
fn clock(text: &str) -> Option<(i64, i64, i64)> {
    let mut parts = text.split(':');
    let hour = digits(parts.next()?, 2)?;
    let minute = digits(parts.next()?, 2)?;
    let second = parts.next().map_or(Some(0), |part| digits(part, 2))?;
    parts.next().is_none().then_some((hour, minute, second))
}

/// `Sun, 18 Oct 2026 12:00:00 GMT`.
fn http_date(text: &str) -> Option<i64> {
    let (weekday, rest) = text.split_once(", ")?;
    if !["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].contains(&weekday) {
        return None;
    }
    let parts: Vec<&str> = rest.split(' ').collect();
    let [day, month, year, time, "GMT"] = parts[..] else {
        return None;
    };
    if time.len() != 8 {
        return None;
    }
    unix_ms(
        (digits(year, 4)?, month_number(month)?, digits(day, 2)?),
        clock(time)?,
        0,
    )
}

/// `2026-10-18T12:00:00Z`, with up to three decimals or a `+05:30` offset.
fn iso_date(text: &str) -> Option<i64> {
    let (date, rest) = text.split_once('T')?;
    let mut parts = date.split('-');
    let date = (
        digits(parts.next()?, 4)?,
        digits(parts.next()?, 2)?,
        digits(parts.next()?, 2)?,
    );
    if parts.next().is_some() {
        return None;
    }
    let (time, offset) = if let Some(time) = rest.strip_suffix('Z') {
        (time, 0)
    } else {
        let at = rest.rfind(['+', '-'])?;
        let (hours, minutes) = rest[at + 1..].split_once(':')?;
        let (hours, minutes) = (digits(hours, 2)?, digits(minutes, 2)?);
        if hours >= 24 || minutes >= 60 {
            return None;
        }
        let sign = if rest[at..].starts_with('-') { -1 } else { 1 };
        (&rest[..at], sign * (hours * 60 + minutes))
    };
    let (time, millis) = match time.split_once('.') {
        None => (time, 0),
        Some((time, fraction)) => {
            let width = fraction.len();
            if time.len() != 8 || !(1..=3).contains(&width) {
                return None;
            }
            (
                time,
                digits(fraction, width)? * 10_i64.pow(3 - width as u32),
            )
        }
    };
    Some(unix_ms(date, clock(time)?, offset)? + millis)
}

fn until(time_ms: i64, now_ms: i64) -> Option<u64> {
    whole_ms(time_ms.saturating_sub(now_ms).max(0) as f64)
}

/// A value that is not a plain number: a date, a duration, or nothing. Other
/// text with digits may still be a date to JavaScript's `Date.parse`, so it is
/// refused.
fn dated_or_duration(text: &str, now_ms: i64) -> Result<Option<u64>, RulesError> {
    if let Some(time) = http_date(text).or_else(|| iso_date(text)) {
        return Ok(until(time, now_ms));
    }
    match duration_ms(text) {
        Some(delay) => Ok(Some(delay)),
        None if !text.bytes().any(|b| b.is_ascii_digit()) => Ok(None),
        None => Err(RulesError::UnparsedHint(text.to_string())),
    }
}

fn retry_after_value(value: &str, now_ms: i64) -> Result<Option<u64>, RulesError> {
    let text = crate::connection::js_trim(value);
    match plain_number(text) {
        Some(seconds) => Ok(whole_ms(seconds * 1_000.0)),
        None => dated_or_duration(text, now_ms),
    }
}

fn reset_value(value: &str, now_ms: i64) -> Result<Option<u64>, RulesError> {
    let text = crate::connection::js_trim(value);
    let Some(number) = plain_number(text) else {
        return dated_or_duration(text, now_ms);
    };
    if number < 1e9 {
        return Ok(whole_ms(number * 1_000.0));
    }
    let at = if number > 1e12 {
        number
    } else {
        number * 1_000.0
    };
    Ok(whole_ms((at - now_ms as f64).max(0.0)))
}

/// The wait a reply asks for, from `Retry-After` and `X-RateLimit-*`.
pub fn parse_retry_after_ms(
    headers: &IndexMap<String, String>,
    now_ms: i64,
) -> Result<Option<u64>, RulesError> {
    let header = |wanted: &str| {
        // TypeScript reads the first name that matches in any case.
        headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(wanted))
            .map(|(_, value)| value.clone())
    };
    if let Some(value) = header("retry-after") {
        if let Some(delay) = retry_after_value(&value, now_ms)? {
            return Ok(Some(delay));
        }
    }
    if let Some(value) = header("x-ratelimit-reset") {
        if let Some(delay) = reset_value(&value, now_ms)? {
            return Ok(Some(delay));
        }
    }
    Ok((header("x-ratelimit-remaining").as_deref() == Some("0")).then_some(1_000))
}
