//! Session log engine (docs/ARCHITECTURE.md section 11, contract in src/session/types.ts).
//! Pure computation: the host passes `now`, message bodies stay opaque JSON, errors are returned as JSON.

use serde_json::{json, Map, Value};
use std::collections::HashSet;

const FORMAT_VERSION: i64 = 1;
const KNOWN: [&str; 16] = [
    "session/start", "turn/start", "turn/end", "step/start", "step/end", "system/message", "user/message",
    "assistant/message", "assistant/attempt", "tool/call", "tool/result", "approval/asked", "approval/decided",
    "context/prune", "compaction/start", "compaction/end",
];
pub(crate) const PRUNED_TEXT: &str = "[Output pruned to save context. Run the tool again if you need it.]";
pub(crate) const SUMMARY_PREFIX: &str = "[Summary of earlier conversation]\n";
const UNKNOWN_OUTCOME_TEXT: &str = "The outcome of this tool call is unknown because the session was interrupted. Read the current state of the files before trying again.";

pub(crate) struct EngineError {
    pub(crate) code: &'static str,
    pub(crate) message: String,
    pub(crate) seq: Option<u64>,
}

pub(crate) type Res<T> = Result<T, EngineError>;

fn fail<T>(code: &'static str, seq: Option<u64>, message: impl Into<String>) -> Res<T> {
    Err(EngineError { code, message: message.into(), seq })
}

pub(crate) fn error_value(e: &EngineError) -> Value {
    let mut v = json!({"ok": false, "code": e.code, "message": e.message});
    if let Some(seq) = e.seq {
        v["seq"] = json!(seq);
    }
    v
}

pub(crate) fn to_string(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| r#"{"ok":false,"code":"BAD_JSON","message":"serialize failed"}"#.to_string())
}

struct Asked {
    id: String,
    tool: String,
    summary: String,
}

struct Orphan {
    id: String,
    name: String,
}

/// Result of one validating pass over the log; derive and repair read from it.
pub(crate) struct Scan {
    pub(crate) count: u64,
    pub(crate) messages: Vec<Value>,
    /// seq of the event each derived message came from (same length as `messages`).
    pub(crate) msg_seqs: Vec<u64>,
    /// Range of an open compaction/start (first seq, last seq).
    open_compaction: Option<(u64, u64)>,
    compactions: u64,
    /// Seq of the last context/prune that actually replaced tool output; older usage anchors are stale.
    pub(crate) last_prune_seq: Option<u64>,
    turns: Vec<Map<String, Value>>,
    orphans: Vec<Orphan>,
    pending: Vec<Asked>,
    open_turn: bool,
    open_step: bool,
    last_mode: Option<String>,
}

fn str_of<'a>(data: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    data.get(key).and_then(Value::as_str)
}

fn require_str<'a>(data: &'a Map<String, Value>, key: &str, ty: &str, seq: u64) -> Res<&'a str> {
    match str_of(data, key) {
        Some(s) => Ok(s),
        None => fail("BAD_EVENT", Some(seq), format!("{ty}: data.{key} must be a string")),
    }
}

fn require_enum<'a>(data: &'a Map<String, Value>, key: &str, allowed: &[&str], ty: &str, seq: u64) -> Res<&'a str> {
    match str_of(data, key) {
        Some(s) if allowed.contains(&s) => Ok(s),
        _ => fail("BAD_EVENT", Some(seq), format!("{ty}: data.{key} must be one of {}", allowed.join("|"))),
    }
}

fn require_message<'a>(data: &'a Map<String, Value>, role: &str, ty: &str, seq: u64) -> Res<&'a Map<String, Value>> {
    match data.get("message").and_then(Value::as_object) {
        Some(m) if m.get("role").and_then(Value::as_str) == Some(role) => Ok(m),
        _ => fail("BAD_EVENT", Some(seq), format!("{ty}: data.message must be an object with role {role}")),
    }
}

fn nesting(ok: bool, seq: u64, ty: &str, why: &str) -> Res<()> {
    if ok {
        Ok(())
    } else {
        fail("BAD_NESTING", Some(seq), format!("{ty}: {why}"))
    }
}

pub(crate) fn scan(events_json: &str) -> Res<Scan> {
    let parsed: Value = match serde_json::from_str(events_json) {
        Ok(v) => v,
        Err(e) => return fail("BAD_JSON", None, format!("events are not valid JSON: {e}")),
    };
    let Some(events) = parsed.as_array() else {
        return fail("BAD_JSON", None, "events must be a JSON array");
    };

    let mut s = Scan {
        count: events.len() as u64,
        messages: Vec::new(),
        msg_seqs: Vec::new(),
        open_compaction: None,
        compactions: 0,
        last_prune_seq: None,
        turns: Vec::new(),
        orphans: Vec::new(),
        pending: Vec::new(),
        open_turn: false,
        open_step: false,
        last_mode: None,
    };
    let mut asked_ids: HashSet<&str> = HashSet::new();
    let mut decided_ids: HashSet<&str> = HashSet::new();

    for (i, ev) in events.iter().enumerate() {
        let expected = i as u64 + 1;
        let Some(obj) = ev.as_object() else {
            return fail("BAD_JSON", Some(expected), "every event must be a JSON object");
        };
        let seq = match obj.get("seq").and_then(Value::as_u64) {
            Some(n) if n > 0 => n,
            _ => return fail("BAD_EVENT", Some(expected), "seq must be a positive integer"),
        };
        if seq != expected {
            return fail("SEQ_GAP", Some(seq), format!("expected seq {expected}, found {seq}"));
        }
        let Some(ty) = obj.get("type").and_then(Value::as_str) else {
            return fail("BAD_EVENT", Some(seq), "type must be a string");
        };
        if seq == 1 && ty != "session/start" {
            return fail("BAD_EVENT", Some(seq), "the first event must be session/start");
        }
        if !KNOWN.contains(&ty) {
            if obj.get("ignorable") == Some(&Value::Bool(true)) {
                continue;
            }
            return fail("UNKNOWN_EVENT", Some(seq), format!("unknown event type {ty} is not ignorable"));
        }
        if !obj.get("time").map_or(false, Value::is_number) {
            return fail("BAD_EVENT", Some(seq), "time must be a number");
        }
        if obj.get("ignorable").map_or(false, |v| !v.is_boolean()) {
            return fail("BAD_EVENT", Some(seq), "ignorable must be a boolean");
        }
        let Some(data) = obj.get("data").and_then(Value::as_object) else {
            return fail("BAD_EVENT", Some(seq), "data must be an object");
        };

        match ty {
            "session/start" => {
                nesting(seq == 1, seq, ty, "session/start may appear only at seq 1")?;
                let Some(format) = data.get("format").and_then(Value::as_i64) else {
                    return fail("BAD_EVENT", Some(seq), "session/start: data.format must be an integer");
                };
                require_str(data, "workspaceId", ty, seq)?;
                if format > FORMAT_VERSION {
                    return fail("FORMAT_TOO_NEW", Some(seq), format!("session format {format} is newer than supported {FORMAT_VERSION}"));
                }
                if format < 1 {
                    return fail("FORMAT_INVALID", Some(seq), format!("session format {format} is invalid"));
                }
            }
            "turn/start" => {
                let mode = require_enum(data, "mode", &["ask", "plan", "code"], ty, seq)?;
                let provider = require_str(data, "provider", ty, seq)?;
                let model = require_str(data, "model", ty, seq)?;
                nesting(!s.open_turn, seq, ty, "a turn is already open")?;
                nesting(s.open_compaction.is_none(), seq, ty, "a compaction is still open")?;
                s.open_turn = true;
                s.last_mode = Some(mode.to_string());
                let mut t = Map::new();
                t.insert("startSeq".into(), json!(seq));
                t.insert("mode".into(), json!(mode));
                t.insert("provider".into(), json!(provider));
                t.insert("model".into(), json!(model));
                s.turns.push(t);
            }
            "turn/end" => {
                let reason = require_enum(data, "reason", &["completed", "aborted", "error", "interrupted"], ty, seq)?;
                nesting(s.open_turn, seq, ty, "no open turn")?;
                nesting(!s.open_step, seq, ty, "a step is still open")?;
                s.open_turn = false;
                if let Some(t) = s.turns.last_mut() {
                    t.insert("endSeq".into(), json!(seq));
                    t.insert("reason".into(), json!(reason));
                }
            }
            "step/start" => {
                nesting(s.open_turn, seq, ty, "no open turn")?;
                nesting(!s.open_step, seq, ty, "a step is already open")?;
                s.open_step = true;
            }
            "step/end" => {
                nesting(s.open_step, seq, ty, "no open step")?;
                s.open_step = false;
            }
            "system/message" | "user/message" | "assistant/message" | "assistant/attempt" | "tool/result" => {
                let role = match ty {
                    "system/message" => "system",
                    "user/message" => "user",
                    "tool/result" => "toolResult",
                    _ => "assistant",
                };
                let message = require_message(data, role, ty, seq)?;
                if ty == "tool/result" {
                    match message.get("toolCallId").and_then(Value::as_str) {
                        // A result answers the earliest unanswered call with its id, so ids reused across turns still pair up.
                        Some(id) => {
                            if let Some(i) = s.orphans.iter().position(|o| o.id == id) {
                                s.orphans.remove(i);
                            }
                        }
                        None => return fail("BAD_EVENT", Some(seq), "tool/result: message.toolCallId must be a string"),
                    }
                }
                // The leading system message at seq 2 is the one event allowed outside a step.
                nesting(s.open_step || (ty == "system/message" && seq == 2), seq, ty, "requires an open step")?;
                if ty != "assistant/attempt" {
                    s.messages.push(data["message"].clone());
                    s.msg_seqs.push(seq);
                }
                if ty == "assistant/message" {
                    for p in data["message"].get("content").and_then(Value::as_array).into_iter().flatten() {
                        if let (Some("toolCall"), Some(id), Some(name)) = (
                            p.get("type").and_then(Value::as_str),
                            p.get("id").and_then(Value::as_str),
                            p.get("name").and_then(Value::as_str),
                        ) {
                            s.orphans.push(Orphan { id: id.to_string(), name: name.to_string() });
                        }
                    }
                }
            }
            "tool/call" => {
                require_str(data, "toolCallId", ty, seq)?;
                require_str(data, "name", ty, seq)?;
                nesting(s.open_step, seq, ty, "requires an open step")?;
            }
            "approval/asked" => {
                let id = require_str(data, "approvalId", ty, seq)?;
                let tool = require_str(data, "tool", ty, seq)?;
                require_str(data, "argsHash", ty, seq)?;
                let summary = require_str(data, "summary", ty, seq)?;
                if data.get("revision").and_then(Value::as_i64).is_none() {
                    return fail("BAD_EVENT", Some(seq), "approval/asked: data.revision must be an integer");
                }
                nesting(s.open_step, seq, ty, "requires an open step")?;
                if !asked_ids.insert(id) {
                    return fail("BAD_EVENT", Some(seq), format!("approval/asked: duplicate approvalId {id}"));
                }
                s.pending.push(Asked { id: id.to_string(), tool: tool.to_string(), summary: summary.to_string() });
            }
            "approval/decided" => {
                let id = require_str(data, "approvalId", ty, seq)?;
                require_enum(data, "outcome", &["allowed-once", "rejected", "cancelled", "unavailable"], ty, seq)?;
                nesting(s.open_step, seq, ty, "requires an open step")?;
                if !asked_ids.contains(id) || !decided_ids.insert(id) {
                    return fail("BAD_EVENT", Some(seq), format!("approval/decided: {id} was not asked or is already decided"));
                }
                s.pending.retain(|a| a.id != id);
            }
            "context/prune" => {
                nesting(!s.open_turn && s.open_compaction.is_none(), seq, ty, "allowed only between turns")?;
                let Some(list) = data.get("seqs").and_then(Value::as_array) else {
                    return fail("BAD_EVENT", Some(seq), "context/prune: data.seqs must be an array");
                };
                let mut targets: HashSet<u64> = HashSet::new();
                for item in list {
                    match item.as_u64() {
                        Some(n) if n < seq => targets.insert(n),
                        _ => return fail("BAD_EVENT", Some(seq), "context/prune: seqs must be earlier event numbers"),
                    };
                }
                let mut pruned = false;
                for (i, m) in s.messages.iter_mut().enumerate() {
                    if m.get("role").and_then(Value::as_str) == Some("toolResult") && targets.contains(&s.msg_seqs[i]) {
                        let placeholder = json!([{"type": "text", "text": PRUNED_TEXT}]);
                        if m.get("content") != Some(&placeholder) {
                            m["content"] = placeholder;
                            pruned = true;
                        }
                    }
                }
                if pruned {
                    s.last_prune_seq = Some(seq);
                }
            }
            "compaction/start" => {
                nesting(!s.open_turn && s.open_compaction.is_none(), seq, ty, "allowed only between turns, one at a time")?;
                require_enum(data, "reason", &["pressure", "overflow"], ty, seq)?;
                let (Some(first), Some(last)) = (data.get("firstSeq").and_then(Value::as_u64), data.get("lastSeq").and_then(Value::as_u64)) else {
                    return fail("BAD_EVENT", Some(seq), "compaction/start: firstSeq and lastSeq must be integers");
                };
                if first == 0 || first > last || last >= seq {
                    return fail("BAD_EVENT", Some(seq), "compaction/start: the range must be earlier events, first <= last");
                }
                s.open_compaction = Some((first, last));
            }
            "compaction/end" => {
                nesting(s.open_compaction.is_some(), seq, ty, "no open compaction")?;
                let outcome = require_enum(data, "outcome", &["applied", "cancelled"], ty, seq)?;
                let (first, last) = s.open_compaction.take().unwrap_or((0, 0));
                if outcome == "applied" {
                    let summary = require_str(data, "summary", ty, seq)?;
                    let in_range: Vec<bool> = s.msg_seqs.iter().map(|q| *q >= first && *q <= last).collect();
                    let Some(start_at) = in_range.iter().position(|hit| *hit) else {
                        return fail("BAD_EVENT", Some(seq), "compaction/end: the range holds no messages");
                    };
                    // System messages (such as mode-change notes) stay in history in their original order.
                    let removed: Vec<bool> = s.messages.iter().enumerate()
                        .map(|(i, m)| in_range[i] && m.get("role").and_then(Value::as_str) != Some("system"))
                        .collect();
                    let first_removed = removed.iter().position(|hit| *hit);
                    let insert_at = first_removed.unwrap_or(start_at);
                    // Tag the summary with the first replaced seq so msg_seqs remains monotonic across compactions.
                    let summary_seq = first_removed.map_or(s.msg_seqs[start_at], |i| s.msg_seqs[i]);
                    let time = obj.get("time").cloned().unwrap_or(json!(0));
                    let summary_msg = json!({"role": "user", "content": format!("{SUMMARY_PREFIX}{summary}"), "timestamp": time});
                    let mut messages = Vec::with_capacity(s.messages.len() + 1);
                    let mut seqs = Vec::with_capacity(s.msg_seqs.len() + 1);
                    for (i, m) in s.messages.into_iter().enumerate() {
                        if i == insert_at {
                            messages.push(summary_msg.clone());
                            seqs.push(summary_seq);
                        }
                        if removed[i] {
                            continue;
                        }
                        messages.push(m);
                        seqs.push(s.msg_seqs[i]);
                    }
                    s.messages = messages;
                    s.msg_seqs = seqs;
                    s.compactions += 1;
                }
            }
            _ => unreachable!("KNOWN types are all handled"),
        }
    }

    Ok(s)
}

pub fn validate_json(events_json: &str) -> String {
    let v = match scan(events_json) {
        Ok(s) => json!({"ok": true, "count": s.count, "nextSeq": s.count + 1}),
        Err(e) => error_value(&e),
    };
    to_string(&v)
}

pub fn derive_json(events_json: &str) -> String {
    let v = match scan(events_json) {
        Ok(s) => {
            let mut out = json!({
                "ok": true,
                "messages": s.messages,
                "turns": s.turns,
                "orphans": s.orphans.iter().map(|o| json!({"toolCallId": o.id, "name": o.name})).collect::<Vec<_>>(),
                "pendingApprovals": s.pending.iter()
                    .map(|a| json!({"approvalId": a.id, "tool": a.tool, "summary": a.summary}))
                    .collect::<Vec<_>>(),
                "open": {"turn": s.open_turn, "step": s.open_step},
                "nextSeq": s.count + 1,
            });
            // Added only when present, so logs without compaction derive exactly as before.
            if s.open_compaction.is_some() {
                out["open"]["compaction"] = json!(true);
            }
            if s.compactions > 0 {
                out["compactions"] = json!(s.compactions);
            }
            if let Some(mode) = &s.last_mode {
                out["lastMode"] = json!(mode);
            }
            out
        }
        Err(e) => error_value(&e),
    };
    to_string(&v)
}

pub fn repair_json(events_json: &str, now_ms: f64) -> String {
    let s = match scan(events_json) {
        Ok(s) => s,
        Err(e) => return to_string(&error_value(&e)),
    };
    let now = now_ms as i64;
    let mut seq = s.count + 1;
    let mut append: Vec<Value> = Vec::new();
    let mut push = |ty: &str, data: Value| {
        append.push(json!({"seq": seq, "type": ty, "time": now, "data": data}));
        seq += 1;
    };

    // A compaction that never ended changed nothing in the derived history; close the bracket.
    if s.open_compaction.is_some() {
        push("compaction/end", json!({"outcome": "cancelled"}));
    }
    let (mut open_turn, mut open_step) = (s.open_turn, s.open_step);
    // Results and decisions are only legal inside a step, so open one if the log was cut outside it.
    if (!s.orphans.is_empty() || !s.pending.is_empty()) && !open_step {
        if !open_turn {
            let mode = s.last_mode.as_deref().unwrap_or("ask");
            push("turn/start", json!({"mode": mode, "provider": "unknown", "model": "unknown"}));
            open_turn = true;
        }
        push("step/start", json!({}));
        open_step = true;
    }
    for o in &s.orphans {
        let message = json!({
            "role": "toolResult",
            "toolCallId": o.id,
            "toolName": o.name,
            "content": [{"type": "text", "text": UNKNOWN_OUTCOME_TEXT}],
            "isError": true,
            "details": {"code": "TOOL_OUTCOME_UNKNOWN"},
            "timestamp": now,
        });
        push("tool/result", json!({"message": message}));
    }
    for a in &s.pending {
        push("approval/decided", json!({"approvalId": a.id, "outcome": "cancelled"}));
    }
    if open_step {
        push("step/end", json!({}));
    }
    if open_turn {
        push("turn/end", json!({"reason": "interrupted"}));
    }
    to_string(&json!({"ok": true, "append": append}))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: f64 = 1766000000000.0;

    fn ev(seq: u64, ty: &str, data: Value) -> Value {
        json!({"seq": seq, "type": ty, "time": 1, "data": data})
    }
    fn start() -> Value {
        ev(1, "session/start", json!({"format": 1, "workspaceId": "ws"}))
    }
    fn turn(seq: u64) -> Value {
        ev(seq, "turn/start", json!({"mode": "code", "provider": "p", "model": "m"}))
    }
    fn user(seq: u64) -> Value {
        ev(seq, "user/message", json!({"message": {"role": "user", "content": "hi", "timestamp": 1}}))
    }
    fn assistant_call(seq: u64, id: &str) -> Value {
        ev(seq, "assistant/message", json!({"message": {"role": "assistant", "content": [{"type": "toolCall", "id": id, "name": "read_file", "arguments": {}}], "timestamp": 1}}))
    }
    fn run(f: fn(&str) -> String, events: &[Value]) -> Value {
        serde_json::from_str(&f(&Value::Array(events.to_vec()).to_string())).unwrap()
    }
    fn code(events: &[Value]) -> String {
        let v = run(validate_json, events);
        assert_eq!(v["ok"], json!(false), "expected failure: {v}");
        v["code"].as_str().unwrap().to_string()
    }
    fn repair(events: &[Value]) -> Value {
        serde_json::from_str(&repair_json(&Value::Array(events.to_vec()).to_string(), NOW)).unwrap()
    }
    fn append_of(r: &Value) -> Vec<Value> {
        r["append"].as_array().unwrap().clone()
    }
    fn types(r: &Value) -> Vec<String> {
        append_of(r).iter().map(|e| e["type"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn empty_and_start_only() {
        assert_eq!(run(validate_json, &[]), json!({"ok": true, "count": 0, "nextSeq": 1}));
        assert_eq!(run(validate_json, &[start()]), json!({"ok": true, "count": 1, "nextSeq": 2}));
        let d = run(derive_json, &[start()]);
        assert_eq!(d["messages"], json!([]));
        assert_eq!(d["open"], json!({"turn": false, "step": false}));
        assert!(d.get("lastMode").is_none());
        assert_eq!(d["nextSeq"], json!(2));
        assert_eq!(repair(&[]), json!({"ok": true, "append": []}));
        assert_eq!(repair(&[start()]), json!({"ok": true, "append": []}));
    }

    #[test]
    fn bad_json() {
        assert_eq!(serde_json::from_str::<Value>(&validate_json("nope")).unwrap()["code"], "BAD_JSON");
        assert_eq!(serde_json::from_str::<Value>(&validate_json("{}")).unwrap()["code"], "BAD_JSON");
        assert_eq!(code(&[json!(5)]), "BAD_JSON");
    }

    #[test]
    fn envelope_errors() {
        assert_eq!(code(&[json!({"seq": 0, "type": "session/start", "time": 1, "data": {}})]), "BAD_EVENT");
        assert_eq!(code(&[json!({"seq": 1, "type": "session/start", "time": "x", "data": {}})]), "BAD_EVENT");
        assert_eq!(code(&[json!({"seq": 1, "type": "session/start", "time": 1, "data": []})]), "BAD_EVENT");
        assert_eq!(code(&[json!({"seq": 1, "type": 3, "time": 1, "data": {}})]), "BAD_EVENT");
        let mut s = start();
        s["ignorable"] = json!("yes");
        assert_eq!(code(&[s]), "BAD_EVENT");
    }

    #[test]
    fn seq_gap() {
        assert_eq!(code(&[start(), turn(3)]), "SEQ_GAP");
        assert_eq!(code(&[start(), start()]), "SEQ_GAP");
    }

    #[test]
    fn first_event_and_format() {
        assert_eq!(code(&[turn(1)]), "BAD_EVENT");
        assert_eq!(code(&[ev(1, "session/start", json!({"format": 2, "workspaceId": "w"}))]), "FORMAT_TOO_NEW");
        assert_eq!(code(&[ev(1, "session/start", json!({"format": 0, "workspaceId": "w"}))]), "FORMAT_INVALID");
        assert_eq!(code(&[ev(1, "session/start", json!({"format": "1", "workspaceId": "w"}))]), "BAD_EVENT");
        assert_eq!(code(&[ev(1, "session/start", json!({"format": 1}))]), "BAD_EVENT");
        assert_eq!(code(&[start(), ev(2, "session/start", json!({"format": 1, "workspaceId": "w"}))]), "BAD_NESTING");
    }

    #[test]
    fn unknown_types() {
        let mut ignorable = ev(2, "future/x", json!({"a": 1}));
        ignorable["ignorable"] = json!(true);
        assert_eq!(run(validate_json, &[start(), ignorable.clone()]), json!({"ok": true, "count": 2, "nextSeq": 3}));
        // Skipped entirely: not validated (data is not even an object), not derived.
        let mut loose = json!({"seq": 2, "type": "future/y", "ignorable": true});
        loose["data"] = json!(7);
        assert_eq!(run(validate_json, &[start(), loose])["ok"], json!(true));
        // Still counted for contiguity.
        let mut gap = ignorable.clone();
        gap["seq"] = json!(3);
        assert_eq!(code(&[start(), gap]), "SEQ_GAP");
        assert_eq!(code(&[start(), ev(2, "future/x", json!({}))]), "UNKNOWN_EVENT");
        let mut not_true = ignorable;
        not_true["ignorable"] = json!(false);
        assert_eq!(code(&[start(), not_true]), "UNKNOWN_EVENT");
    }

    #[test]
    fn per_type_data_checks() {
        let bad = |t: &str, d: Value| code(&[start(), turn(2), ev(3, "step/start", json!({})), ev(4, t, d)]);
        assert_eq!(code(&[start(), ev(2, "turn/start", json!({"mode": "x", "provider": "p", "model": "m"}))]), "BAD_EVENT");
        assert_eq!(code(&[start(), ev(2, "turn/start", json!({"mode": "ask", "model": "m"}))]), "BAD_EVENT");
        assert_eq!(code(&[start(), ev(2, "turn/start", json!({"mode": "ask", "provider": "p"}))]), "BAD_EVENT");
        assert_eq!(code(&[start(), turn(2), ev(3, "turn/end", json!({"reason": "nope"}))]), "BAD_EVENT");
        assert_eq!(bad("user/message", json!({"message": {"role": "assistant"}})), "BAD_EVENT");
        assert_eq!(bad("user/message", json!({})), "BAD_EVENT");
        assert_eq!(bad("assistant/attempt", json!({"message": {"role": "user"}})), "BAD_EVENT");
        assert_eq!(bad("tool/result", json!({"message": {"role": "toolResult"}})), "BAD_EVENT");
        assert_eq!(bad("tool/call", json!({"toolCallId": "a"})), "BAD_EVENT");
        assert_eq!(bad("approval/asked", json!({"approvalId": "a", "tool": "t", "argsHash": "h", "summary": "s", "revision": "1"})), "BAD_EVENT");
        assert_eq!(bad("approval/decided", json!({"approvalId": "a", "outcome": "maybe"})), "BAD_EVENT");
        assert_eq!(bad("approval/decided", json!({"approvalId": "never-asked", "outcome": "rejected"})), "BAD_EVENT");
    }

    #[test]
    fn approval_ids() {
        let asked = |seq| ev(seq, "approval/asked", json!({"approvalId": "a", "tool": "t", "argsHash": "h", "revision": 1, "summary": "s"}));
        let decided = |seq| ev(seq, "approval/decided", json!({"approvalId": "a", "outcome": "allowed-once"}));
        let head = [start(), turn(2), ev(3, "step/start", json!({}))];
        let with = |tail: Vec<Value>| [head.to_vec(), tail].concat();
        assert_eq!(code(&with(vec![asked(4), asked(5)])), "BAD_EVENT");
        assert_eq!(code(&with(vec![asked(4), decided(5), decided(6)])), "BAD_EVENT");
        assert_eq!(run(validate_json, &with(vec![asked(4), decided(5)]))["ok"], json!(true));
    }

    #[test]
    fn nesting_violations() {
        let step = |seq| ev(seq, "step/start", json!({}));
        let end_step = |seq| ev(seq, "step/end", json!({}));
        let end_turn = |seq| ev(seq, "turn/end", json!({"reason": "completed"}));
        assert_eq!(code(&[start(), turn(2), turn(3)]), "BAD_NESTING");
        assert_eq!(code(&[start(), step(2)]), "BAD_NESTING");
        assert_eq!(code(&[start(), turn(2), step(3), step(4)]), "BAD_NESTING");
        assert_eq!(code(&[start(), turn(2), end_step(3)]), "BAD_NESTING");
        assert_eq!(code(&[start(), end_turn(2)]), "BAD_NESTING");
        assert_eq!(code(&[start(), turn(2), step(3), end_turn(4)]), "BAD_NESTING");
        // Messages and tools outside a step.
        assert_eq!(code(&[start(), user(2)]), "BAD_NESTING");
        assert_eq!(code(&[start(), turn(2), user(3)]), "BAD_NESTING");
        assert_eq!(code(&[start(), turn(2), ev(3, "tool/call", json!({"toolCallId": "a", "name": "n"}))]), "BAD_NESTING");
        assert_eq!(code(&[start(), turn(2), ev(3, "approval/asked", json!({"approvalId": "a", "tool": "t", "argsHash": "h", "revision": 1, "summary": "s"}))]), "BAD_NESTING");
    }

    #[test]
    fn leading_system_message_exception() {
        let sys = |seq| ev(seq, "system/message", json!({"message": {"role": "system", "content": "s", "timestamp": 1}}));
        assert_eq!(run(validate_json, &[start(), sys(2)])["ok"], json!(true));
        // Only seq 2 is exempt.
        assert_eq!(code(&[start(), turn(2), sys(3)]), "BAD_NESTING");
        assert_eq!(code(&[start(), ev(2, "future/x", json!({})).as_object().map(|_| {
            let mut e = ev(2, "future/x", json!({}));
            e["ignorable"] = json!(true);
            e
        }).unwrap(), sys(3)]), "BAD_NESTING");
        // Inside a step a system message is a normal mid-session announcement.
        let ok = [start(), turn(2), ev(3, "step/start", json!({})), sys(4)];
        assert_eq!(run(validate_json, &ok)["ok"], json!(true));
    }

    #[test]
    fn open_turn_and_step_are_not_errors() {
        let log = [start(), turn(2), ev(3, "step/start", json!({}))];
        let d = run(derive_json, &log);
        assert_eq!(d["open"], json!({"turn": true, "step": true}));
        assert_eq!(d["turns"], json!([{"startSeq": 2, "mode": "code", "provider": "p", "model": "m"}]));
    }

    #[test]
    fn derive_orphan_edge_cases() {
        let step = ev(3, "step/start", json!({}));
        // String content and missing content carry no tool calls; malformed parts are ignored.
        let strings = ev(4, "assistant/message", json!({"message": {"role": "assistant", "content": "text"}}));
        let missing = ev(5, "assistant/message", json!({"message": {"role": "assistant"}}));
        let malformed = ev(6, "assistant/message", json!({"message": {"role": "assistant", "content": [{"type": "toolCall", "id": 1, "name": "x"}, {"type": "text"}]}}));
        let d = run(derive_json, &[start(), turn(2), step, strings, missing, malformed]);
        assert_eq!(d["orphans"], json!([]));
        assert_eq!(d["messages"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn reused_tool_call_ids_pair_results_in_order() {
        // A provider (or a mock) may reuse an id in a later turn: the earlier result must not hide the later orphan.
        let r = ev(5, "tool/result", json!({"message": {"role": "toolResult", "toolCallId": "c1", "content": []}}));
        let first = [start(), turn(2), ev(3, "step/start", json!({})), assistant_call(4, "c1"), r];
        let mut events = first.to_vec();
        events.extend([ev(6, "step/end", json!({})), ev(7, "turn/end", json!({"reason": "completed"})), turn(8), ev(9, "step/start", json!({})), assistant_call(10, "c1")]);
        let d = run(derive_json, &events);
        assert_eq!(d["orphans"], json!([{"toolCallId": "c1", "name": "read_file"}]));
    }

    #[test]
    fn derive_matches_result_anywhere_and_excludes_attempts() {
        let step = ev(3, "step/start", json!({}));
        let attempt = ev(4, "assistant/attempt", json!({"message": {"role": "assistant", "content": [{"type": "toolCall", "id": "x", "name": "n"}]}}));
        let a = assistant_call(5, "c1");
        let b = assistant_call(6, "c2");
        let r = ev(7, "tool/result", json!({"message": {"role": "toolResult", "toolCallId": "c2", "content": []}}));
        let d = run(derive_json, &[start(), turn(2), step, attempt, a, b, r]);
        // The attempt's tool call is not an orphan and the attempt is not in history.
        assert_eq!(d["orphans"], json!([{"toolCallId": "c1", "name": "read_file"}]));
        assert_eq!(d["messages"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn derive_reports_validation_errors() {
        let d = run(derive_json, &[start(), turn(3)]);
        assert_eq!(d["code"], "SEQ_GAP");
        assert_eq!(d["seq"], json!(3));
        assert_eq!(serde_json::from_str::<Value>(&repair_json("[", NOW)).unwrap()["code"], "BAD_JSON");
    }

    #[test]
    fn repair_order_and_idempotence() {
        let log: Vec<Value> = serde_json::from_str(include_str!("../tests/fixtures/session/crashed-mid-tool.events.json")).unwrap();
        let r = repair(&log);
        assert_eq!(types(&r), ["tool/result", "approval/decided", "step/end", "turn/end"]);
        assert_eq!(append_of(&r)[0]["seq"], json!(9));
        let full = [log, append_of(&r)].concat();
        assert_eq!(run(validate_json, &full)["ok"], json!(true));
        let d = run(derive_json, &full);
        assert_eq!(d["orphans"], json!([]));
        assert_eq!(d["pendingApprovals"], json!([]));
        assert_eq!(d["open"], json!({"turn": false, "step": false}));
        assert_eq!(repair(&full), json!({"ok": true, "append": []}));
    }

    #[test]
    fn repair_closes_open_step_and_turn_without_orphans() {
        let log = [start(), turn(2), ev(3, "step/start", json!({}))];
        let r = repair(&log);
        assert_eq!(types(&r), ["step/end", "turn/end"]);
        assert_eq!(repair(&[log.to_vec(), append_of(&r)].concat()), json!({"ok": true, "append": []}));
        let r2 = repair(&[start(), turn(2)]);
        assert_eq!(types(&r2), ["turn/end"]);
    }

    #[test]
    fn repair_log_cut_mid_step_opens_a_step() {
        // Step closed (by a failure path) but the tool call has no result: turn open.
        let log = [start(), turn(2), ev(3, "step/start", json!({})), assistant_call(4, "c1"), ev(5, "step/end", json!({}))];
        let r = repair(&log);
        assert_eq!(types(&r), ["step/start", "tool/result", "step/end", "turn/end"]);
        let full = [log.to_vec(), append_of(&r)].concat();
        assert_eq!(run(validate_json, &full)["ok"], json!(true));
        assert_eq!(repair(&full), json!({"ok": true, "append": []}));

        // Turn closed too: a synthetic turn with the last mode is opened.
        let log = [
            start(), turn(2), ev(3, "step/start", json!({})), assistant_call(4, "c1"), ev(5, "step/end", json!({})),
            ev(6, "turn/end", json!({"reason": "error"})),
        ];
        let r = repair(&log);
        assert_eq!(types(&r), ["turn/start", "step/start", "tool/result", "step/end", "turn/end"]);
        let first = &append_of(&r)[0];
        assert_eq!(first["data"], json!({"mode": "code", "provider": "unknown", "model": "unknown"}));
        let full = [log.to_vec(), append_of(&r)].concat();
        assert_eq!(run(validate_json, &full)["ok"], json!(true));
        assert_eq!(repair(&full), json!({"ok": true, "append": []}));
    }

    #[test]
    fn repair_result_shape() {
        let log = [start(), turn(2), ev(3, "step/start", json!({})), assistant_call(4, "c1")];
        let e = &append_of(&repair(&log))[0];
        assert_eq!(e["time"], json!(1766000000000_i64));
        assert_eq!(e["data"]["message"]["details"], json!({"code": "TOOL_OUTCOME_UNKNOWN"}));
        assert_eq!(e["data"]["message"]["isError"], json!(true));
        assert_eq!(e["data"]["message"]["timestamp"], json!(1766000000000_i64));
    }

    fn fixture(events: &str, derive: &str, repair_expected: Option<&str>) {
        let derived: Value = serde_json::from_str(&derive_json(events)).unwrap();
        assert_eq!(derived, serde_json::from_str::<Value>(derive).unwrap());
        if let Some(expected) = repair_expected {
            let got: Value = serde_json::from_str(&repair_json(events, 1766000000000.0)).unwrap();
            assert_eq!(got, serde_json::from_str::<Value>(expected).unwrap());
        }
    }

    #[test]
    fn fixture_basic_turn() {
        fixture(
            include_str!("../tests/fixtures/session/basic-turn.events.json"),
            include_str!("../tests/fixtures/session/basic-turn.derive.json"),
            Some(include_str!("../tests/fixtures/session/basic-turn.repair.json")),
        );
    }

    #[test]
    fn fixture_crashed_mid_tool() {
        fixture(
            include_str!("../tests/fixtures/session/crashed-mid-tool.events.json"),
            include_str!("../tests/fixtures/session/crashed-mid-tool.derive.json"),
            Some(include_str!("../tests/fixtures/session/crashed-mid-tool.repair.json")),
        );
    }

    #[test]
    fn fixture_compaction() {
        fixture(
            include_str!("../tests/fixtures/session/compaction.events.json"),
            include_str!("../tests/fixtures/session/compaction.derive.json"),
            Some(include_str!("../tests/fixtures/session/compaction.repair.json")),
        );
    }

    #[test]
    fn fixture_attempt_and_ignorable() {
        fixture(
            include_str!("../tests/fixtures/session/with-attempt-and-ignorable.events.json"),
            include_str!("../tests/fixtures/session/with-attempt-and-ignorable.derive.json"),
            Some(include_str!("../tests/fixtures/session/with-attempt-and-ignorable.repair.json")),
        );
    }
}
