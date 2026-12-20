//! Context planning (docs/HARNESS-REFERENCE-PLAN.md Phase C, engine component E4).
//! Pure: reads the session log, estimates the model context, and says what to do about pressure.
//! It never calls a model and never writes: the host appends the events and asks the model for a summary.

use crate::session::{error_value, scan, to_string};
use serde_json::{json, Value};

/// Tool results the model can fetch again, so an old one can be replaced by a placeholder.
const PRUNABLE: [&str; 4] = ["read_file", "read_dir", "search_text", "read_spill"];
/// Results shorter than this are not worth a placeholder.
const PRUNE_MIN_CHARS: usize = 400;

fn text_len(m: &Value) -> usize {
    match m.get("content") {
        Some(Value::String(s)) => s.chars().count(),
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|p| match p.get("type").and_then(Value::as_str) {
                Some("text") => p.get("text").and_then(Value::as_str).map_or(0, |t| t.chars().count()),
                Some("thinking") => p.get("thinking").and_then(Value::as_str).map_or(0, |t| t.chars().count()),
                Some("toolCall") => {
                    p.get("name").and_then(Value::as_str).map_or(0, |n| n.len())
                        + p.get("arguments").map_or(0, |a| a.to_string().chars().count())
                }
                _ => 1024, // images and other parts: a flat guess
            })
            .sum(),
        _ => 0,
    }
}

/// About four characters per token, plus a few tokens of framing per message.
fn est_tokens(m: &Value) -> u64 {
    (text_len(m) as u64).div_ceil(4) + 4
}

fn role(m: &Value) -> &str {
    m.get("role").and_then(Value::as_str).unwrap_or("")
}

/// Provider-reported usage of the newest assistant message anchors the estimate; only later messages are estimated.
/// An anchor reported before a prune may include tool output that has since been replaced, so ignore it.
fn context_tokens(messages: &[Value], msg_seqs: &[u64], last_prune_seq: Option<u64>) -> u64 {
    let anchored = messages.iter().enumerate().rev().find_map(|(i, m)| {
        let total = m.get("usage").and_then(|u| u.get("totalTokens")).and_then(Value::as_u64)?;
        let stale = last_prune_seq.is_some_and(|p| msg_seqs[i] <= p);
        (role(m) == "assistant" && total > 0 && !stale).then_some((i, total))
    });
    match anchored {
        Some((i, total)) => total + messages[i + 1..].iter().map(est_tokens).sum::<u64>(),
        None => messages.iter().map(est_tokens).sum(),
    }
}

fn param_u64(p: &Value, key: &str, default: u64) -> u64 {
    p.get(key).and_then(Value::as_u64).unwrap_or(default)
}
fn param_f64(p: &Value, key: &str, default: f64) -> f64 {
    p.get(key).and_then(Value::as_f64).unwrap_or(default)
}

/// `params`: window, maxTokens (output reserve), buffer, keepRatio, pressureRatio, extraTokens (a pending user message), force.
/// Result `action`: none | prune (with seqs) | compact (with firstSeq, lastSeq, messages of the span).
pub fn plan_json(events_json: &str, params_json: &str) -> String {
    let s = match scan(events_json) {
        Ok(s) => s,
        Err(e) => return to_string(&error_value(&e)),
    };
    let p: Value = serde_json::from_str(params_json).unwrap_or(Value::Null);
    let window = param_u64(&p, "window", 0);
    if window == 0 {
        return to_string(&json!({"ok": false, "code": "BAD_JSON", "message": "params.window must be a positive integer"}));
    }
    let reserve = param_u64(&p, "maxTokens", 0);
    let buffer = param_u64(&p, "buffer", 500);
    let keep_ratio = param_f64(&p, "keepRatio", 0.16);
    let pressure_ratio = param_f64(&p, "pressureRatio", 0.8);
    let force = p.get("force").and_then(Value::as_bool).unwrap_or(false);
    let extra = param_u64(&p, "extraTokens", 0);

    let trigger = ((window as f64 * pressure_ratio).floor() as u64).min(window.saturating_sub(reserve + buffer));
    let keep_budget = (window as f64 * keep_ratio).floor() as u64;
    let msgs = &s.messages;
    let tokens = context_tokens(msgs, &s.msg_seqs, s.last_prune_seq) + extra;
    let base = json!({"ok": true, "tokens": tokens, "trigger": trigger, "window": window});
    let reply = |action: &str, extra: Value| {
        let mut v = base.clone();
        v["action"] = json!(action);
        if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        to_string(&v)
    };
    if !force && tokens < trigger {
        return reply("none", json!({}));
    }

    // The newest messages that fit the keep budget stay verbatim.
    let mut tail_start = msgs.len();
    let mut kept = 0u64;
    while tail_start > 0 {
        let t = est_tokens(&msgs[tail_start - 1]);
        if kept + t > keep_budget {
            break;
        }
        kept += t;
        tail_start -= 1;
    }

    let prune: Vec<u64> = (0..tail_start)
        .filter(|&i| {
            let m = &msgs[i];
            role(m) == "toolResult"
                && PRUNABLE.contains(&m.get("toolName").and_then(Value::as_str).unwrap_or(""))
                && text_len(m) >= PRUNE_MIN_CHARS
        })
        .map(|i| s.msg_seqs[i])
        .collect();
    if !prune.is_empty() {
        return reply("prune", json!({"seqs": prune}));
    }

    // Span: everything after the leading system message up to a cut that never separates a tool call from its result.
    let start = usize::from(msgs.first().map_or(false, |m| role(m) == "system"));
    let mut pending: Vec<String> = Vec::new();
    let mut cuts: Vec<usize> = Vec::new();
    for i in start..msgs.len() {
        if i > start && pending.is_empty() && role(&msgs[i]) != "toolResult" {
            cuts.push(i);
        }
        let m = &msgs[i];
        if role(m) == "assistant" {
            for part in m.get("content").and_then(Value::as_array).into_iter().flatten() {
                if part.get("type").and_then(Value::as_str) == Some("toolCall") {
                    if let Some(id) = part.get("id").and_then(Value::as_str) {
                        pending.push(id.to_string());
                    }
                }
            }
        } else if role(m) == "toolResult" {
            if let Some(id) = m.get("toolCallId").and_then(Value::as_str) {
                if let Some(at) = pending.iter().position(|x| x == id) {
                    pending.remove(at);
                }
            }
        }
    }
    // Cut only where a new user message begins: the kept part then starts with a request, never with a half-finished answer.
    let candidates: Vec<usize> = cuts.iter().copied().filter(|&c| role(&msgs[c]) == "user").collect();
    let tail_tokens = |c: usize| msgs[c..].iter().map(est_tokens).sum::<u64>();
    // The largest span that still leaves the keep budget verbatim; if even the smallest span leaves less, take the smallest.
    let cut = candidates.iter().rev().find(|&&c| tail_tokens(c) >= keep_budget).or_else(|| candidates.first()).copied();
    match cut {
        Some(c) => reply("compact", json!({
            "firstSeq": s.msg_seqs[start],
            "lastSeq": s.msg_seqs[c - 1],
            "messages": &msgs[start..c],
        })),
        None => reply("none", json!({"reason": "NOTHING_TO_COMPACT"})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{derive_json, repair_json, validate_json};

    /// One turn per entry: user text, assistant text of `answer` chars, optionally preceded by a tool round trip.
    struct Log {
        events: Vec<Value>,
    }
    impl Log {
        fn new() -> Self {
            let mut l = Log { events: vec![] };
            l.push("session/start", json!({"format": 1, "workspaceId": "ws"}));
            l.push("system/message", json!({"message": {"role": "system", "content": "be brief"}}));
            l
        }
        fn push(&mut self, ty: &str, data: Value) -> u64 {
            let seq = self.events.len() as u64 + 1;
            self.events.push(json!({"seq": seq, "type": ty, "time": 1, "data": data}));
            seq
        }
        fn turn(&mut self, user: &str, tool: Option<(&str, usize)>, answer: usize) {
            self.push("turn/start", json!({"mode": "ask", "provider": "p", "model": "m"}));
            self.push("step/start", json!({}));
            self.push("user/message", json!({"message": {"role": "user", "content": user}}));
            if let Some((name, size)) = tool {
                let call = json!({"role": "assistant", "content": [{"type": "toolCall", "id": "c1", "name": name, "arguments": {}}]});
                self.push("assistant/message", json!({"message": call}));
                self.push("tool/call", json!({"toolCallId": "c1", "name": name}));
                let res = json!({"role": "toolResult", "toolCallId": "c1", "toolName": name, "isError": false,
                    "content": [{"type": "text", "text": "x".repeat(size)}]});
                self.push("tool/result", json!({"message": res}));
                self.push("step/end", json!({}));
                self.push("step/start", json!({}));
            }
            self.push("assistant/message", json!({"message": {"role": "assistant", "content": [{"type": "text", "text": "a".repeat(answer)}]}}));
            self.push("step/end", json!({}));
            self.push("turn/end", json!({"reason": "completed"}));
        }
        fn json(&self) -> String {
            Value::Array(self.events.clone()).to_string()
        }
        fn plan(&self, params: Value) -> Value {
            let out: Value = serde_json::from_str(&plan_json(&self.json(), &params.to_string())).unwrap();
            assert_eq!(out["ok"], true, "{out}");
            out
        }
        fn derived(&self) -> Value {
            let v: Value = serde_json::from_str(&derive_json(&self.json())).unwrap();
            assert_eq!(v["ok"], true, "{v}");
            v
        }
    }

    // window 2000 -> trigger min(1600, 2000-300-500=1200) = 1200 tokens, keep budget 320 tokens
    fn small() -> Value {
        json!({"window": 2000, "maxTokens": 300})
    }

    #[test]
    fn below_the_trigger_nothing_happens() {
        let mut l = Log::new();
        l.turn("hi", None, 100);
        assert_eq!(l.plan(small())["action"], "none");
    }

    #[test]
    fn trigger_is_the_smaller_of_the_ratio_and_the_reserve() {
        let l = Log::new();
        assert_eq!(l.plan(json!({"window": 2000, "maxTokens": 300}))["trigger"], 1200);
        assert_eq!(l.plan(json!({"window": 100000, "maxTokens": 4000}))["trigger"], 80000);
    }

    #[test]
    fn old_tool_output_is_pruned_before_anything_is_summarised() {
        let mut l = Log::new();
        l.turn("read it", Some(("read_file", 6000)), 40);
        l.turn("again", None, 3000);
        l.turn("and again", None, 3000);
        let plan = l.plan(small());
        assert_eq!(plan["action"], "prune");
        let seqs = plan["seqs"].as_array().unwrap().clone();
        assert_eq!(seqs.len(), 1);
        l.push("context/prune", json!({"seqs": seqs}));
        let derived = l.derived();
        let pruned = derived["messages"].as_array().unwrap().iter().find(|m| m["role"] == "toolResult").unwrap();
        assert_eq!(pruned["content"][0]["text"], PRUNED_TEXT_FOR_TEST);
        assert_eq!(pruned["toolCallId"], "c1", "the pair stays intact");
        // Nothing prunable is left, so the next plan summarises.
        assert_eq!(l.plan(small())["action"], "compact");
    }
    const PRUNED_TEXT_FOR_TEST: &str = crate::session::PRUNED_TEXT;

    #[test]
    fn compaction_replaces_the_span_with_one_summary_and_keeps_the_log() {
        let mut l = Log::new();
        for i in 0..4 {
            l.turn(&format!("question {i}"), None, 2500);
        }
        let plan = l.plan(small());
        assert_eq!(plan["action"], "compact");
        let (first, last) = (plan["firstSeq"].as_u64().unwrap(), plan["lastSeq"].as_u64().unwrap());
        let span = plan["messages"].as_array().unwrap().len();
        assert!(span >= 2 && span < 8, "span of {span} messages leaves the newest turn");
        let before = l.derived()["messages"].as_array().unwrap().len();
        l.push("compaction/start", json!({"reason": "pressure", "firstSeq": first, "lastSeq": last}));
        assert_eq!(l.derived()["open"]["compaction"], true);
        l.push("compaction/end", json!({"outcome": "applied", "summary": "they asked four things"}));
        let d = l.derived();
        let msgs = d["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), before - span + 1);
        assert_eq!(msgs[0]["role"], "system", "the leading system message is never summarised");
        assert_eq!(msgs[1]["role"], "user");
        assert!(msgs[1]["content"].as_str().unwrap().contains("they asked four things"));
        assert_eq!(d["compactions"], 1);
        assert_eq!(validate_json(&l.json()).contains("\"ok\":true"), true);
        assert_eq!(l.plan(small())["action"], "none", "the summary brought the context under the trigger");
    }

    #[test]
    fn a_span_never_separates_a_tool_call_from_its_result() {
        let mut l = Log::new();
        l.turn("one", Some(("write_file", 10)), 2500);
        l.turn("two", Some(("write_file", 10)), 2500);
        l.turn("three", Some(("write_file", 10)), 2500);
        let plan = l.plan(json!({"window": 2000, "maxTokens": 300, "force": true}));
        assert_eq!(plan["action"], "compact");
        let span = plan["messages"].as_array().unwrap();
        let calls = span.iter().filter(|m| m["role"] == "assistant" && m["content"][0]["type"] == "toolCall").count();
        let results = span.iter().filter(|m| m["role"] == "toolResult").count();
        assert_eq!(calls, results, "every call in the span has its result in the span");
    }

    #[test]
    fn a_single_turn_cannot_be_compacted() {
        let mut l = Log::new();
        l.turn("only", None, 9000);
        let plan = l.plan(json!({"window": 2000, "maxTokens": 300, "force": true}));
        assert_eq!(plan["action"], "none");
        assert_eq!(plan["reason"], "NOTHING_TO_COMPACT");
    }

    #[test]
    fn provider_usage_anchors_the_estimate() {
        let mut l = Log::new();
        l.push("turn/start", json!({"mode": "ask", "provider": "p", "model": "m"}));
        l.push("step/start", json!({}));
        l.push("user/message", json!({"message": {"role": "user", "content": "x".repeat(40000)}}));
        l.push("assistant/message", json!({"message": {"role": "assistant", "content": [{"type": "text", "text": "ok"}], "usage": {"totalTokens": 50}}}));
        l.push("step/end", json!({}));
        l.push("turn/end", json!({"reason": "completed"}));
        // Estimating alone would say 10000+ tokens; the reported figure says 50.
        assert_eq!(l.plan(small())["tokens"], 50);
    }

    #[test]
    fn an_unfinished_compaction_is_closed_by_repair_and_changes_nothing() {
        let mut l = Log::new();
        l.turn("one", None, 2500);
        l.turn("two", None, 2500);
        let before = l.derived()["messages"].clone();
        l.push("compaction/start", json!({"reason": "overflow", "firstSeq": 3, "lastSeq": 5}));
        let repaired: Value = serde_json::from_str(&repair_json(&l.json(), 5.0)).unwrap();
        let append = repaired["append"].as_array().unwrap();
        assert_eq!(append.len(), 1);
        assert_eq!(append[0]["type"], "compaction/end");
        assert_eq!(append[0]["data"]["outcome"], "cancelled");
        l.events.push(append[0].clone());
        assert_eq!(l.derived()["messages"], before);
        assert!(l.derived()["open"].get("compaction").is_none());
    }

    #[test]
    fn two_consecutive_compactions_keep_the_session_valid() {
        let mut l = Log::new();
        for i in 0..4 {
            l.turn(&format!("question {i}"), None, 2500);
        }
        let first = l.plan(small());
        assert_eq!(first["action"], "compact");
        let (first_seq, last_seq) = (first["firstSeq"].as_u64().unwrap(), first["lastSeq"].as_u64().unwrap());
        l.push("compaction/start", json!({"reason": "pressure", "firstSeq": first_seq, "lastSeq": last_seq}));
        l.push("compaction/end", json!({"outcome": "applied", "summary": "first summary"}));
        let d1 = l.derived();
        assert_eq!(d1["compactions"], 1);
        assert_eq!(validate_json(&l.json()).contains("\"ok\":true"), true);

        let second = l.plan(json!({"window": 2000, "maxTokens": 300, "force": true}));
        assert_eq!(second["action"], "compact");
        let (first_seq2, last_seq2) = (second["firstSeq"].as_u64().unwrap(), second["lastSeq"].as_u64().unwrap());
        assert!(first_seq2 <= last_seq2, "second range must stay ordered: {first_seq2}..{last_seq2}");
        assert!(
            second["messages"].as_array().unwrap().iter().any(|m| m["content"].as_str().is_some_and(|s| s.contains("first summary"))),
            "the second span includes the first summary: {second}"
        );
        l.push("compaction/start", json!({"reason": "overflow", "firstSeq": first_seq2, "lastSeq": last_seq2}));
        l.push("compaction/end", json!({"outcome": "applied", "summary": "second summary"}));
        let d2 = l.derived();
        assert_eq!(d2["compactions"], 2);
        let msgs = d2["messages"].as_array().unwrap();
        assert_eq!(msgs[0]["role"], "system");
        let history = serde_json::to_string(msgs).unwrap();
        assert!(history.contains("second summary"));
        assert!(!history.contains("first summary"));
        assert_eq!(validate_json(&l.json()).contains("\"ok\":true"), true);
        let after = l.plan(small());
        assert_eq!(after["action"], "none", "{after}");
    }

    #[test]
    fn system_mode_messages_survive_compaction() {
        let mut l = Log::new();
        l.push("turn/start", json!({"mode": "code", "provider": "p", "model": "m"}));
        l.push("step/start", json!({}));
        l.push("user/message", json!({"message": {"role": "user", "content": "first question"}}));
        l.push("system/message", json!({"message": {"role": "system", "content": "Mode changed to plan. Follow the plan."}}));
        l.push("assistant/message", json!({"message": {"role": "assistant", "content": [{"type": "text", "text": "a".repeat(2500)}]}}));
        l.push("step/end", json!({}));
        l.push("turn/end", json!({"reason": "completed"}));
        l.turn("second question", None, 100);

        let plan = l.plan(json!({"window": 2000, "maxTokens": 300, "force": true}));
        assert_eq!(plan["action"], "compact");
        assert!(
            plan["messages"].as_array().unwrap().iter().any(|m| m["role"] == "system" && m["content"].as_str().is_some_and(|c| c.contains("Mode changed"))),
            "the span carries the mode note to the summarizer"
        );
        let (first, last) = (plan["firstSeq"].as_u64().unwrap(), plan["lastSeq"].as_u64().unwrap());
        l.push("compaction/start", json!({"reason": "pressure", "firstSeq": first, "lastSeq": last}));
        l.push("compaction/end", json!({"outcome": "applied", "summary": "first turn"}));

        let d = l.derived();
        let msgs = d["messages"].as_array().unwrap();
        assert_eq!(msgs[0]["role"], "system");
        assert_eq!(msgs[0]["content"], "be brief");
        let summary_idx = msgs.iter().position(|m| m["content"].as_str().is_some_and(|c| c.contains("earlier conversation"))).unwrap();
        let mode_idx = msgs
            .iter()
            .position(|m| m["role"] == "system" && m["content"].as_str().is_some_and(|c| c.contains("Mode changed to plan")))
            .unwrap_or_else(|| panic!("mode system message was dropped: {d}"));
        assert!(summary_idx < mode_idx, "mode note stays after the summary: {d}");
        assert_eq!(validate_json(&l.json()).contains("\"ok\":true"), true);
    }

    #[test]
    fn pruning_invalidates_stale_usage_anchor_and_avoids_compaction() {
        let mut l = Log::new();
        l.push("turn/start", json!({"mode": "ask", "provider": "p", "model": "m"}));
        l.push("step/start", json!({}));
        l.push("user/message", json!({"message": {"role": "user", "content": "read it"}}));
        l.push("assistant/message", json!({"message": {"role": "assistant", "content": [{"type": "toolCall", "id": "c1", "name": "read_file", "arguments": {}}]}}));
        l.push("tool/call", json!({"toolCallId": "c1", "name": "read_file"}));
        l.push("tool/result", json!({"message": {"role": "toolResult", "toolCallId": "c1", "toolName": "read_file", "isError": false, "content": [{"type": "text", "text": "x".repeat(6000)}]}}));
        l.push("step/end", json!({}));
        l.push("step/start", json!({}));
        l.push("assistant/message", json!({"message": {"role": "assistant", "content": [{"type": "text", "text": "ok"}], "usage": {"totalTokens": 1800}}}));
        l.push("step/end", json!({}));
        l.push("turn/end", json!({"reason": "completed"}));
        l.turn("next", None, 1500);

        let before = l.plan(small());
        assert_eq!(before["action"], "prune");
        let before_tokens = before["tokens"].as_u64().unwrap();
        assert!(before_tokens >= before["trigger"].as_u64().unwrap());
        let seqs = before["seqs"].as_array().unwrap().clone();
        l.push("context/prune", json!({"seqs": seqs}));

        let after = l.plan(small());
        assert_eq!(after["action"], "none", "pruning must relieve the stale anchored pressure: {after}");
        let after_tokens = after["tokens"].as_u64().unwrap();
        assert!(after_tokens < before_tokens, "{after_tokens} should be below {before_tokens}");
        assert!(after_tokens < after["trigger"].as_u64().unwrap());
    }

    #[test]
    fn compaction_events_are_rejected_inside_a_turn_or_out_of_order() {
        let mut l = Log::new();
        l.push("turn/start", json!({"mode": "ask", "provider": "p", "model": "m"}));
        l.push("compaction/start", json!({"reason": "pressure", "firstSeq": 1, "lastSeq": 2}));
        assert!(validate_json(&l.json()).contains("BAD_NESTING"));
        let mut l = Log::new();
        l.push("compaction/end", json!({"outcome": "cancelled"}));
        assert!(validate_json(&l.json()).contains("BAD_NESTING"));
        let mut l = Log::new();
        l.push("compaction/start", json!({"reason": "pressure", "firstSeq": 5, "lastSeq": 9}));
        assert!(validate_json(&l.json()).contains("BAD_EVENT"));
    }
}
