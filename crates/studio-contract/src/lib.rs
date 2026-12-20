//! Shared JSON-in/JSON-out contract types for the engine crates.
//! The TypeScript host still owns transport and policy; these types are the stable crate boundary.

use serde::{Deserialize, Serialize};

pub fn default_compile_path() -> String {
    "module.tsx".to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct CompileInput {
    pub source: String,
    #[serde(default = "default_compile_path")]
    pub path: String,
    #[serde(default)]
    pub development: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CompileError {
    pub ok: bool,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub diagnostics: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CompileOk {
    pub ok: bool,
    pub code: String,
    pub source_type: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compile_input_defaults_to_module_tsx() {
        let input: CompileInput = serde_json::from_str(r#"{"source":"export const x = 1;"}"#).unwrap();
        assert_eq!(input.path, "module.tsx");
        assert!(!input.development);
    }
}
