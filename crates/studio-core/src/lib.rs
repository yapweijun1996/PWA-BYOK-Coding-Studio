//! studio-core: pure functions over strings. No network, no storage, no keys.
//! The JS side owns all I/O and passes file contents in; this crate only computes.
//! The boundary is JSON-in / JSON-out so errors never panic across the WASM edge.

pub mod context;
mod diff;
pub mod patch;
mod retry;
pub mod search;
pub mod session;

use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use std::cell::RefCell;

thread_local! {
    // The search index lives inside WASM memory only. WASM is single-threaded, so this
    // thread-local is per WASM instance; the host feeds files per workspace revision.
    static SEARCH_INDEX: RefCell<search::SearchIndex> = RefCell::new(search::SearchIndex::new());
}

fn borrow_error() -> String {
    r#"{"ok":false,"code":"BUSY","message":"search index is borrowed","revision":0}"#.to_string()
}

// Hashing is intentionally NOT here: crypto.subtle.digest measured 5-10x faster than WASM SHA-256.

/// Line diff. Output JSON: {"added","removed","unchanged","unified","error"?}.
/// `context` = lines of context around each hunk in the unified text.

pub fn diff_lines(old: &str, new: &str, context: usize) -> String {
    diff::diff_lines_json(old, new, context)
}

/// Validate a session log (JSON array of events). Output: {"ok":true,"count","nextSeq"} or {"ok":false,"code","message","seq"?}.

pub fn session_validate(events_json: &str) -> String {
    session::validate_json(events_json)
}

/// Validate, then derive model history, turns, orphan tool calls and pending approvals.

pub fn session_derive(events_json: &str) -> String {
    session::derive_json(events_json)
}

/// Validate, then return the events that close an interrupted session: {"ok":true,"append":[...]}.

pub fn session_repair(events_json: &str, now_ms: f64) -> String {
    session::repair_json(events_json, now_ms)
}

/// Decide what to do about context pressure: {"ok":true,"action":"none"|"prune"|"compact",...}. Params are JSON (see context.rs).

pub fn session_plan(events_json: &str, params_json: &str) -> String {
    context::plan_json(events_json, params_json)
}

/// Decide whether to retry a failed model request: {"ok":true,"retry":bool,"delayMs":n,"reason":"..."}.

pub fn retry_decision(params_json: &str) -> String {
    retry::retry_decision_json(params_json)
}

/// Parse, validate and dry-run a unified diff against in-memory files.
/// Input JSON: {"files": {"path": "text"} | [{"path","text"}], "patch": "..."}
/// Output: {"ok":true,"files":{...},"changes":[{"path","added","removed"}]} or {"ok":false,"code","message","path"?}.

pub fn patch_validate(input_json: &str) -> String {
    patch::validate_json(input_json)
}

/// Apply a unified diff to in-memory files. Same JSON shape as `patch_validate`; all-or-nothing.

pub fn patch_apply(input_json: &str) -> String {
    patch::apply_json(input_json)
}

/// Clear the in-WASM search index and reset its revision to 0.

pub fn search_index_reset() -> String {
    SEARCH_INDEX.with(|cell| match cell.try_borrow_mut() {
        Ok(mut index) => index.reset_json(),
        Err(_) => borrow_error(),
    })
}

/// Insert or update one indexed file: {"path","text","revision"?}. Rejects stale revisions.

pub fn search_index_put(input_json: &str) -> String {
    SEARCH_INDEX.with(|cell| match cell.try_borrow_mut() {
        Ok(mut index) => index.put_json(input_json),
        Err(_) => borrow_error(),
    })
}

/// Replace the indexed snapshot: {"files":{"path":"text"} | [{"path","text"}],"revision"?}.

pub fn search_index_replace_files(input_json: &str) -> String {
    SEARCH_INDEX.with(|cell| match cell.try_borrow_mut() {
        Ok(mut index) => index.replace_json(input_json),
        Err(_) => borrow_error(),
    })
}

/// Search the in-WASM index: {"pattern","ignore_case"?,"literal"?,"max_matches"?,"path_prefix"?,"path_contains"?}.

pub fn search_index_search(input_json: &str) -> String {
    SEARCH_INDEX.with(|cell| match cell.try_borrow() {
        Ok(index) => index.search_json(input_json),
        Err(_) => borrow_error(),
    })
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

pub fn grep(input: &str) -> String {
    grep_impl(input)
}

/// Crate version, so the UI can show which engine build is loaded.

pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[cfg(test)]
mod engine_export_tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn patch_exports_validate_and_apply() {
        let input = serde_json::json!({
            "files": {"a.txt": "old\n"},
            "patch": "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n"
        })
        .to_string();
        let applied: Value = serde_json::from_str(&patch_apply(&input)).unwrap();
        let validated: Value = serde_json::from_str(&patch_validate(&input)).unwrap();
        assert_eq!(applied["ok"], true);
        assert_eq!(applied["files"]["a.txt"], "new\n");
        assert_eq!(applied, validated);
    }

    #[test]
    fn search_index_exports_hold_thread_local_state() {
        let _: Value = serde_json::from_str(&search_index_reset()).unwrap();
        let put: Value = serde_json::from_str(
            &search_index_put(r#"{"path":"a.txt","text":"hello\n","revision":1}"#),
        )
        .unwrap();
        assert_eq!(put["ok"], true);
        let found: Value = serde_json::from_str(
            &search_index_search(r#"{"pattern":"hello"}"#),
        )
        .unwrap();
        assert_eq!(found["matches"].as_array().unwrap().len(), 1);
        let replaced: Value = serde_json::from_str(
            &search_index_replace_files(r#"{"files":{"b.txt":"world\n"},"revision":2}"#),
        )
        .unwrap();
        assert_eq!(replaced["revision"], 2);
        let stale: Value = serde_json::from_str(
            &search_index_replace_files(r#"{"files":{"c.txt":"stale\n"},"revision":1}"#),
        )
        .unwrap();
        assert_eq!(stale["code"], "STALE_REVISION");
        let found: Value = serde_json::from_str(&search_index_search(r#"{"pattern":"hello"}"#)).unwrap();
        assert_eq!(found["matches"].as_array().unwrap().len(), 0);
        let found: Value = serde_json::from_str(&search_index_search(r#"{"pattern":"world"}"#)).unwrap();
        assert_eq!(found["matches"].as_array().unwrap().len(), 1);
    }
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
