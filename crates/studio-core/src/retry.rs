//! Retry decision for a failed model request (docs/HARNESS-REFERENCE-PLAN.md Phase D, engine component E6).
//! Pure: it is given a failure code and how many retries were already made, and answers whether to retry and after how long.
//! Timers, the request itself and the user's Stop belong to the host.

use serde_json::{json, Value};

/// Retries allowed per failure code (before the caller's own `maxRetries` cap). Codes not listed are never retried.
fn code_cap(code: &str) -> u64 {
    match code {
        "RATE_LIMITED" | "SERVER_ERROR" => 3,
        "TIMEOUT" => 2,
        // A browser "failed to fetch" is usually a lasting condition (offline, blocked, CORS): try once.
        "NETWORK" => 1,
        // An empty answer is a model quirk: one more try, then show it.
        "EMPTY_RESPONSE" => 1,
        _ => 0,
    }
}

fn param_u64(p: &Value, key: &str, default: u64) -> u64 {
    p.get(key).and_then(Value::as_u64).unwrap_or(default)
}

/// `params`: code, attempt (retries already made), retryAfterMs (optional, from the provider), maxRetries (default 3),
/// baseDelayMs (default 1000), maxDelayMs (default 30000).
/// Result: {"ok":true,"retry":bool,"delayMs":n,"reason":"RETRY"|"NOT_RETRYABLE"|"RETRIES_EXHAUSTED"|"RETRY_AFTER_TOO_LONG"}.
pub fn retry_decision_json(params_json: &str) -> String {
    let p: Value = match serde_json::from_str(params_json) {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "code": "BAD_JSON", "message": format!("params are not valid JSON: {e}")}).to_string(),
    };
    let Some(code) = p.get("code").and_then(Value::as_str) else {
        return json!({"ok": false, "code": "BAD_JSON", "message": "params.code must be a string"}).to_string();
    };
    let attempt = param_u64(&p, "attempt", 0);
    let max_retries = param_u64(&p, "maxRetries", 3);
    let base = param_u64(&p, "baseDelayMs", 1000);
    let max_delay = param_u64(&p, "maxDelayMs", 30_000);
    let retry_after = p.get("retryAfterMs").and_then(Value::as_u64);

    let answer = |retry: bool, delay: u64, reason: &str| json!({"ok": true, "retry": retry, "delayMs": delay, "reason": reason}).to_string();

    let cap = code_cap(code).min(max_retries);
    if code_cap(code) == 0 {
        return answer(false, 0, "NOT_RETRYABLE");
    }
    if attempt >= cap {
        return answer(false, 0, "RETRIES_EXHAUSTED");
    }
    // A provider that asks for a long wait is respected, not shortened: past the cap we stop and say so.
    if let Some(ms) = retry_after {
        return if ms > max_delay { answer(false, 0, "RETRY_AFTER_TOO_LONG") } else { answer(true, ms, "RETRY") };
    }
    let delay = base.saturating_mul(1u64 << attempt.min(16)).min(max_delay);
    answer(true, delay, "RETRY")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decide(v: Value) -> Value {
        serde_json::from_str(&retry_decision_json(&v.to_string())).unwrap()
    }

    #[test]
    fn transient_failures_back_off_exponentially_then_stop() {
        let delays: Vec<u64> = (0..3).map(|a| decide(json!({"code": "SERVER_ERROR", "attempt": a}))["delayMs"].as_u64().unwrap()).collect();
        assert_eq!(delays, vec![1000, 2000, 4000]);
        let done = decide(json!({"code": "SERVER_ERROR", "attempt": 3}));
        assert_eq!(done["retry"], false);
        assert_eq!(done["reason"], "RETRIES_EXHAUSTED");
    }

    #[test]
    fn the_delay_is_capped() {
        let d = decide(json!({"code": "RATE_LIMITED", "attempt": 2, "baseDelayMs": 20000, "maxDelayMs": 30000}));
        assert_eq!(d["delayMs"], 30000);
    }

    #[test]
    fn a_provider_wait_replaces_the_backoff() {
        let d = decide(json!({"code": "RATE_LIMITED", "attempt": 0, "retryAfterMs": 7000}));
        assert_eq!((d["retry"].clone(), d["delayMs"].clone()), (json!(true), json!(7000)));
    }

    #[test]
    fn a_provider_wait_beyond_the_cap_is_not_waited_for() {
        let d = decide(json!({"code": "RATE_LIMITED", "attempt": 0, "retryAfterMs": 120000}));
        assert_eq!(d["retry"], false);
        assert_eq!(d["reason"], "RETRY_AFTER_TOO_LONG");
    }

    #[test]
    fn permanent_failures_and_overflow_are_never_retried_here() {
        for code in ["AUTH", "QUOTA", "BAD_REQUEST", "CONTEXT_WINDOW_EXCEEDED", "ABORTED", "UNKNOWN", "NOPE"] {
            let d = decide(json!({"code": code, "attempt": 0}));
            assert_eq!((d["retry"].clone(), d["reason"].clone()), (json!(false), json!("NOT_RETRYABLE")), "{code}");
        }
    }

    #[test]
    fn per_code_caps_and_the_callers_cap_both_apply() {
        assert_eq!(decide(json!({"code": "NETWORK", "attempt": 1}))["retry"], false);
        assert_eq!(decide(json!({"code": "EMPTY_RESPONSE", "attempt": 1}))["retry"], false);
        assert_eq!(decide(json!({"code": "TIMEOUT", "attempt": 1}))["retry"], true);
        assert_eq!(decide(json!({"code": "TIMEOUT", "attempt": 2}))["retry"], false);
        assert_eq!(decide(json!({"code": "SERVER_ERROR", "attempt": 1, "maxRetries": 1}))["retry"], false);
        assert_eq!(decide(json!({"code": "SERVER_ERROR", "attempt": 0, "maxRetries": 0}))["retry"], false);
    }

    #[test]
    fn bad_params_are_reported_not_panicked() {
        assert_eq!(serde_json::from_str::<Value>(&retry_decision_json("{")).unwrap()["ok"], false);
        assert_eq!(serde_json::from_str::<Value>(&retry_decision_json("{}")).unwrap()["ok"], false);
    }
}
