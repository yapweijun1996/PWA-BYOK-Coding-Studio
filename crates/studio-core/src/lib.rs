//! studio-core: pure functions over strings. No network, no storage, no keys.
//! The JS side owns all I/O and passes file contents in; this crate only computes.
//! The boundary is JSON-in / JSON-out so errors never panic across the WASM edge.

pub mod context;
mod diff;
mod retry;
pub mod session;

use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

// Hashing is intentionally NOT here: crypto.subtle.digest measured 5-10x faster than WASM SHA-256.

/// Line diff. Output JSON: {"added","removed","unchanged","unified","error"?}.
/// `context` = lines of context around each hunk in the unified text.
#[wasm_bindgen]
pub fn diff_lines(old: &str, new: &str, context: usize) -> String {
    diff::diff_lines_json(old, new, context)
}

/// Validate a session log (JSON array of events). Output: {"ok":true,"count","nextSeq"} or {"ok":false,"code","message","seq"?}.
#[wasm_bindgen]
pub fn session_validate(events_json: &str) -> String {
    session::validate_json(events_json)
}

/// Validate, then derive model history, turns, orphan tool calls and pending approvals.
#[wasm_bindgen]
pub fn session_derive(events_json: &str) -> String {
    session::derive_json(events_json)
}

/// Validate, then return the events that close an interrupted session: {"ok":true,"append":[...]}.
#[wasm_bindgen]
pub fn session_repair(events_json: &str, now_ms: f64) -> String {
    session::repair_json(events_json, now_ms)
}

/// Decide what to do about context pressure: {"ok":true,"action":"none"|"prune"|"compact",...}. Params are JSON (see context.rs).
#[wasm_bindgen]
pub fn session_plan(events_json: &str, params_json: &str) -> String {
    context::plan_json(events_json, params_json)
}

/// Decide whether to retry a failed model request: {"ok":true,"retry":bool,"delayMs":n,"reason":"..."}.
#[wasm_bindgen]
pub fn retry_decision(params_json: &str) -> String {
    retry::retry_decision_json(params_json)
}

const MAX_LINE_CHARS: usize = 500;
const REGEX_SIZE_LIMIT: usize = 1 << 20; // 1 MiB compiled program, guards against pathological patterns

fn default_max_matches() -> usize {
    200
}

#[derive(Deserialize)]
struct FileIn {
    path: String,
    text: String,
}

#[derive(Deserialize)]
struct GrepInput {
    pattern: String,
    files: Vec<FileIn>,
    #[serde(default)]
    ignore_case: bool,
    /// Treat `pattern` as plain text instead of a regex.
    #[serde(default)]
    literal: bool,
    #[serde(default = "default_max_matches")]
    max_matches: usize,
}

#[derive(Serialize, Debug, PartialEq)]
struct Match {
    path: String,
    /// 1-based line number.
    line: usize,
    /// 1-based column, counted in characters.
    column: usize,
    text: String,
}

#[derive(Serialize, Default)]
struct GrepOutput {
    matches: Vec<Match>,
    files_matched: usize,
    files_searched: usize,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn fail(msg: impl Into<String>) -> String {
    let out = GrepOutput { error: Some(msg.into()), ..Default::default() };
    serde_json::to_string(&out).unwrap_or_else(|_| r#"{"error":"serialize failed"}"#.to_string())
}

fn clip(line: &str) -> String {
    if line.chars().count() <= MAX_LINE_CHARS {
        line.to_string()
    } else {
        let mut s: String = line.chars().take(MAX_LINE_CHARS).collect();
        s.push('…');
        s
    }
}

/// Core implementation, kept free of wasm types so it can be unit-tested natively.
pub fn grep_impl(input: &str) -> String {
    let req: GrepInput = match serde_json::from_str(input) {
        Ok(r) => r,
        Err(e) => return fail(format!("invalid input: {e}")),
    };
    if req.pattern.is_empty() {
        return fail("pattern is empty");
    }
    let source = if req.literal { regex::escape(&req.pattern) } else { req.pattern.clone() };
    let re = match RegexBuilder::new(&source)
        .case_insensitive(req.ignore_case)
        .size_limit(REGEX_SIZE_LIMIT)
        .build()
    {
        Ok(re) => re,
        Err(e) => return fail(format!("invalid pattern: {e}")),
    };

    let mut out = GrepOutput { files_searched: req.files.len(), ..Default::default() };
    'files: for f in &req.files {
        let mut hit_in_file = false;
        for (i, line) in f.text.lines().enumerate() {
            if let Some(m) = re.find(line) {
                if out.matches.len() >= req.max_matches {
                    out.truncated = true;
                    break 'files;
                }
                hit_in_file = true;
                out.matches.push(Match {
                    path: f.path.clone(),
                    line: i + 1,
                    column: line[..m.start()].chars().count() + 1,
                    text: clip(line),
                });
            }
        }
        if hit_in_file {
            out.files_matched += 1;
        }
    }
    serde_json::to_string(&out).unwrap_or_else(|_| fail("serialize failed"))
}

/// Search file contents line by line.
/// Input JSON:  {"pattern": "...", "files": [{"path": "a.js", "text": "..."}], "ignore_case"?: bool, "literal"?: bool, "max_matches"?: number}
/// Output JSON: {"matches": [{"path","line","column","text"}], "files_matched", "files_searched", "truncated", "error"?}
#[wasm_bindgen]
pub fn grep(input: &str) -> String {
    grep_impl(input)
}

/// Crate version, so the UI can show which engine build is loaded.
#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn run(v: Value) -> Value {
        serde_json::from_str(&grep_impl(&v.to_string())).unwrap()
    }

    #[test]
    fn finds_matches_with_line_and_column() {
        let r = run(json!({"pattern": "fn \\w+", "files": [{"path": "a.rs", "text": "x\n  fn main() {}\n"}]}));
        assert_eq!(r["matches"][0]["line"], 2);
        assert_eq!(r["matches"][0]["column"], 3);
        assert_eq!(r["files_matched"], 1);
    }

    #[test]
    fn column_counts_chars_not_bytes() {
        let r = run(json!({"pattern": "b", "files": [{"path": "u.txt", "text": "ééb"}]}));
        assert_eq!(r["matches"][0]["column"], 3);
    }

    #[test]
    fn literal_mode_escapes_regex_chars() {
        let r = run(json!({"pattern": "a.b(", "literal": true, "files": [{"path": "f", "text": "a.b(\naxb("}]}));
        assert_eq!(r["matches"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn ignore_case_works() {
        let r = run(json!({"pattern": "todo", "ignore_case": true, "files": [{"path": "f", "text": "TODO: x"}]}));
        assert_eq!(r["matches"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn truncates_at_max_matches() {
        let r = run(json!({"pattern": "a", "max_matches": 2, "files": [{"path": "f", "text": "a\na\na\na"}]}));
        assert_eq!(r["matches"].as_array().unwrap().len(), 2);
        assert_eq!(r["truncated"], true);
    }

    #[test]
    fn bad_pattern_returns_error_not_panic() {
        let r = run(json!({"pattern": "(", "files": []}));
        assert!(r["error"].as_str().unwrap().contains("invalid pattern"));
    }

    #[test]
    fn bad_json_returns_error_not_panic() {
        let r: Value = serde_json::from_str(&grep_impl("not json")).unwrap();
        assert!(r["error"].as_str().unwrap().contains("invalid input"));
    }

    #[test]
    fn empty_pattern_is_rejected() {
        let r = run(json!({"pattern": "", "files": []}));
        assert!(r["error"].is_string());
    }
}
