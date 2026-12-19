//! Replay tests (docs/HARNESS-REFERENCE-PLAN.md Phase F).
//!
//! A recording in `tests/recordings/*.json` is a session log exactly as the host wrote it, the workspace it started from,
//! and what must come out: the final file tree, the derived model history, and what the context planner says at chosen
//! points. Nothing here touches a network or a key; the "model" is the assistant events already in the log.
//!
//! Each recording is checked four ways:
//!   1. the whole log validates and derives the expected history;
//!   2. applying its tool calls in order to the starting tree gives the expected tree;
//!   3. the session could have been cut after ANY event: repairing that prefix must always give a valid, closed log;
//!   4. the context planner gives the expected answer at each listed point.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use studio_core::context::plan_json;
use studio_core::session::{derive_json, repair_json, validate_json};

type Tree = BTreeMap<String, String>;

fn parse(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or_else(|e| panic!("engine returned invalid JSON ({e}): {s}"))
}

fn tree_of(v: &Value) -> Tree {
    v.as_object().expect("a file tree is an object").iter().map(|(k, c)| (k.clone(), c.as_str().unwrap().to_string())).collect()
}

/// The effect of the file tools on a tree. This is the replay's only "host" logic, kept to the four tools that change files.
fn apply(tree: &mut Tree, tool: &str, args: &Value) {
    let path = |key: &str| args[key].as_str().unwrap_or_else(|| panic!("{tool}: {key} missing")).to_string();
    match tool {
        "write_file" => { tree.insert(path("path"), path("content")); }
        "delete_file" => { tree.remove(&path("path")); }
        "move_file" => {
            let body = tree.remove(&path("from")).unwrap_or_else(|| panic!("move_file: {} does not exist", path("from")));
            tree.insert(path("to"), body);
        }
        "propose_patch" => {
            for op in args["operations"].as_array().expect("operations") {
                let kind = op["type"].as_str().unwrap();
                let sub = match kind { "put" => "write_file", "delete" => "delete_file", "move" => "move_file", other => panic!("unknown operation {other}") };
                apply(tree, sub, op);
            }
        }
        _ => {}
    }
}

/// Walk the log like the host did: a mutating call counts only if its result is not an error and the approval was allowed.
fn replay_tree(before: &Tree, events: &[Value]) -> Tree {
    let mut tree = before.clone();
    let mut calls: Vec<(String, String, Value)> = Vec::new(); // id, tool, args
    let mut approved = false;
    for e in events {
        let data = &e["data"];
        match e["type"].as_str().unwrap() {
            "assistant/message" => {
                for part in data["message"]["content"].as_array().into_iter().flatten() {
                    if part["type"] == "toolCall" {
                        calls.push((part["id"].as_str().unwrap().into(), part["name"].as_str().unwrap().into(), part["arguments"].clone()));
                    }
                }
            }
            "approval/decided" => approved = data["outcome"] == "allowed-once",
            "tool/result" => {
                let id = data["message"]["toolCallId"].as_str().unwrap();
                let at = calls.iter().position(|c| c.0 == id).unwrap_or_else(|| panic!("result for unknown call {id}"));
                let (_, tool, args) = calls.remove(at);
                let asks = matches!(tool.as_str(), "write_file" | "delete_file" | "move_file" | "propose_patch");
                if data["message"]["isError"] == false && (!asks || approved) {
                    apply(&mut tree, &tool, &args);
                }
                if asks {
                    approved = false;
                }
            }
            _ => {}
        }
    }
    tree
}

fn text_of(message: &Value) -> String {
    match &message["content"] {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join(""),
        _ => String::new(),
    }
}

fn check_recording(name: &str, doc: &Value) {
    let ctx = |what: &str| format!("[{name}] {what}");
    let events = doc["events"].as_array().expect("events").clone();
    let whole = Value::Array(events.clone()).to_string();
    let expect = &doc["expect"];

    // 1. The full log validates and derives the expected history.
    let v = parse(&validate_json(&whole));
    assert_eq!(v["ok"], true, "{}: {v}", ctx("log must validate"));
    let d = parse(&derive_json(&whole));
    assert_eq!(d["ok"], true, "{}: {d}", ctx("log must derive"));
    assert_eq!(derive_json(&whole), derive_json(&whole), "{}", ctx("derive must be deterministic"));
    let messages = d["messages"].as_array().unwrap();
    let roles: Vec<&str> = messages.iter().map(|m| m["role"].as_str().unwrap()).collect();
    assert_eq!(json!(roles), expect["roles"], "{}", ctx("derived roles"));
    assert_eq!(d["turns"].as_array().unwrap().len() as u64, expect["turns"].as_u64().unwrap(), "{}", ctx("turn count"));
    assert_eq!(d["compactions"].as_u64().unwrap_or(0), expect["compactions"].as_u64().unwrap(), "{}", ctx("compaction count"));
    assert_eq!(d["nextSeq"], expect["nextSeq"], "{}", ctx("next seq"));
    assert_eq!(d["open"]["turn"], expect["open"]["turn"], "{}", ctx("open turn"));
    assert_eq!(d["open"]["step"], expect["open"]["step"], "{}", ctx("open step"));
    if let Some(n) = expect["pendingApprovals"].as_u64() {
        assert_eq!(d["pendingApprovals"].as_array().unwrap().len() as u64, n, "{}", ctx("pending approvals"));
    }
    if let Some(n) = expect["orphans"].as_u64() {
        assert_eq!(d["orphans"].as_array().unwrap().len() as u64, n, "{}", ctx("tool calls without a result"));
    }
    if let Some(t) = expect["lastAssistantText"].as_str() {
        let last = messages.iter().rev().find(|m| m["role"] == "assistant").unwrap();
        assert_eq!(text_of(last), t, "{}", ctx("last assistant text"));
    }
    if let Some(t) = expect["firstUserText"].as_str() {
        let first = messages.iter().find(|m| m["role"] == "user").unwrap();
        assert_eq!(text_of(first), t, "{}", ctx("first user message"));
    }
    // Every tool call in the derived history is answered by a result with the same id, right after the assistant that made it.
    for (i, m) in messages.iter().enumerate().filter(|(_, m)| m["role"] == "assistant") {
        let ids: Vec<&str> = m["content"].as_array().into_iter().flatten().filter(|p| p["type"] == "toolCall").map(|p| p["id"].as_str().unwrap()).collect();
        let answered: Vec<&str> = messages[i + 1..].iter().take_while(|n| n["role"] == "toolResult").map(|n| n["toolCallId"].as_str().unwrap()).collect();
        assert_eq!(ids, answered, "{}", ctx("each tool call is answered in order right after its assistant message"));
    }

    // 2. The final file tree.
    if let Some(files) = expect.get("files") {
        let before = tree_of(&doc["workspaceBefore"]);
        assert_eq!(replay_tree(&before, &events), tree_of(files), "{}", ctx("final workspace tree"));
    }

    // 3. Cut the session after every event: repairing the prefix must give a valid log with nothing left open.
    for cut in 1..=events.len() {
        let prefix = Value::Array(events[..cut].to_vec()).to_string();
        let ok = parse(&validate_json(&prefix));
        assert_eq!(ok["ok"], true, "{}: {ok}", ctx(&format!("prefix of {cut} events must validate")));
        let fixed = parse(&repair_json(&prefix, 1_766_000_999_000.0));
        assert_eq!(fixed["ok"], true, "{}: {fixed}", ctx(&format!("prefix of {cut} events must repair")));
        let mut repaired = events[..cut].to_vec();
        repaired.extend(fixed["append"].as_array().unwrap().iter().cloned());
        let after = Value::Array(repaired).to_string();
        let v = parse(&validate_json(&after));
        assert_eq!(v["ok"], true, "{}: {v}", ctx(&format!("repaired prefix of {cut} events must validate")));
        let d = parse(&derive_json(&after));
        assert_eq!(d["open"]["turn"], false, "{}", ctx(&format!("repair leaves no open turn after {cut} events")));
        assert_eq!(d["open"]["step"], false, "{}", ctx(&format!("repair leaves no open step after {cut} events")));
        assert!(d["open"].get("compaction").is_none(), "{}", ctx(&format!("repair leaves no open compaction after {cut} events")));
        assert_eq!(d["orphans"].as_array().unwrap().len(), 0, "{}", ctx(&format!("repair answers every tool call after {cut} events")));
        assert_eq!(d["pendingApprovals"].as_array().unwrap().len(), 0, "{}", ctx(&format!("repair decides every approval after {cut} events")));
    }

    // 4. What the context planner says at chosen points of the session.
    for check in doc["contextChecks"].as_array().into_iter().flatten() {
        let after = check["afterSeq"].as_u64().unwrap() as usize;
        let prefix = Value::Array(events[..after].to_vec()).to_string();
        let plan = parse(&plan_json(&prefix, &check["params"].to_string()));
        assert_eq!(plan["ok"], true, "{}: {plan}", ctx("plan"));
        let want = &check["expect"];
        let here = ctx(&format!("plan after event {after}"));
        assert_eq!(plan["action"], want["action"], "{here}: action (tokens {}, trigger {})", plan["tokens"], plan["trigger"]);
        for key in ["seqs", "firstSeq", "lastSeq"] {
            if want.get(key).is_some() {
                assert_eq!(plan[key], want[key], "{here}: {key}");
            }
        }
        if let Some(n) = want["messageCount"].as_u64() {
            assert_eq!(plan["messages"].as_array().unwrap().len() as u64, n, "{here}: messages in the span");
        }
    }
}

fn recordings() -> Vec<(String, Value)> {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/recordings");
    let mut found: Vec<(String, Value)> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", dir.display()))
        .filter_map(|entry| {
            let path = entry.unwrap().path();
            (path.extension().and_then(|x| x.to_str()) == Some("json")).then(|| {
                let doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
                assert_eq!(doc["recording"], 1, "{}: unknown recording format", path.display());
                (doc["name"].as_str().unwrap().to_string(), doc)
            })
        })
        .collect();
    found.sort_by(|a, b| a.0.cmp(&b.0));
    found
}

#[test]
fn every_recording_replays_to_its_expected_result() {
    let all = recordings();
    let names: Vec<&str> = all.iter().map(|(n, _)| n.as_str()).collect();
    // The suite must never quietly shrink: these scenarios are part of the contract.
    for required in ["compaction", "two-file-patch"] {
        assert!(names.contains(&required), "recording `{required}` is missing; found {names:?}");
    }
    for (name, doc) in &all {
        check_recording(name, doc);
    }
}
