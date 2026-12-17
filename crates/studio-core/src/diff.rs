//! Line diff (Myers) with a unified-diff rendering. Pure compute, bounded input.

use serde::Serialize;
use similar::{ChangeTag, TextDiff};

/// Per-side input cap (PRD WA-08: input limits). Larger inputs are rejected, not truncated.
pub const MAX_SIDE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Serialize, Debug, Default)]
pub struct DiffOutput {
    pub added: usize,
    pub removed: usize,
    pub unchanged: usize,
    /// Unified diff text with `context` lines around each hunk. Empty when there are no changes.
    pub unified: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn diff_lines_impl(old: &str, new: &str, context: usize) -> DiffOutput {
    if old.len() > MAX_SIDE_BYTES || new.len() > MAX_SIDE_BYTES {
        return DiffOutput {
            error: Some(format!("input too large (limit {MAX_SIDE_BYTES} bytes per side)")),
            ..Default::default()
        };
    }
    let diff = TextDiff::from_lines(old, new);
    let mut out = DiffOutput::default();
    for change in diff.iter_all_changes() {
        match change.tag() {
            ChangeTag::Insert => out.added += 1,
            ChangeTag::Delete => out.removed += 1,
            ChangeTag::Equal => out.unchanged += 1,
        }
    }
    if out.added + out.removed > 0 {
        out.unified = diff
            .unified_diff()
            .context_radius(context)
            .header("a", "b")
            .to_string();
    }
    out
}

pub fn diff_lines_json(old: &str, new: &str, context: usize) -> String {
    serde_json::to_string(&diff_lines_impl(old, new, context))
        .unwrap_or_else(|_| r#"{"error":"serialize failed"}"#.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_added_removed_unchanged() {
        let d = diff_lines_impl("a\nb\nc\n", "a\nB\nc\nd\n", 3);
        assert_eq!((d.added, d.removed, d.unchanged), (2, 1, 2));
        assert!(d.unified.contains("-b"));
        assert!(d.unified.contains("+B"));
        assert!(d.unified.contains("+d"));
    }

    #[test]
    fn identical_inputs_have_empty_diff() {
        let d = diff_lines_impl("x\ny\n", "x\ny\n", 3);
        assert_eq!((d.added, d.removed), (0, 0));
        assert!(d.unified.is_empty());
    }

    #[test]
    fn empty_old_is_all_added() {
        let d = diff_lines_impl("", "a\nb\n", 3);
        assert_eq!((d.added, d.removed), (2, 0));
    }

    #[test]
    fn missing_trailing_newline_is_a_change() {
        let d = diff_lines_impl("a\nb", "a\nb\n", 3);
        assert!(d.added + d.removed > 0);
    }

    #[test]
    fn oversize_input_is_rejected() {
        let big = "x".repeat(MAX_SIDE_BYTES + 1);
        let d = diff_lines_impl(&big, "", 3);
        assert!(d.error.is_some());
    }

    #[test]
    fn context_radius_limits_hunk_size() {
        let old: String = (0..100).map(|i| format!("line{i}\n")).collect();
        let new = old.replace("line50\n", "CHANGED\n");
        let small = diff_lines_impl(&old, &new, 1).unified;
        let large = diff_lines_impl(&old, &new, 10).unified;
        assert!(small.lines().count() < large.lines().count());
    }
}
