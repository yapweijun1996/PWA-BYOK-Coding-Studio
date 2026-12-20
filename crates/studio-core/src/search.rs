//! Deterministic in-memory workspace search index (engine component E5).
//!
//! The index stays entirely inside WASM memory: the host feeds workspace files once per
//! revision and receives only bounded match results, never file contents back. There is no
//! storage, network, key or permission logic here. WASM is single-threaded, so the thread-local
//! state in `lib.rs` is per WASM instance; reset it when a workspace is closed.
//!
//! Search semantics mirror `grep` in `lib.rs`: line-by-line first match, 1-based line,
//! 1-based character column, `ignore_case`, `literal` (regex-escaped), `max_matches`
//! (default 200), lines clipped to 500 characters with an ellipsis, and a 1 MiB compiled
//! regex program limit. Index queries also accept `path_prefix` and `path_contains`
//! filters (both optional, ANDed) and report indexed files that were skipped for size or
//! count limits.
//!
//! Revision handling: the index records the revision of the loaded workspace snapshot.
//! `put` and `replace_files` reject a revision older than the current one with
//! `STALE_REVISION` and leave the index unchanged. `replace_files` clears all prior files
//! and loads the supplied snapshot; `put` upserts one file. `reset` clears everything.

use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Same line clip as `grep`.
pub const MAX_LINE_CHARS: usize = 500;
/// Same compiled regex program limit as `grep`.
pub const REGEX_SIZE_LIMIT: usize = 1 << 20;
/// Default match cap, same as `grep`.
pub const DEFAULT_MAX_MATCHES: usize = 200;
/// Hard cap for the index API so one query cannot produce unbounded JSON.
pub const MAX_MATCHES_CAP: usize = 1000;
/// Largest single file accepted into the index.
pub const MAX_FILE_BYTES: usize = 4 * 1024 * 1024;
/// Largest total indexed text across all files.
pub const MAX_TOTAL_BYTES: usize = 32 * 1024 * 1024;
/// Maximum number of files held in the index.
pub const MAX_FILES: usize = 20_000;
/// Maximum path length accepted into the index.
pub const MAX_PATH_BYTES: usize = 4096;
/// Maximum number of skipped-file entries retained/reported.
const MAX_SKIPPED_ENTRIES: usize = 100;

fn default_max_matches() -> usize {
    DEFAULT_MAX_MATCHES
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Skipped {
    pub path: String,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StaleRevision {
    pub current: u64,
    pub requested: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StateSummary {
    pub revision: u64,
    pub files: usize,
    pub skipped: Vec<Skipped>,
}

#[derive(Deserialize, Debug, Clone)]
pub struct SearchQuery {
    pub pattern: String,
    #[serde(default)]
    pub ignore_case: bool,
    /// Treat `pattern` as plain text instead of a regex.
    #[serde(default)]
    pub literal: bool,
    #[serde(default = "default_max_matches")]
    pub max_matches: usize,
    /// Only search paths starting with this prefix.
    #[serde(default)]
    pub path_prefix: Option<String>,
    /// Only search paths containing this substring.
    #[serde(default)]
    pub path_contains: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct SearchMatch {
    pub path: String,
    /// 1-based line number.
    pub line: usize,
    /// 1-based column, counted in characters.
    pub column: usize,
    pub text: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq, Default)]
pub struct SearchOutput {
    pub matches: Vec<SearchMatch>,
    pub files_matched: usize,
    pub files_searched: usize,
    pub truncated: bool,
    pub revision: u64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<Skipped>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl SearchOutput {
    fn error(revision: u64, message: impl Into<String>) -> Self {
        SearchOutput {
            revision,
            error: Some(message.into()),
            ..Default::default()
        }
    }
}

#[derive(Deserialize)]
struct FileEntry {
    path: String,
    text: String,
}

/// Accept files as a path->text object or as a grep-style list.
#[derive(Deserialize)]
#[serde(untagged)]
enum FilesInput {
    Map(BTreeMap<String, String>),
    List(Vec<FileEntry>),
}

impl FilesInput {
    fn into_pairs(self) -> Vec<(String, String)> {
        match self {
            FilesInput::Map(m) => m.into_iter().collect(),
            FilesInput::List(list) => list.into_iter().map(|f| (f.path, f.text)).collect(),
        }
    }
}

#[derive(Deserialize)]
struct PutInput {
    path: String,
    text: String,
    #[serde(default)]
    revision: Option<u64>,
}

#[derive(Deserialize)]
struct ReplaceInput {
    files: FilesInput,
    #[serde(default)]
    revision: Option<u64>,
}

#[derive(Serialize)]
struct StateOutput {
    ok: bool,
    revision: u64,
    files: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    skipped: Vec<Skipped>,
}

#[derive(Serialize)]
struct StateFailure {
    ok: bool,
    code: &'static str,
    message: String,
    revision: u64,
}

#[derive(Debug)]
struct IndexedFile {
    lines: Vec<String>,
    bytes: usize,
}

/// In-memory search index. Deterministic: files are stored in a `BTreeMap` and every query
/// iterates paths in sorted order.
#[derive(Debug, Default)]
pub struct SearchIndex {
    files: BTreeMap<String, IndexedFile>,
    skipped: BTreeMap<String, String>,
    total_bytes: usize,
    revision: u64,
}

impl SearchIndex {
    pub fn new() -> Self {
        Self::default()
    }

    /// Clear all files, skipped entries and the revision (back to 0).
    pub fn reset(&mut self) {
        self.files.clear();
        self.skipped.clear();
        self.total_bytes = 0;
        self.revision = 0;
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn file_count(&self) -> usize {
        self.files.len()
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    fn record_skip(&mut self, path: String, reason: &str) {
        if self.skipped.len() >= MAX_SKIPPED_ENTRIES && !self.skipped.contains_key(&path) {
            return;
        }
        self.skipped.insert(path, reason.to_string());
    }

    /// Insert or update one file in the index, enforcing size limits. Returns whether the
    /// file was indexed. An existing entry is removed first, so an oversized update never
    /// leaves stale content searchable.
    pub fn put(&mut self, path: String, text: String) -> bool {
        if let Some(previous) = self.files.remove(&path) {
            self.total_bytes -= previous.bytes;
        }
        self.skipped.remove(&path);

        if path.is_empty() {
            self.record_skip(path, "empty path");
            return false;
        }
        if path.len() > MAX_PATH_BYTES {
            self.record_skip(path, "path too long");
            return false;
        }
        if text.len() > MAX_FILE_BYTES {
            self.record_skip(path, "file too large");
            return false;
        }
        if self.files.len() >= MAX_FILES {
            self.record_skip(path, "too many files");
            return false;
        }
        if self.total_bytes + text.len() > MAX_TOTAL_BYTES {
            self.record_skip(path, "index size limit");
            return false;
        }

        let bytes = text.len();
        let lines: Vec<String> = text.lines().map(str::to_string).collect();
        self.total_bytes += bytes;
        self.files.insert(path, IndexedFile { lines, bytes });
        true
    }

    /// Remove one file from the index.
    pub fn remove(&mut self, path: &str) {
        if let Some(previous) = self.files.remove(path) {
            self.total_bytes -= previous.bytes;
        }
        self.skipped.remove(path);
    }

    fn clear_files(&mut self) {
        self.files.clear();
        self.skipped.clear();
        self.total_bytes = 0;
    }

    fn skipped_snapshot(&self) -> Vec<Skipped> {
        self.skipped
            .iter()
            .take(MAX_SKIPPED_ENTRIES)
            .map(|(path, reason)| Skipped { path: path.clone(), reason: reason.clone() })
            .collect()
    }

    fn summary(&self) -> StateSummary {
        StateSummary {
            revision: self.revision,
            files: self.files.len(),
            skipped: self.skipped_snapshot(),
        }
    }

    /// Upsert one file at an optional revision. A revision older than the current one is
    /// rejected without mutating the index.
    pub fn put_at_revision(
        &mut self,
        path: String,
        text: String,
        revision: Option<u64>,
    ) -> Result<StateSummary, StaleRevision> {
        if let Some(requested) = revision {
            if requested < self.revision {
                return Err(StaleRevision { current: self.revision, requested });
            }
        }
        if let Some(requested) = revision {
            self.revision = requested;
        }
        self.put(path, text);
        Ok(self.summary())
    }

    /// Replace the entire index with a full workspace snapshot. Files are deduplicated and
    /// loaded in sorted path order so skipped-file decisions are deterministic. A revision
    /// older than the current one is rejected without mutating the index.
    pub fn replace_at_revision(
        &mut self,
        files: Vec<(String, String)>,
        revision: Option<u64>,
    ) -> Result<StateSummary, StaleRevision> {
        if let Some(requested) = revision {
            if requested < self.revision {
                return Err(StaleRevision { current: self.revision, requested });
            }
        }
        self.clear_files();
        if let Some(requested) = revision {
            self.revision = requested;
        }
        let mut deduped: BTreeMap<String, String> = BTreeMap::new();
        for (path, text) in files {
            deduped.insert(path, text);
        }
        for (path, text) in deduped {
            self.put(path, text);
        }
        Ok(self.summary())
    }

    /// Run a literal or regex query over the indexed files.
    pub fn search(&self, query: &SearchQuery) -> SearchOutput {
        let mut out = SearchOutput {
            revision: self.revision,
            skipped: self.skipped_snapshot(),
            ..Default::default()
        };
        if query.pattern.is_empty() {
            out.error = Some("pattern is empty".to_string());
            return out;
        }
        let source = if query.literal {
            regex::escape(&query.pattern)
        } else {
            query.pattern.clone()
        };
        let re = match RegexBuilder::new(&source)
            .case_insensitive(query.ignore_case)
            .size_limit(REGEX_SIZE_LIMIT)
            .build()
        {
            Ok(re) => re,
            Err(e) => {
                out.error = Some(format!("invalid pattern: {e}"));
                return out;
            }
        };

        let max_matches = query.max_matches.min(MAX_MATCHES_CAP);
        'files: for (path, file) in &self.files {
            if let Some(prefix) = query.path_prefix.as_deref() {
                if !path.starts_with(prefix) {
                    continue;
                }
            }
            if let Some(contains) = query.path_contains.as_deref() {
                if !path.contains(contains) {
                    continue;
                }
            }
            out.files_searched += 1;
            let mut hit_in_file = false;
            for (index, line) in file.lines.iter().enumerate() {
                if let Some(m) = re.find(line) {
                    if out.matches.len() >= max_matches {
                        out.truncated = true;
                        break 'files;
                    }
                    hit_in_file = true;
                    out.matches.push(SearchMatch {
                        path: path.clone(),
                        line: index + 1,
                        column: line[..m.start()].chars().count() + 1,
                        text: clip(line),
                    });
                }
            }
            if hit_in_file {
                out.files_matched += 1;
            }
        }
        out
    }

    fn state_output(&self) -> StateOutput {
        StateOutput {
            ok: true,
            revision: self.revision,
            files: self.files.len(),
            skipped: self.skipped_snapshot(),
        }
    }

    fn state_failure(&self, code: &'static str, message: impl Into<String>) -> String {
        serialize_state_failure(StateFailure {
            ok: false,
            code,
            message: message.into(),
            revision: self.revision,
        })
    }

    fn stale_failure(&self, stale: StaleRevision) -> String {
        self.state_failure(
            "STALE_REVISION",
            format!(
                "revision {} is older than indexed revision {}",
                stale.requested, stale.current
            ),
        )
    }

    /// Reset the index. Output: `{"ok":true,"revision":0,"files":0}`.
    pub fn reset_json(&mut self) -> String {
        self.reset();
        serialize_state(self.state_output())
    }

    /// Upsert one file. Input: `{"path":"a","text":"...","revision"?}`.
    /// Output: `{"ok":true,"revision","files","skipped"?}` or `{"ok":false,"code","message","revision"}`.
    pub fn put_json(&mut self, input_json: &str) -> String {
        let req: PutInput = match serde_json::from_str(input_json) {
            Ok(r) => r,
            Err(e) => return self.state_failure("BAD_JSON", format!("invalid input: {e}")),
        };
        match self.put_at_revision(req.path, req.text, req.revision) {
            Ok(_) => serialize_state(self.state_output()),
            Err(stale) => self.stale_failure(stale),
        }
    }

    /// Replace the whole snapshot. Input: `{"files":{"path":"text"} | [{"path","text"}],"revision"?}`.
    /// Output: same shape as [`put_json`].
    pub fn replace_json(&mut self, input_json: &str) -> String {
        let req: ReplaceInput = match serde_json::from_str(input_json) {
            Ok(r) => r,
            Err(e) => return self.state_failure("BAD_JSON", format!("invalid input: {e}")),
        };
        match self.replace_at_revision(req.files.into_pairs(), req.revision) {
            Ok(_) => serialize_state(self.state_output()),
            Err(stale) => self.stale_failure(stale),
        }
    }

    /// Search the index. Input: `{"pattern","ignore_case"?,"literal"?,"max_matches"?,"path_prefix"?,"path_contains"?}`.
    /// Output: `{"matches":[{"path","line","column","text"}],"files_matched","files_searched","truncated","revision","skipped"?,"error"?}`.
    pub fn search_json(&self, input_json: &str) -> String {
        let query: SearchQuery = match serde_json::from_str(input_json) {
            Ok(q) => q,
            Err(e) => {
                return serialize_search(&SearchOutput::error(
                    self.revision,
                    format!("invalid input: {e}"),
                ))
            }
        };
        serialize_search(&self.search(&query))
    }
}

fn clip(line: &str) -> String {
    if line.chars().count() <= MAX_LINE_CHARS {
        line.to_string()
    } else {
        let mut clipped: String = line.chars().take(MAX_LINE_CHARS).collect();
        clipped.push('…');
        clipped
    }
}

fn serialize_state(out: StateOutput) -> String {
    serde_json::to_string(&out)
        .unwrap_or_else(|_| r#"{"ok":false,"code":"BAD_JSON","message":"serialize failed","revision":0}"#.to_string())
}

fn serialize_state_failure(out: StateFailure) -> String {
    serde_json::to_string(&out)
        .unwrap_or_else(|_| r#"{"ok":false,"code":"BAD_JSON","message":"serialize failed","revision":0}"#.to_string())
}

fn serialize_search(out: &SearchOutput) -> String {
    serde_json::to_string(out)
        .unwrap_or_else(|_| r#"{"matches":[],"files_matched":0,"files_searched":0,"truncated":false,"revision":0,"error":"serialize failed"}"#.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn index_with(files: &[(&str, &str)]) -> SearchIndex {
        let mut index = SearchIndex::new();
        index.replace_at_revision(
            files.iter().map(|(p, t)| (p.to_string(), t.to_string())).collect(),
            Some(1),
        ).unwrap();
        index
    }

    fn query(pattern: &str) -> SearchQuery {
        serde_json::from_value(json!({"pattern": pattern})).unwrap()
    }

    #[test]
    fn builds_and_finds_literal_matches_with_line_and_column() {
        let index = index_with(&[("src/a.ts", "const x = 1;\n  function foo() {}\n")]);
        let out = index.search(&query(r"foo"));
        assert!(out.error.is_none());
        assert_eq!(out.revision, 1);
        assert_eq!(out.files_searched, 1);
        assert_eq!(out.files_matched, 1);
        assert_eq!(out.matches.len(), 1);
        let m = &out.matches[0];
        assert_eq!((m.path.as_str(), m.line, m.column), ("src/a.ts", 2, 12));
        assert_eq!(m.text, "  function foo() {}");
    }

    #[test]
    fn regex_literal_and_ignore_case() {
        let index = index_with(&[("f.txt", "TODO: x\na.b(\naxb(\n")]);

        let regex = index.search(&query(r"^\s*TODO"));
        assert_eq!(regex.matches.len(), 1);

        let literal_q: SearchQuery =
            serde_json::from_value(json!({"pattern": "a.b(", "literal": true})).unwrap();
        let literal = index.search(&literal_q);
        assert_eq!(literal.matches.len(), 1);
        assert_eq!(literal.matches[0].line, 2);

        let ci_q: SearchQuery =
            serde_json::from_value(json!({"pattern": "todo", "ignore_case": true})).unwrap();
        assert_eq!(index.search(&ci_q).matches.len(), 1);
        assert_eq!(index.search(&query("todo")).matches.len(), 0);
    }

    #[test]
    fn path_filters_limit_searched_files() {
        let index = index_with(&[
            ("src/a.ts", "hit\n"),
            ("src/lib/b.ts", "hit\n"),
            ("test/c.ts", "hit\n"),
        ]);
        let by_prefix: SearchQuery =
            serde_json::from_value(json!({"pattern": "hit", "path_prefix": "src/"})).unwrap();
        let out = index.search(&by_prefix);
        assert_eq!(out.files_searched, 2);
        assert_eq!(out.matches.len(), 2);
        assert!(out.matches.iter().all(|m| m.path.starts_with("src/")));

        let by_contains: SearchQuery =
            serde_json::from_value(json!({"pattern": "hit", "path_contains": "lib/"})).unwrap();
        let out = index.search(&by_contains);
        assert_eq!(out.files_searched, 1);
        assert_eq!(out.matches[0].path, "src/lib/b.ts");
    }

    #[test]
    fn unicode_columns_count_characters() {
        let index = index_with(&[("u.txt", "ééb\n")]);
        let out = index.search(&query("b"));
        assert_eq!(out.matches[0].column, 3);
        let out = index.search(&query("é"));
        assert_eq!(out.matches[0].column, 1);
    }

    #[test]
    fn truncates_at_max_matches() {
        let index = index_with(&[("f", "a\na\na\na\n")]);
        let q: SearchQuery =
            serde_json::from_value(json!({"pattern": "a", "max_matches": 2})).unwrap();
        let out = index.search(&q);
        assert_eq!(out.matches.len(), 2);
        assert!(out.truncated);
    }

    #[test]
    fn max_matches_clamped_to_hard_cap() {
        let mut text = String::new();
        for _ in 0..(MAX_MATCHES_CAP + 50) {
            text.push_str("a\n");
        }
        let index = index_with(&[("f", &text)]);
        let q: SearchQuery = serde_json::from_value(json!({"pattern": "a", "max_matches": 100000})).unwrap();
        let out = index.search(&q);
        assert_eq!(out.matches.len(), MAX_MATCHES_CAP);
        assert!(out.truncated);
    }

    #[test]
    fn clips_long_lines() {
        let long = "x".repeat(MAX_LINE_CHARS + 10);
        let index = index_with(&[("f", &long)]);
        let out = index.search(&query("x"));
        assert_eq!(out.matches[0].text.chars().count(), MAX_LINE_CHARS + 1);
        assert!(out.matches[0].text.ends_with('…'));
    }

    #[test]
    fn updates_and_removes_files() {
        let mut index = index_with(&[("a.txt", "old\n"), ("b.txt", "keep\n")]);
        let summary = index.put_at_revision("a.txt".into(), "new\n".into(), Some(2)).unwrap();
        assert_eq!(summary.files, 2);
        assert_eq!(index.search(&query("old")).matches.len(), 0);
        assert_eq!(index.search(&query("new")).matches.len(), 1);
        index.remove("a.txt");
        assert_eq!(index.file_count(), 1);
        assert_eq!(index.search(&query("new")).matches.len(), 0);
    }

    #[test]
    fn replacement_clears_previous_snapshot() {
        let mut index = index_with(&[("old.txt", "stale\n")]);
        let summary = index
            .replace_at_revision(vec![("new.txt".into(), "fresh\n".into())], Some(2))
            .unwrap();
        assert_eq!(summary.revision, 2);
        assert_eq!(summary.files, 1);
        assert_eq!(index.search(&query("stale")).matches.len(), 0);
        assert_eq!(index.search(&query("fresh")).matches.len(), 1);
    }

    #[test]
    fn stale_revision_put_and_replace_are_rejected_without_mutation() {
        let mut index = index_with(&[("keep.txt", "keep\n")]);
        let err = index
            .replace_at_revision(vec![("evil.txt".into(), "replace\n".into())], Some(0))
            .unwrap_err();
        assert_eq!(err, StaleRevision { current: 1, requested: 0 });
        let err = index
            .put_at_revision("evil.txt".into(), "put\n".into(), Some(0))
            .unwrap_err();
        assert_eq!(err, StaleRevision { current: 1, requested: 0 });
        assert_eq!(index.file_count(), 1);
        assert_eq!(index.revision(), 1);
        assert_eq!(index.search(&query("keep")).matches.len(), 1);
        assert_eq!(index.search(&query("evil")).matches.len(), 0);
    }

    #[test]
    fn invalid_regex_and_empty_pattern_report_error() {
        let index = index_with(&[("f", "x\n")]);
        let out = index.search(&query("("));
        assert!(out.error.as_deref().unwrap().contains("invalid pattern"));
        assert!(out.matches.is_empty());
        let out = index.search(&query(""));
        assert!(out.error.as_deref().unwrap().contains("empty"));
    }

    #[test]
    fn oversized_files_are_skipped_and_reported() {
        let mut index = SearchIndex::new();
        let big = "x".repeat(MAX_FILE_BYTES + 1);
        let summary = index
            .replace_at_revision(
                vec![("big.txt".into(), big), ("small.txt".into(), "ok\n".into())],
                Some(1),
            )
            .unwrap();
        assert_eq!(summary.files, 1);
        assert_eq!(summary.skipped.len(), 1);
        assert_eq!(summary.skipped[0].path, "big.txt");
        assert!(summary.skipped[0].reason.contains("too large"));
        let out = index.search(&query("x"));
        assert_eq!(out.matches.len(), 0);
        assert_eq!(out.skipped.len(), 1);
    }

    #[test]
    fn reset_clears_files_and_revision() {
        let mut index = index_with(&[("a", "x\n")]);
        index.reset();
        assert_eq!(index.revision(), 0);
        assert_eq!(index.file_count(), 0);
        assert!(index.search(&query("x")).matches.is_empty());
    }

    #[test]
    fn json_api_round_trip_and_errors() {
        let mut index = SearchIndex::new();
        let reset: Value = serde_json::from_str(&index.reset_json()).unwrap();
        assert_eq!(reset["ok"], true);
        assert_eq!(reset["revision"], 0);

        let put: Value = serde_json::from_str(
            &index.put_json(r#"{"path":"src/a.ts","text":"hello\nworld\n","revision":3}"#),
        )
        .unwrap();
        assert_eq!(put["ok"], true);
        assert_eq!(put["revision"], 3);
        assert_eq!(put["files"], 1);

        let replace: Value = serde_json::from_str(
            &index.replace_json(r#"{"files":[{"path":"b.ts","text":"world\n"}],"revision":4}"#),
        )
        .unwrap();
        assert_eq!(replace["ok"], true);
        assert_eq!(replace["revision"], 4);
        assert_eq!(replace["files"], 1);

        let stale: Value = serde_json::from_str(
            &index.put_json(r#"{"path":"b.ts","text":"nope\n","revision":2}"#),
        )
        .unwrap();
        assert_eq!(stale["ok"], false);
        assert_eq!(stale["code"], "STALE_REVISION");
        assert_eq!(stale["revision"], 4);

        let found: Value = serde_json::from_str(
            &index.search_json(r#"{"pattern":"world","path_prefix":"b.ts"}"#),
        )
        .unwrap();
        assert_eq!(found["revision"], 4);
        assert_eq!(found["matches"].as_array().unwrap().len(), 1);
        assert_eq!(found["matches"][0]["line"], 1);
        assert_eq!(found["matches"][0]["column"], 1);

        let bad: Value = serde_json::from_str(&index.search_json("not json")).unwrap();
        assert!(bad["error"].as_str().unwrap().contains("invalid input"));
        let bad: Value = serde_json::from_str(&index.put_json("not json")).unwrap();
        assert_eq!(bad["ok"], false);
        assert_eq!(bad["code"], "BAD_JSON");
        let bad: Value = serde_json::from_str(&index.replace_json("{}")).unwrap();
        assert_eq!(bad["ok"], false);
        assert_eq!(bad["code"], "BAD_JSON");
    }

    #[test]
    fn map_input_to_replace_is_supported() {
        let mut index = SearchIndex::new();
        let out: Value = serde_json::from_str(
            &index.replace_json(r#"{"files":{"a":"one\n","b":"two\n"},"revision":1}"#),
        )
        .unwrap();
        assert_eq!(out["ok"], true);
        assert_eq!(out["files"], 2);
        assert_eq!(index.search(&query("two")).matches[0].path, "b");
    }
}
