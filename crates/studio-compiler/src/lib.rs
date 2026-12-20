//! E8 prototype: an independent TypeScript/JSX transform built on Oxc.
//! Native tests live here; `compile_source` is also exported to WASM.
//! Vue SFC compilation and module bundling remain outside this component until the
//! replacement is measured and integrated into the preview.

use oxc_allocator::Allocator;
use oxc_codegen::Codegen;
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use oxc_transformer::{
    HelperLoaderMode, JsxOptions, JsxRuntime, TransformOptions, Transformer,
};
use studio_contract::{CompileError, CompileInput, CompileOk};
use wasm_bindgen::prelude::*;

const MAX_SOURCE_BYTES: usize = 1_000_000;

fn error(code: &str, message: impl Into<String>) -> String {
    serde_json::to_string(&CompileError {
        ok: false,
        code: code.to_string(),
        message: message.into(),
        diagnostics: Vec::new(),
    })
    .unwrap_or_else(|_| r#"{"ok":false,"code":"INTERNAL","message":"could not encode error"}"#.to_string())
}

fn error_with_diagnostics(code: &str, message: &str, diagnostics: Vec<String>) -> String {
    serde_json::to_string(&CompileError {
        ok: false,
        code: code.to_string(),
        message: message.to_string(),
        diagnostics,
    })
    .unwrap_or_else(|_| error(code, message))
}

fn source_type_name(source_type: SourceType) -> &'static str {
    if source_type.is_typescript() {
        if source_type.is_jsx() {
            "tsx"
        } else {
            "ts"
        }
    } else if source_type.is_jsx() {
        "jsx"
    } else if source_type.is_module() {
        "mjs"
    } else {
        "js"
    }
}

/// Compile one JavaScript/TypeScript/JSX/TSX source module with the Oxc transform.
/// The function is pure and does not perform I/O; the host enforces path/approval policy.
pub fn compile_source_impl(input_json: &str) -> String {
    let input: CompileInput = match serde_json::from_str(input_json) {
        Ok(value) => value,
        Err(_) => return error("BAD_JSON", "input must be JSON with a string source"),
    };
    if input.source.len() > MAX_SOURCE_BYTES {
        return error("LIMIT_EXCEEDED", format!("source exceeds {MAX_SOURCE_BYTES} bytes"));
    }
    let source_type = match SourceType::from_path(&input.path) {
        Ok(value) => value,
        Err(_) => return error("INVALID_PATH", "path must end in .js, .mjs, .jsx, .ts, .tsx, .mts or .cts"),
    };
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, &input.source, source_type).parse();
    if !parsed.diagnostics.is_empty() {
        let diagnostics = parsed.diagnostics.iter().map(ToString::to_string).collect::<Vec<_>>();
        return error_with_diagnostics("PARSE_ERROR", "source has syntax errors", diagnostics);
    }
    let mut program = parsed.program;
    let semantic = SemanticBuilder::new().with_excess_capacity(2.0).with_enum_eval(true).build(&program);
    if !semantic.diagnostics.is_empty() {
        let diagnostics = semantic.diagnostics.iter().map(ToString::to_string).collect::<Vec<_>>();
        return error_with_diagnostics("SEMANTIC_ERROR", "source has semantic errors", diagnostics);
    }
    let scoping = semantic.semantic.into_scoping();
    let mut options = TransformOptions::default();
    options.helper_loader.mode = HelperLoaderMode::Runtime;
    options.jsx = JsxOptions {
        runtime: JsxRuntime::Automatic,
        development: input.development,
        ..JsxOptions::default()
    };
    let transformed = Transformer::new(&allocator, std::path::Path::new(&input.path), &options)
        .build_with_scoping(scoping, &mut program);
    if !transformed.diagnostics.is_empty() {
        let diagnostics = transformed.diagnostics.iter().map(ToString::to_string).collect::<Vec<_>>();
        return error_with_diagnostics("TRANSFORM_ERROR", "source could not be transformed", diagnostics);
    }
    let code = Codegen::new().build(&program).code;
    serde_json::to_string(&CompileOk {
        ok: true,
        code,
        source_type: source_type_name(source_type).to_string(),
    })
    .unwrap_or_else(|_| error("INTERNAL", "could not encode output"))
}

#[wasm_bindgen]
pub fn compile_source(input_json: &str) -> String {
    compile_source_impl(input_json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn run(path: &str, source: &str, development: bool) -> Value {
        let input = serde_json::json!({ "path": path, "source": source, "development": development });
        serde_json::from_str(&compile_source_impl(&input.to_string())).unwrap()
    }

    #[test]
    fn strips_typescript_types_and_keeps_the_value() {
        let out = run("src/a.ts", "export const answer: number = 42;\ninterface X { value: string }\nexport type Y = X;\n", false);
        assert_eq!(out["ok"], true);
        let code = out["code"].as_str().unwrap();
        assert!(code.contains("answer = 42"), "{code}");
        assert!(!code.contains(": number"), "{code}");
        assert!(!code.contains("interface X"), "{code}");
        assert!(!code.contains("type Y"), "{code}");
        assert_eq!(out["source_type"], "ts");
    }

    #[test]
    fn transforms_jsx_to_the_automatic_runtime() {
        let out = run("src/App.tsx", "export function App() {\n  return <button className=\"primary\">Go</button>;\n}\n", false);
        assert_eq!(out["ok"], true, "{}", out);
        let code = out["code"].as_str().unwrap();
        assert!(code.contains("react/jsx-runtime"), "{code}");
        assert!(code.contains("\"button\""), "{code}");
        assert!(!code.contains("<button"), "{code}");
        assert_eq!(out["source_type"], "tsx");
    }

    #[test]
    fn development_mode_emits_a_jsx_dev_source() {
        let out = run("src/App.tsx", "export const App = () => <span>Hi</span>;\n", true);
        assert_eq!(out["ok"], true, "{}", out);
        let code = out["code"].as_str().unwrap();
        assert!(code.contains("jsxDEV"), "{code}");
        assert!(code.contains("src/App.tsx"), "{code}");
    }

    #[test]
    fn rejects_syntax_errors_without_panicking() {
        let out = run("src/bad.ts", "const = ;", false);
        assert_eq!(out["ok"], false);
        assert_eq!(out["code"], "PARSE_ERROR");
    }

    #[test]
    fn rejects_bad_input_and_paths() {
        let bad_json: Value = serde_json::from_str(&compile_source_impl("not json")).unwrap();
        assert_eq!(bad_json["code"], "BAD_JSON");
        let bad_path = run("src/readme.txt", "const x = 1;", false);
        assert_eq!(bad_path["code"], "INVALID_PATH");
        let huge = format!("const x = \"{}\";", "a".repeat(MAX_SOURCE_BYTES));
        let input = serde_json::json!({ "path": "src/a.ts", "source": huge });
        let out: Value = serde_json::from_str(&compile_source_impl(&input.to_string())).unwrap();
        assert_eq!(out["code"], "LIMIT_EXCEEDED");
    }

    #[test]
    fn plain_javascript_round_trips_through_the_parser() {
        let out = run("src/a.js", "export function add(a, b) { return a + b; }\n", false);
        assert_eq!(out["ok"], true, "{}", out);
        let code = out["code"].as_str().unwrap();
        assert!(code.contains("function add(a, b)"), "{code}");
        assert_eq!(out["source_type"], "js");
    }
}
