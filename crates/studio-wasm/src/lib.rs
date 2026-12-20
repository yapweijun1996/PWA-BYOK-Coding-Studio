//! Thin wasm-bindgen facade over the pure `studio-core` engine.
//! JSON-in / JSON-out; no host logic, I/O, approvals or keys live here.

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn diff_lines(old: &str, new: &str, context: usize) -> String {
    studio_core::diff_lines(old, new, context)
}

#[wasm_bindgen]
pub fn session_validate(events_json: &str) -> String {
    studio_core::session_validate(events_json)
}

#[wasm_bindgen]
pub fn session_derive(events_json: &str) -> String {
    studio_core::session_derive(events_json)
}

#[wasm_bindgen]
pub fn session_repair(events_json: &str, now_ms: f64) -> String {
    studio_core::session_repair(events_json, now_ms)
}

#[wasm_bindgen]
pub fn session_plan(events_json: &str, params_json: &str) -> String {
    studio_core::session_plan(events_json, params_json)
}

#[wasm_bindgen]
pub fn retry_decision(params_json: &str) -> String {
    studio_core::retry_decision(params_json)
}

#[wasm_bindgen]
pub fn patch_validate(input_json: &str) -> String {
    studio_core::patch_validate(input_json)
}

#[wasm_bindgen]
pub fn patch_apply(input_json: &str) -> String {
    studio_core::patch_apply(input_json)
}

#[wasm_bindgen]
pub fn search_index_reset() -> String {
    studio_core::search_index_reset()
}

#[wasm_bindgen]
pub fn search_index_put(input_json: &str) -> String {
    studio_core::search_index_put(input_json)
}

#[wasm_bindgen]
pub fn search_index_replace_files(input_json: &str) -> String {
    studio_core::search_index_replace_files(input_json)
}

#[wasm_bindgen]
pub fn search_index_search(input_json: &str) -> String {
    studio_core::search_index_search(input_json)
}

#[wasm_bindgen]
pub fn grep(input: &str) -> String {
    studio_core::grep(input)
}

#[wasm_bindgen]
pub fn version() -> String {
    studio_core::version()
}
