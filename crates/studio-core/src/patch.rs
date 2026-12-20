//! Unified diff parsing, validation and in-memory application (engine component E3).
//!
//! Pure computation: the host owns workspace I/O and committing, and passes the current
//! file map plus the patch text in. Nothing here reads or writes storage, and hostile
//! input must produce a structured error, never a panic.
//!
//! Path policy: workspace-relative, forward-slash paths only. Empty paths, absolute paths,
//! Windows drive paths, backslash paths, `.`/`..`/empty segments and the reserved
//! `.byok-manifest.json` file are rejected with `PATH_INVALID`.
//!
//! Line endings: patch lines and file lines are compared with trailing `\r` stripped.
//! The rewritten file keeps the EOL style of the original file (CRLF if the original
//! contained CRLF, otherwise LF). New files use LF. Missing trailing newlines are
//! represented with the standard `\ No newline at end of file` marker.
//!
//! New files (`--- /dev/null`) and deletions (`+++ /dev/null`) are supported.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const RESERVED_MANIFEST: &str = ".byok-manifest.json";
const PREVIEW_CHARS: usize = 120;

#[derive(Deserialize)]
struct FileEntry {
    path: String,
    text: String,
}

/// The host may pass files as a path->text object or as the grep-style list.
#[derive(Deserialize)]
#[serde(untagged)]
enum FilesInput {
    Map(BTreeMap<String, String>),
    List(Vec<FileEntry>),
}

impl FilesInput {
    fn into_map(self) -> BTreeMap<String, String> {
        match self {
            FilesInput::Map(m) => m,
            FilesInput::List(list) => {
                let mut m = BTreeMap::new();
                for f in list {
                    m.insert(f.path, f.text);
                }
                m
            }
        }
    }
}

#[derive(Deserialize)]
struct PatchInput {
    files: FilesInput,
    patch: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct FileChange {
    pub path: String,
    pub added: usize,
    pub removed: usize,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
struct Success {
    ok: bool,
    files: BTreeMap<String, String>,
    changes: Vec<FileChange>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
struct Failure {
    ok: bool,
    code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
}

#[derive(Debug)]
struct PatchError {
    code: &'static str,
    message: String,
    path: Option<String>,
}

impl PatchError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        PatchError { code, message: message.into(), path: None }
    }

    fn at(code: &'static str, path: &str, message: impl Into<String>) -> Self {
        PatchError { code, message: message.into(), path: Some(path.to_string()) }
    }
}

fn preview(s: &str) -> String {
    if s.chars().count() <= PREVIEW_CHARS {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(PREVIEW_CHARS).collect();
        out.push('…');
        out
    }
}

/// Split patch text into lines, dropping one trailing `\r` from CRLF lines.
fn patch_lines(patch: &str) -> Vec<String> {
    let mut parts: Vec<&str> = patch.split('\n').collect();
    if patch.ends_with('\n') {
        parts.pop();
    }
    parts
        .into_iter()
        .map(|p| p.strip_suffix('\r').unwrap_or(p).to_string())
        .collect()
}

fn validate_path(raw: &str) -> Result<String, PatchError> {
    let invalid = |msg: &str| PatchError::at("PATH_INVALID", raw, msg);
    if raw.is_empty() {
        return Err(invalid("path is empty"));
    }
    if raw.starts_with('/') {
        return Err(invalid("absolute paths are not allowed"));
    }
    if raw.contains('\0') {
        return Err(invalid("path contains a NUL byte"));
    }
    if raw.contains('\\') {
        return Err(invalid("backslash paths are not allowed"));
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(invalid("drive-letter paths are not allowed"));
    }
    for segment in raw.split('/') {
        if segment.is_empty() {
            return Err(invalid("path contains an empty segment"));
        }
        if segment == "." || segment == ".." {
            return Err(invalid("path traversal segments are not allowed"));
        }
        if segment == RESERVED_MANIFEST {
            return Err(invalid("path collides with the reserved manifest file"));
        }
    }
    Ok(raw.to_string())
}

/// Parse a `---`/`+++` header field. `None` means `/dev/null`.
fn parse_header_path(raw_field: &str, is_old: bool) -> Result<Option<String>, PatchError> {
    let field = raw_field.split('\t').next().unwrap_or("");
    let field = if field.len() >= 2 && field.starts_with('"') && field.ends_with('"') {
        &field[1..field.len() - 1]
    } else {
        field
    };
    if field == "/dev/null" {
        return Ok(None);
    }
    let stripped = if is_old { field.strip_prefix("a/") } else { field.strip_prefix("b/") };
    let candidate = stripped.unwrap_or(field);
    validate_path(candidate).map(Some)
}

fn is_metadata_line(line: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "diff --git ",
        "index ",
        "new file mode ",
        "deleted file mode ",
        "old mode ",
        "new mode ",
        "similarity index ",
        "dissimilarity index ",
        "rename from ",
        "rename to ",
        "copy from ",
        "copy to ",
    ];
    PREFIXES.iter().any(|p| line.starts_with(p))
}

fn is_binary_marker(line: &str) -> bool {
    line.starts_with("Binary files ") || line.starts_with("GIT binary patch")
}

fn parse_digits(s: &str, path: &str, what: &str) -> Result<u64, PatchError> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(PatchError::at("MALFORMED_PATCH", path, format!("invalid {what} in hunk header")));
    }
    s.parse::<u64>()
        .map_err(|_| PatchError::at("MALFORMED_PATCH", path, format!("{what} in hunk header is too large")))
}

fn parse_range(part: &str, path: &str) -> Result<(u64, u64), PatchError> {
    let mut parts = part.split(',');
    let start_s = parts.next().unwrap_or("");
    let start = parse_digits(start_s, path, "line number")?;
    let count = match parts.next() {
        Some(c) => parse_digits(c, path, "line count")?,
        None => 1,
    };
    if parts.next().is_some() {
        return Err(PatchError::at("MALFORMED_PATCH", path, "too many fields in hunk range"));
    }
    Ok((start, count))
}

/// Parse `@@ -a,b +c,d @@` (counts default to 1 when omitted).
fn parse_hunk_header(line: &str, path: &str) -> Result<(u64, u64, u64, u64), PatchError> {
    let malformed = |msg: &str| PatchError::at("MALFORMED_PATCH", path, msg);
    let rest = line
        .strip_prefix("@@ -")
        .ok_or_else(|| malformed("invalid hunk header"))?;
    let (old_part, rest) = rest
        .split_once(" +")
        .ok_or_else(|| malformed("invalid hunk header"))?;
    let end = rest
        .find(" @@")
        .ok_or_else(|| malformed("invalid hunk header"))?;
    let new_part = &rest[..end];
    let tail = &rest[end + 3..];
    if !tail.is_empty() && !tail.starts_with(' ') {
        return Err(malformed("unexpected text after hunk header"));
    }
    let (old_start, old_count) = parse_range(old_part, path)?;
    let (new_start, new_count) = parse_range(new_part, path)?;
    if old_count > 0 && old_start == 0 {
        return Err(malformed("hunk old range must be 1-based"));
    }
    if new_count > 0 && new_start == 0 {
        return Err(malformed("hunk new range must be 1-based"));
    }
    Ok((old_start, old_count, new_start, new_count))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HunkKind {
    Context,
    Remove,
    Add,
}

#[derive(Debug, Clone)]
struct HunkOp {
    kind: HunkKind,
    text: String,
    /// Set by a following `\ No newline at end of file` marker.
    no_newline: bool,
}

#[derive(Debug)]
struct Hunk {
    old_start: u64,
    old_count: u64,
    hunks_new_start: u64,
    hunks_new_count: u64,
    ops: Vec<HunkOp>,
}

#[derive(Debug)]
struct FilePatch {
    old_path: Option<String>,
    new_path: Option<String>,
    path: String,
    hunks: Vec<Hunk>,
}

fn apply_marker(ops: &mut [HunkOp], path: &str) -> Result<(), PatchError> {
    let Some(last) = ops.last_mut() else {
        return Err(PatchError::at(
            "MALFORMED_PATCH",
            path,
            "no-newline marker without a preceding line",
        ));
    };
    if last.no_newline {
        return Err(PatchError::at("MALFORMED_PATCH", path, "duplicate no-newline marker"));
    }
    last.no_newline = true;
    Ok(())
}

fn parse_hunk(lines: &[String], i: &mut usize, path: &str) -> Result<Hunk, PatchError> {
    let (old_start, old_count, new_start, new_count) = parse_hunk_header(&lines[*i], path)?;
    *i += 1;

    let mut ops: Vec<HunkOp> = Vec::new();
    let mut old_left = old_count;
    let mut new_left = new_count;

    loop {
        if old_left > 0 || new_left > 0 {
            if *i >= lines.len() {
                return Err(PatchError::at(
                    "MALFORMED_PATCH",
                    path,
                    "hunk ends before its declared line counts are satisfied",
                ));
            }
            let line = &lines[*i];
            if line.starts_with('\\') {
                apply_marker(&mut ops, path)?;
                *i += 1;
                continue;
            }
            let (kind, text) = if line.is_empty() {
                // Tolerate a context line whose trailing space was stripped.
                (HunkKind::Context, String::new())
            } else {
                let first = line.as_bytes()[0];
                match first {
                    b' ' => (HunkKind::Context, line[1..].to_string()),
                    b'-' => (HunkKind::Remove, line[1..].to_string()),
                    b'+' => (HunkKind::Add, line[1..].to_string()),
                    _ => {
                        return Err(PatchError::at(
                            "MALFORMED_PATCH",
                            path,
                            format!("unexpected line inside hunk: {}", preview(line)),
                        ))
                    }
                }
            };
            match kind {
                HunkKind::Context => {
                    if old_left == 0 || new_left == 0 {
                        return Err(PatchError::at(
                            "MALFORMED_PATCH",
                            path,
                            "hunk has more context lines than its header declares",
                        ));
                    }
                    old_left -= 1;
                    new_left -= 1;
                }
                HunkKind::Remove => {
                    if old_left == 0 {
                        return Err(PatchError::at(
                            "MALFORMED_PATCH",
                            path,
                            "hunk has more removal lines than its header declares",
                        ));
                    }
                    old_left -= 1;
                }
                HunkKind::Add => {
                    if new_left == 0 {
                        return Err(PatchError::at(
                            "MALFORMED_PATCH",
                            path,
                            "hunk has more addition lines than its header declares",
                        ));
                    }
                    new_left -= 1;
                }
            }
            ops.push(HunkOp { kind, text, no_newline: false });
            *i += 1;
            continue;
        }
        // Counts are satisfied; consume any no-newline marker that follows the last line.
        if *i < lines.len() && lines[*i].starts_with('\\') {
            apply_marker(&mut ops, path)?;
            *i += 1;
            continue;
        }
        break;
    }

    if ops.is_empty() {
        return Err(PatchError::at("MALFORMED_PATCH", path, "hunk has no lines"));
    }

    // A no-newline marker is only valid on the final line of its side.
    for (idx, op) in ops.iter().enumerate() {
        if !op.no_newline {
            continue;
        }
        let later = &ops[idx + 1..];
        let misplaced = match op.kind {
            HunkKind::Context => !later.is_empty(),
            HunkKind::Remove => later
                .iter()
                .any(|o| matches!(o.kind, HunkKind::Context | HunkKind::Remove)),
            HunkKind::Add => later
                .iter()
                .any(|o| matches!(o.kind, HunkKind::Context | HunkKind::Add)),
        };
        if misplaced {
            return Err(PatchError::at(
                "MALFORMED_PATCH",
                path,
                "no-newline marker is not on the final line of its side",
            ));
        }
    }

    Ok(Hunk {
        old_start,
        old_count,
        hunks_new_start: new_start,
        hunks_new_count: new_count,
        ops,
    })
}

fn parse_patch(patch: &str) -> Result<Vec<FilePatch>, PatchError> {
    let lines = patch_lines(patch);
    let mut files: Vec<FilePatch> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut i = 0usize;

    while i < lines.len() {
        let line = &lines[i];
        if line.is_empty() {
            i += 1;
            continue;
        }
        if is_binary_marker(line) {
            return Err(PatchError::new("MALFORMED_PATCH", "binary patches are not supported"));
        }
        if is_metadata_line(line) {
            i += 1;
            continue;
        }
        if line.starts_with("+++ ") || line.starts_with("@@") {
            return Err(PatchError::new(
                "MALFORMED_PATCH",
                format!("unexpected line outside a file header: {}", preview(line)),
            ));
        }
        if !line.starts_with("--- ") {
            return Err(PatchError::new(
                "MALFORMED_PATCH",
                format!("unexpected line outside a hunk: {}", preview(line)),
            ));
        }

        let old_path = parse_header_path(&line[4..], true)?;
        i += 1;
        if i >= lines.len() || !lines[i].starts_with("+++ ") {
            return Err(PatchError::new(
                "MALFORMED_PATCH",
                "expected a +++ header after a --- header",
            ));
        }
        let new_path = parse_header_path(&lines[i][4..], false)?;
        i += 1;

        let path = match (&old_path, &new_path) {
            (Some(old), Some(new)) if old == new => old.clone(),
            (Some(old), Some(new)) => {
                return Err(PatchError::at(
                    "MALFORMED_PATCH",
                    old,
                    format!("old and new paths differ ({old} -> {new}); renames are not supported"),
                ))
            }
            (Some(old), None) => old.clone(),
            (None, Some(new)) => new.clone(),
            (None, None) => {
                return Err(PatchError::new(
                    "MALFORMED_PATCH",
                    "file header cannot have /dev/null on both sides",
                ))
            }
        };

        if !seen.insert(path.clone()) {
            return Err(PatchError::at(
                "MALFORMED_PATCH",
                &path,
                "file appears more than once in the patch",
            ));
        }

        let mut hunks: Vec<Hunk> = Vec::new();
        while i < lines.len() {
            let l = &lines[i];
            if l.is_empty() {
                i += 1;
                continue;
            }
            if l.starts_with("@@") {
                hunks.push(parse_hunk(&lines, &mut i, &path)?);
                continue;
            }
            if l.starts_with("--- ") || is_metadata_line(l) || is_binary_marker(l) {
                break;
            }
            if l.starts_with("+++ ") {
                return Err(PatchError::at(
                    "MALFORMED_PATCH",
                    &path,
                    "unexpected +++ header without a preceding --- header",
                ));
            }
            return Err(PatchError::at(
                "MALFORMED_PATCH",
                &path,
                format!("unexpected line after hunk: {}", preview(l)),
            ));
        }
        if hunks.is_empty() {
            return Err(PatchError::at("MALFORMED_PATCH", &path, "file section has no hunks"));
        }
        files.push(FilePatch { old_path, new_path, path, hunks });
    }

    if files.is_empty() {
        return Err(PatchError::new("MALFORMED_PATCH", "patch contains no file changes"));
    }
    Ok(files)
}

/// A text file split into lines, each carrying whether it ends with a newline.
#[derive(Debug, Clone)]
struct TextFile {
    lines: Vec<(String, bool)>,
}

impl TextFile {
    fn empty() -> Self {
        TextFile { lines: Vec::new() }
    }

    fn from_text(text: &str) -> Self {
        if text.is_empty() {
            return Self::empty();
        }
        let parts: Vec<&str> = text.split('\n').collect();
        let ends_with_newline = text.ends_with('\n');
        let count = if ends_with_newline { parts.len() - 1 } else { parts.len() };
        let mut lines = Vec::with_capacity(count);
        for (idx, raw) in parts.iter().take(count).enumerate() {
            let line = raw.strip_suffix('\r').unwrap_or(raw);
            let has_newline = idx + 1 < count || ends_with_newline;
            lines.push((line.to_string(), has_newline));
        }
        TextFile { lines }
    }

    fn render(&self, eol: &str) -> String {
        let mut out = String::new();
        for (idx, (line, has_newline)) in self.lines.iter().enumerate() {
            out.push_str(line);
            // Only the final line may lack a newline; force one between lines so a
            // misplaced marker can never concatenate two lines.
            if *has_newline || idx + 1 < self.lines.len() {
                out.push_str(eol);
            }
        }
        out
    }
}

fn detect_eol(text: &str) -> &'static str {
    if text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

fn to_usize(v: u64, path: &str, what: &str) -> Result<usize, PatchError> {
    usize::try_from(v)
        .map_err(|_| PatchError::at("OUT_OF_RANGE", path, format!("{what} is out of range")))
}

fn apply_hunks(old: &TextFile, hunks: &[Hunk], path: &str) -> Result<TextFile, PatchError> {
    let old_len = old.lines.len();
    let mut out: Vec<(String, bool)> = Vec::with_capacity(old_len);
    let mut cursor = 0usize;

    for hunk in hunks {
        // Convert the 1-based header range to a 0-based insertion index.
        let start_index_64 = if hunk.old_count == 0 {
            hunk.old_start
        } else {
            if hunk.old_start == 0 {
                return Err(PatchError::at(
                    "MALFORMED_PATCH",
                    path,
                    "hunk old range must be 1-based",
                ));
            }
            hunk.old_start - 1
        };
        let start_index = to_usize(start_index_64, path, "hunk start")?;
        // Validate the new-side numbers are representable as well, even though the
        // old side drives application.
        to_usize(hunk.hunks_new_start, path, "hunk new start")?;
        to_usize(hunk.hunks_new_count, path, "hunk new count")?;

        if start_index < cursor {
            return Err(PatchError::at(
                "MALFORMED_PATCH",
                path,
                "hunks overlap or are out of order",
            ));
        }
        if start_index > old_len {
            return Err(PatchError::at(
                "OUT_OF_RANGE",
                path,
                format!(
                    "hunk starts at line {} but the file has {} lines",
                    start_index_64 + 1,
                    old_len
                ),
            ));
        }
        out.extend(old.lines[cursor..start_index].iter().cloned());

        let mut p = start_index;
        for op in &hunk.ops {
            match op.kind {
                HunkKind::Context => {
                    if p >= old_len {
                        return Err(PatchError::at(
                            "OUT_OF_RANGE",
                            path,
                            format!("hunk expects a context line at line {} past end of file", p + 1),
                        ));
                    }
                    let (old_line, old_has_newline) = &old.lines[p];
                    if old_line != &op.text {
                        return Err(PatchError::at(
                            "CONTEXT_MISMATCH",
                            path,
                            format!(
                                "context mismatch at line {}: expected {:?}, found {:?}",
                                p + 1,
                                preview(&op.text),
                                preview(old_line)
                            ),
                        ));
                    }
                    if op.no_newline && *old_has_newline {
                        return Err(PatchError::at(
                            "CONTEXT_MISMATCH",
                            path,
                            format!("line {} is expected to lack a trailing newline", p + 1),
                        ));
                    }
                    let has_newline = if op.no_newline { false } else { *old_has_newline };
                    out.push((op.text.clone(), has_newline));
                    p += 1;
                }
                HunkKind::Remove => {
                    if p >= old_len {
                        return Err(PatchError::at(
                            "OUT_OF_RANGE",
                            path,
                            format!("hunk expects a removed line at line {} past end of file", p + 1),
                        ));
                    }
                    let (old_line, old_has_newline) = &old.lines[p];
                    if old_line != &op.text {
                        return Err(PatchError::at(
                            "CONTEXT_MISMATCH",
                            path,
                            format!(
                                "removal mismatch at line {}: expected {:?}, found {:?}",
                                p + 1,
                                preview(&op.text),
                                preview(old_line)
                            ),
                        ));
                    }
                    if op.no_newline && *old_has_newline {
                        return Err(PatchError::at(
                            "CONTEXT_MISMATCH",
                            path,
                            format!("removed line {} is expected to lack a trailing newline", p + 1),
                        ));
                    }
                    p += 1;
                }
                HunkKind::Add => {
                    out.push((op.text.clone(), !op.no_newline));
                }
            }
        }
        cursor = p;
    }

    out.extend(old.lines[cursor..].iter().cloned());
    Ok(TextFile { lines: out })
}

fn apply_file(
    result: &mut BTreeMap<String, String>,
    file: &FilePatch,
) -> Result<FileChange, PatchError> {
    let path = file.path.as_str();
    let mut added = 0usize;
    let mut removed = 0usize;
    for hunk in &file.hunks {
        for op in &hunk.ops {
            match op.kind {
                HunkKind::Add => added += 1,
                HunkKind::Remove => removed += 1,
                HunkKind::Context => {}
            }
        }
    }

    match (&file.old_path, &file.new_path) {
        (None, Some(_)) => {
            // New file.
            if result.contains_key(path) {
                return Err(PatchError::at(
                    "FILE_EXISTS",
                    path,
                    "cannot create a file that already exists",
                ));
            }
            let old = TextFile::empty();
            let new = apply_hunks(&old, &file.hunks, path)?;
            result.insert(path.to_string(), new.render("\n"));
        }
        (Some(_), None) => {
            // Deleted file.
            let old_text = result.get(path).ok_or_else(|| {
                PatchError::at("MISSING_FILE", path, "file to delete does not exist")
            })?;
            let old = TextFile::from_text(old_text);
            let new = apply_hunks(&old, &file.hunks, path)?;
            if !new.lines.is_empty() {
                return Err(PatchError::at(
                    "MALFORMED_PATCH",
                    path,
                    "deletion patch does not remove all file lines",
                ));
            }
            result.remove(path);
        }
        (Some(_), Some(_)) => {
            let old_text = result.get(path).ok_or_else(|| {
                PatchError::at("MISSING_FILE", path, "file does not exist")
            })?;
            let eol = detect_eol(old_text);
            let old = TextFile::from_text(old_text);
            let new = apply_hunks(&old, &file.hunks, path)?;
            result.insert(path.to_string(), new.render(eol));
        }
        (None, None) => {
            return Err(PatchError::at(
                "MALFORMED_PATCH",
                path,
                "file header cannot have /dev/null on both sides",
            ))
        }
    }

    Ok(FileChange { path: path.to_string(), added, removed })
}

/// Parse, validate and apply `patch` against `files`. All-or-nothing: on error the caller's
/// map is untouched and no partial result is returned.
fn apply_patch_impl(
    files: &BTreeMap<String, String>,
    patch: &str,
) -> Result<(BTreeMap<String, String>, Vec<FileChange>), PatchError> {
    let parsed = parse_patch(patch)?;
    let mut result = files.clone();
    let mut changes = Vec::with_capacity(parsed.len());
    for file in &parsed {
        changes.push(apply_file(&mut result, file)?);
    }
    Ok((result, changes))
}

fn handle_json(input_json: &str) -> String {
    let req: PatchInput = match serde_json::from_str(input_json) {
        Ok(r) => r,
        Err(e) => {
            return serialize_failure(PatchError::new(
                "BAD_JSON",
                format!("invalid input: {e}"),
            ))
        }
    };
    match apply_patch_impl(&req.files.into_map(), &req.patch) {
        Ok((files, changes)) => {
            let out = Success { ok: true, files, changes };
            serde_json::to_string(&out)
                .unwrap_or_else(|_| r#"{"ok":false,"code":"MALFORMED_PATCH","message":"serialize failed"}"#.to_string())
        }
        Err(e) => serialize_failure(e),
    }
}

fn serialize_failure(e: PatchError) -> String {
    let out = Failure {
        ok: false,
        code: e.code,
        message: e.message,
        path: e.path,
    };
    serde_json::to_string(&out)
        .unwrap_or_else(|_| r#"{"ok":false,"code":"MALFORMED_PATCH","message":"serialize failed"}"#.to_string())
}

/// Validate and dry-run a patch. Same input/output JSON as [`apply_json`]; kept as a separate
/// entry point so hosts can check a proposed patch before asking for approval.
/// Input JSON: `{"files": {"path": "text"} | [{"path","text"}], "patch": "..."}`
/// Output JSON: `{"ok":true,"files":{...},"changes":[{"path","added","removed"}]}`
/// or `{"ok":false,"code","message","path"?}`.
pub fn validate_json(input_json: &str) -> String {
    handle_json(input_json)
}

/// Apply a unified diff to the in-memory file map. See [`validate_json`] for the JSON shape.
pub fn apply_json(input_json: &str) -> String {
    handle_json(input_json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn run(input: Value) -> Value {
        serde_json::from_str(&apply_json(&input.to_string())).unwrap()
    }

    fn ok_files(input: Value) -> BTreeMap<String, String> {
        let r = run(input);
        assert_eq!(r["ok"], true, "unexpected failure: {r}");
        serde_json::from_value(r["files"].clone()).unwrap()
    }

    #[test]
    fn applies_single_hunk() {
        let r = run(json!({
            "files": {"a.txt": "line1\nold\nline3\n"},
            "patch": "--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n line1\n-old\n+new\n line3\n"
        }));
        assert_eq!(r["ok"], true);
        assert_eq!(r["files"]["a.txt"], "line1\nnew\nline3\n");
        assert_eq!(r["changes"], json!([{"path": "a.txt", "added": 1, "removed": 1}]));
    }

    #[test]
    fn validate_returns_same_result_as_apply() {
        let input = json!({
            "files": {"a.txt": "old\n"},
            "patch": "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n"
        });
        let a: Value = serde_json::from_str(&apply_json(&input.to_string())).unwrap();
        let v: Value = serde_json::from_str(&validate_json(&input.to_string())).unwrap();
        assert_eq!(a, v);
    }

    #[test]
    fn accepts_files_as_list_and_omitted_counts() {
        let r = run(json!({
            "files": [{"path": "a.txt", "text": "x\n"}],
            "patch": "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-x\n+y\n"
        }));
        assert_eq!(r["ok"], true);
        assert_eq!(r["files"]["a.txt"], "y\n");
    }

    #[test]
    fn applies_multi_hunk_file() {
        let old = "a\nb\nc\nd\ne\nf\n";
        let patch = "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-a\n+A\n b\n@@ -5,2 +5,2 @@\n e\n-f\n+F\n";
        let files = ok_files(json!({"files": {"f": old}, "patch": patch}));
        assert_eq!(files["f"], "A\nb\nc\nd\ne\nF\n");
        let r = run(json!({"files": {"f": old}, "patch": patch}));
        assert_eq!(r["changes"], json!([{"path": "f", "added": 2, "removed": 2}]));
    }

    #[test]
    fn applies_multiple_files_in_patch_order() {
        let patch = concat!(
            "diff --git a/one.txt b/one.txt\n",
            "index 1111111..2222222 100644\n",
            "--- a/one.txt\n",
            "+++ b/one.txt\n",
            "@@ -1,1 +1,1 @@\n",
            "-one\n",
            "+ONE\n",
            "diff --git a/two.txt b/two.txt\n",
            "--- a/two.txt\n",
            "+++ b/two.txt\n",
            "@@ -1,1 +1,1 @@\n",
            "-two\n",
            "+TWO\n",
        );
        let r = run(json!({
            "files": {"two.txt": "two\n", "untouched.txt": "keep\n", "one.txt": "one\n"},
            "patch": patch
        }));
        assert_eq!(r["ok"], true);
        assert_eq!(r["files"]["one.txt"], "ONE\n");
        assert_eq!(r["files"]["two.txt"], "TWO\n");
        assert_eq!(r["files"]["untouched.txt"], "keep\n");
        assert_eq!(
            r["changes"],
            json!([
                {"path": "one.txt", "added": 1, "removed": 1},
                {"path": "two.txt", "added": 1, "removed": 1}
            ])
        );
    }

    #[test]
    fn creates_new_file_from_dev_null() {
        let patch = "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n";
        let r = run(json!({"files": {}, "patch": patch}));
        assert_eq!(r["ok"], true);
        assert_eq!(r["files"]["new.txt"], "hello\nworld\n");
        assert_eq!(r["changes"], json!([{"path": "new.txt", "added": 2, "removed": 0}]));
    }

    #[test]
    fn creating_an_existing_file_fails_cleanly() {
        let patch = "--- /dev/null\n+++ b/old.txt\n@@ -0,0 +1 @@\n+new\n";
        let r = run(json!({"files": {"old.txt": "old\n"}, "patch": patch}));
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "FILE_EXISTS");
        assert_eq!(r["path"], "old.txt");
    }

    #[test]
    fn deletes_file_to_dev_null() {
        let patch = "--- a/gone.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-bye\n-now\n";
        let r = run(json!({"files": {"gone.txt": "bye\nnow\n", "stay.txt": "x\n"}, "patch": patch}));
        assert_eq!(r["ok"], true);
        assert!(r["files"].get("gone.txt").is_none());
        assert_eq!(r["files"]["stay.txt"], "x\n");
        assert_eq!(r["changes"], json!([{"path": "gone.txt", "added": 0, "removed": 2}]));
    }

    #[test]
    fn deletion_must_remove_all_lines() {
        let patch = "--- a/f\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-a\n";
        let r = run(json!({"files": {"f": "a\nb\n"}, "patch": patch}));
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "MALFORMED_PATCH");
    }

    #[test]
    fn missing_file_is_reported() {
        let patch = "--- a/missing.txt\n+++ b/missing.txt\n@@ -1,1 +1,1 @@\n-a\n+b\n";
        let r = run(json!({"files": {}, "patch": patch}));
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "MISSING_FILE");
        assert_eq!(r["path"], "missing.txt");
    }

    #[test]
    fn context_mismatch_fails_closed() {
        let patch = "--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n line1\n-NOT THERE\n+new\n line3\n";
        let r = run(json!({"files": {"f": "line1\nold\nline3\n"}, "patch": patch}));
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "CONTEXT_MISMATCH");
        assert_eq!(r["path"], "f");
    }

    #[test]
    fn out_of_range_start_is_reported() {
        let patch = "--- a/f\n+++ b/f\n@@ -5,1 +5,1 @@\n-a\n+b\n";
        let r = run(json!({"files": {"f": "a\nb\n"}, "patch": patch}));
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "OUT_OF_RANGE");
        assert_eq!(r["path"], "f");
    }

    #[test]
    fn hunk_reaching_past_end_is_out_of_range() {
        let patch = "--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n-b\n+c\n d\n";
        let r = run(json!({"files": {"f": "a\nb\n"}, "patch": patch}));
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "OUT_OF_RANGE");
    }

    #[test]
    fn malformed_patches_are_rejected() {
        let cases = vec![
            "",
            "not a patch at all\n",
            "--- a/f\n@@ -1,1 +1,1 @@\n-a\n+b\n",
            "+++ b/f\n@@ -1,1 +1,1 @@\n-a\n+b\n",
            "@@ -1,1 +1,1 @@\n-a\n+b\n",
            "--- a/f\n+++ b/f\n",
            "--- a/f\n+++ b/f\n@@ -x,1 +1,1 @@\n-a\n+b\n",
            "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-a\n+b\n",
            "--- a/f\n+++ b/f\n@@ -1,1 +1,1 @@\n-a\n+b\n+c\n",
            "--- a/f\n+++ b/f\n@@ -1,1 +1,1 @@\n-a\n+b\n\\ No newline at end of file\n+c\n",
            "--- a/f\n+++ b/f\n--- a/f\n+++ b/f\n@@ -1,1 +1,1 @@\n-a\n+b\n",
            "--- a/f\n+++ b/g\n@@ -1,1 +1,1 @@\n-a\n+b\n",
            "--- a/f\n+++ b/f\n@@ -0,0 +0,0 @@\n",
            "Binary files a/x and b/x differ\n",
        ];
        for patch in cases {
            let r = run(json!({"files": {"f": "a\n"}, "patch": patch}));
            assert_eq!(r["ok"], false, "patch should fail: {patch:?}");
            assert_eq!(r["code"], "MALFORMED_PATCH", "patch: {patch:?} -> {r}");
        }
    }

    #[test]
    fn path_traversal_and_invalid_paths_are_rejected() {
        let bad_paths = vec![
            "../secret.txt",
            "a/../../secret.txt",
            "/etc/passwd",
            "C:/secret.txt",
            "a\\..\\secret.txt",
            "foo//bar.txt",
            "./foo.txt",
            ".byok-manifest.json",
            "nested/.byok-manifest.json",
            "",
        ];
        for path in bad_paths {
            let patch = format!("--- a/{path}\n+++ b/{path}\n@@ -1,1 +1,1 @@\n-a\n+b\n");
            let r = run(json!({"files": {}, "patch": patch}));
            assert_eq!(r["ok"], false, "path should fail: {path:?}");
            assert_eq!(r["code"], "PATH_INVALID", "path: {path:?} -> {r}");
            assert!(r["path"].is_string());
        }
        // NUL byte in path.
        let patch = "--- a/bad\u{0000}path\n+++ b/bad\u{0000}path\n@@ -1,1 +1,1 @@\n-a\n+b\n";
        let r = run(json!({"files": {}, "patch": patch}));
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "PATH_INVALID");
    }

    #[test]
    fn rejects_invalid_path_in_new_file_header_too() {
        let patch = "--- /dev/null\n+++ b/../../evil\n@@ -0,0 +1 @@\n+x\n";
        let r = run(json!({"files": {}, "patch": patch}));
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "PATH_INVALID");
    }

    #[test]
    fn crlf_patch_and_crlf_file_preserve_crlf() {
        let patch = "--- a/f\r\n+++ b/f\r\n@@ -1,3 +1,3 @@\r\n line1\r\n-old\r\n+new\r\n line3\r\n";
        let files = ok_files(json!({
            "files": {"f": "line1\r\nold\r\nline3\r\n"},
            "patch": patch
        }));
        assert_eq!(files["f"], "line1\r\nnew\r\nline3\r\n");
    }

    #[test]
    fn lf_patch_against_crlf_file_preserves_crlf() {
        let patch = "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-old\n+new\n stay\n";
        let files = ok_files(json!({
            "files": {"f": "old\r\nstay\r\n"},
            "patch": patch
        }));
        assert_eq!(files["f"], "new\r\nstay\r\n");
    }

    #[test]
    fn preserves_missing_trailing_newline() {
        let patch = concat!(
            "--- a/f\n",
            "+++ b/f\n",
            "@@ -1,2 +1,2 @@\n",
            " a\n",
            "-b\n",
            "\\ No newline at end of file\n",
            "+B\n",
            "\\ No newline at end of file\n",
        );
        let files = ok_files(json!({"files": {"f": "a\nb"}, "patch": patch}));
        assert_eq!(files["f"], "a\nB");
    }

    #[test]
    fn adds_trailing_newline() {
        let patch = concat!(
            "--- a/f\n",
            "+++ b/f\n",
            "@@ -1,2 +1,2 @@\n",
            " a\n",
            "-b\n",
            "\\ No newline at end of file\n",
            "+b\n",
        );
        let files = ok_files(json!({"files": {"f": "a\nb"}, "patch": patch}));
        assert_eq!(files["f"], "a\nb\n");
    }

    #[test]
    fn removes_trailing_newline() {
        let patch = concat!(
            "--- a/f\n",
            "+++ b/f\n",
            "@@ -1,2 +1,2 @@\n",
            " a\n",
            "-b\n",
            "+b\n",
            "\\ No newline at end of file\n",
        );
        let files = ok_files(json!({"files": {"f": "a\nb\n"}, "patch": patch}));
        assert_eq!(files["f"], "a\nb");
    }

    #[test]
    fn context_line_without_trailing_newline_is_preserved() {
        let patch = concat!(
            "--- a/f\n",
            "+++ b/f\n",
            "@@ -1,2 +1,2 @@\n",
            "-a\n",
            "+A\n",
            " b\n",
            "\\ No newline at end of file\n",
        );
        let files = ok_files(json!({"files": {"f": "a\nb"}, "patch": patch}));
        assert_eq!(files["f"], "A\nb");
    }

    #[test]
    fn no_newline_marker_after_removal_with_actual_newline_is_a_conflict() {
        let patch = concat!(
            "--- a/f\n",
            "+++ b/f\n",
            "@@ -1,1 +1,1 @@\n",
            "-a\n",
            "\\ No newline at end of file\n",
            "+A\n",
        );
        let r = run(json!({"files": {"f": "a\n"}, "patch": patch}));
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "CONTEXT_MISMATCH");
    }

    #[test]
    fn new_file_without_trailing_newline() {
        let patch = concat!(
            "--- /dev/null\n",
            "+++ b/new.txt\n",
            "@@ -0,0 +1,1 @@\n",
            "+only\n",
            "\\ No newline at end of file\n",
        );
        let files = ok_files(json!({"files": {}, "patch": patch}));
        assert_eq!(files["new.txt"], "only");
    }

    #[test]
    fn generated_unified_hunks_round_trip() {
        for (old, new) in [
            ("a\nb\nc\n", "a\nB\nc\nd\n"),
            ("a\nb", "a\nB"),
            ("a\nb\n", "a\nb"),
            ("a\nb", "a\nb\n"),
        ] {
            let unified = crate::diff::diff_lines_impl(old, new, 3).unified;
            let hunk_start = unified.find("@@").expect("unified diff has a hunk");
            let patch = format!("--- a/f\n+++ b/f\n{}", &unified[hunk_start..]);
            let files = ok_files(json!({"files": {"f": old}, "patch": patch}));
            assert_eq!(files["f"], new, "round trip failed for old={old:?} new={new:?}");
        }
    }

    #[test]
    fn bad_json_returns_failure_not_panic() {
        let r: Value = serde_json::from_str(&apply_json("not json")).unwrap();
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "BAD_JSON");
        let r: Value = serde_json::from_str(&validate_json("{}")).unwrap();
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "BAD_JSON");
    }

    #[test]
    fn hostile_patch_does_not_panic() {
        let r = run(json!({
            "files": {"f": "a\n"},
            "patch": "--- a/f\n+++ b/f\n@@ -999999999999999999999999 +1 @@\n-\u{0000}\u{10ffff}\n+é\n"
        }));
        assert_eq!(r["ok"], false);
        assert!(r["code"].is_string());
    }
}
