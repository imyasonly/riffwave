//! Winc-inspired LSP-free symbol outline, go-to-definition, and find-usages navigation.

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::sync::LazyLock;

use ignore::WalkBuilder;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::path::{
    detect_language, resolve_safe_path, resolve_workspace_root, to_relative_slash_path,
};
use crate::reader::BINARY_PROBE_BYTES;
use crate::search::{search_workspace, SearchOptions, DEFAULT_MAX_SEARCH_FILE_BYTES};

/// Default maximum locations returned by [`find_symbol_definitions`] / [`find_symbol_usages`].
pub const DEFAULT_MAX_SYMBOL_LOCATIONS: usize = 500;

/// Kind of extracted symbol or definition.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SymbolKind {
    Function,
    Method,
    Struct,
    Class,
    Enum,
    Interface,
    Trait,
    Type,
    Module,
    Constant,
    Variable,
    Section,
    Selector,
    Element,
    Table,
    View,
    Index,
    Trigger,
}

/// A symbol discovered inside a single file buffer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolItem {
    pub name: String,
    pub kind: SymbolKind,
    /// 1-based line number.
    pub line: usize,
    /// 1-based UTF-16 column offset of the symbol name inside the line.
    pub col: usize,
    pub detail: Option<String>,
}

/// A workspace location returned by [`find_symbol_definitions`] or [`find_symbol_usages`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolLocation {
    pub path: String,
    /// 1-based line number.
    pub line: usize,
    /// 1-based UTF-16 column offset.
    pub col: usize,
    pub line_text: String,
    pub kind: Option<SymbolKind>,
    pub is_current_file: bool,
}

// --- Rust regexes ---
static RS_FN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+\x22[^\x22]*\x22\s+)?fn\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)")
        .expect("valid rs fn regex")
});
static RS_TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?P<kw>struct|enum|trait|type|mod|union)\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)")
        .expect("valid rs type regex")
});
static RS_IMPL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+(?P<head>[^{;]+?)\s*(?:\bwhere\b.*|\{.*)?$")
        .expect("valid rs impl regex")
});
static RS_CONST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*:")
        .expect("valid rs const regex")
});
static RS_MACRO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*macro_rules!\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)").expect("valid rs macro regex")
});

// --- TypeScript / JavaScript regexes ---
static JS_FN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+(?P<name>[A-Za-z_$][A-Za-z0-9_$]*)")
        .expect("valid js fn regex")
});
static JS_TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?P<kw>class|interface|type|enum|namespace)\s+(?P<name>[A-Za-z_$][A-Za-z0-9_$]*)")
        .expect("valid js type regex")
});
static JS_ARROW: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:export\s+)?(?:const|let|var)\s+(?P<name>[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)")
        .expect("valid js arrow regex")
});
static JS_CONST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:export\s+)?const\s+(?P<name>[A-Z_][A-Z0-9_]*)\s*(?::[^=]+)?=")
        .expect("valid js const regex")
});
static JS_METHOD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s+(?:(?:public|private|protected|static|async|override|abstract|readonly|get|set)\s+)*(?P<name>[A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^;()"'`]*\)\s*(?::\s*[^{;=]+)?\{\s*$"#)
        .expect("valid js method regex")
});
static JS_OBJECT_METHOD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s*(?:(?:public|private|protected|static|async|override|abstract|readonly|get|set)\s+)*(?P<name>[A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^;()]*\)\s*(?::\s*[^{;=]+)?\{"#)
        .expect("valid js object method regex")
});
static JS_VUE_BINDING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s*(?:export\s+)?(?:const|let|var)\s+(?P<name>[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:ref|computed|reactive|shallowRef|defineProps|defineEmits|defineModel|use[A-Z]\w*)\b"#)
        .expect("valid js vue binding regex")
});

// --- Python regexes ---
static PY_CLASS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?P<indent>\s*)class\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)")
        .expect("valid py class regex")
});
static PY_DEF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?P<indent>\s*)(?:async\s+)?def\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)")
        .expect("valid py def regex")
});
static PY_CONST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?P<name>[A-Z][A-Z0-9_]{1,})\s*(?::[^=]+)?=")
        .expect("valid py const regex")
});

// --- Go regexes ---
static GO_METHOD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^func\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?(?P<recv>[A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*\)\s*(?P<name>[A-Za-z_][A-Za-z0-9_]*)")
        .expect("valid go method regex")
});
static GO_FUNC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^func\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)").expect("valid go func regex")
});
static GO_TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^type\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s+(?P<kind>\w+)")
        .expect("valid go type regex")
});
static GO_VAR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?P<kw>const|var)\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)\b")
        .expect("valid go var regex")
});

// --- CSS / HTML / JSON / TOML / Markdown regexes ---
static CSS_SELECTOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?P<name>(?:@(?:media|keyframes|supports|layer|font-face)[^\{]*|[.#*:a-zA-Z\[]+[^\{]*))\s*\{\s*$")
        .expect("valid css selector regex")
});
static HTML_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"<(?P<tag>[a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\bid=["'](?P<id>[^"']+)["']"#)
        .expect("valid html id regex")
});
static HTML_LANDMARK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*<(?P<tag>header|nav|main|section|article|aside|footer|form|script|style|template)\b")
        .expect("valid html landmark regex")
});
static JSON_TOP_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s{1,4}"(?P<name>[^"]+)"\s*:\s*(?P<val>.*)$"#).expect("valid json key regex")
});
static TOML_SECTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*\[{1,2}\s*(?P<name>[^\]\s][^\]]*?)\s*\]{1,2}\s*(?:#.*)?$")
        .expect("valid toml section regex")
});
static TOML_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?P<name>[A-Za-z0-9_.-]+)\s*=").expect("valid toml key regex")
});
static MD_HEADING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?P<hashes>#{1,6})\s+(?P<name>.+?)\s*#*$").expect("valid md heading regex")
});

// --- SQL regexes ---
static SQL_SYM_TABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+|GLOBAL\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)"#)
        .expect("valid sql sym table")
});
static SQL_SYM_VIEW: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)"#)
        .expect("valid sql sym view")
});
static SQL_SYM_INDEX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^\s*CREATE\s+(?:UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)(?:\s+ON\s+(?P<tbl>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*))?"#)
        .expect("valid sql sym index")
});
static SQL_SYM_ROUTINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?P<kw>FUNCTION|PROCEDURE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)"#)
        .expect("valid sql sym routine")
});
static SQL_SYM_TRIGGER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^\s*CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)"#)
        .expect("valid sql sym trigger")
});
static SQL_SYM_ALTER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)"#)
        .expect("valid sql sym alter")
});
static SQL_SYM_CTE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^\s*(?:WITH(?:\s+RECURSIVE)?|,)\s+(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_`"\]]*)\s+AS\s*\("#)
        .expect("valid sql sym cte")
});

// --- Additional language regexes ---
static SH_FUNC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:function\s+)?(?P<name>[A-Za-z_][A-Za-z0-9_-]*)\s*\(\s*\)\s*\{?")
        .expect("valid sh func")
});
static YAML_TOP_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(?P<name>[A-Za-z0-9_.-]+)\s*:"#).expect("valid yaml top key")
});
static GRAPHQL_DECL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?P<kw>type|input|interface|enum|union|scalar|query|mutation|subscription|fragment)\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)")
        .expect("valid graphql decl")
});
static PROTO_DECL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?P<kw>message|service|enum|rpc)\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)")
        .expect("valid proto decl")
});
static PRISMA_DECL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?P<kw>model|enum|type|datasource|generator)\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)")
        .expect("valid prisma decl")
});
static TF_DECL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s*(?P<kw>resource|data|variable|output|module|provider|locals)\s+(?:"(?P<t>[^"]+)"\s+)?(?:"(?P<n>[^"]+)")?"#)
        .expect("valid tf decl")
});
static MAKE_TARGET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?P<name>[A-Za-z0-9_.-]+)\s*:(?:[^=]|$)").expect("valid make target")
});
static DOCKER_STAGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*FROM\s+\S+(?:\s+AS\s+(?P<stage>[A-Za-z0-9_.-]+))?").expect("valid docker stage")
});
static C_LIKE_TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:(?:@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?\s+)*)(?:(?:public|private|protected|internal|export|abstract|final|static|sealed|open|data|partial|virtual|override)\s+)*(?P<kw>class|interface|@interface|enum|struct|record|protocol|actor|extension|trait|namespace|object)\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)")
        .expect("valid c-like type")
});
static C_LIKE_METHOD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:(?:@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?\s+)*)(?:(?:public|private|protected|internal|static|final|abstract|synchronized|default|native|strictfp|override|virtual|async|suspend|inline|open|sealed|extern|const)\s+)*(?:<[^>{;]+>\s+)?(?:[A-Za-z_][A-Za-z0-9_$.]*(?:<[^>{;]*>)?(?:\[\]|\*|\&|\?)*\s+)+(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*\(")
        .expect("valid c-like method")
});
static C_LIKE_CONSTRUCTOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:public|private|protected|internal)\s+(?P<name>[A-Z][A-Za-z0-9_]*)\s*\(")
        .expect("valid c-like constructor")
});
static C_LIKE_CONST_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:(?:public|private|protected|internal)\s+)?(?:static\s+)?(?:final\s+|const\s+|readonly\s+)+(?:[A-Za-z_][A-Za-z0-9_$.<>?,\[\]\s]*\s+)(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*(?:=|;)")
        .expect("valid c-like const field")
});
static IMPORT_JAVA_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*import\s+(?:static\s+)?[A-Za-z0-9_.]+\.([A-Za-z_][A-Za-z0-9_]*)\s*;")
        .expect("valid java import regex")
});
static IMPORT_JS_FROM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"from\s+["']([^"']+)["']"#).expect("valid js import from regex")
});
static RUBY_DECL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?P<kw>class|module|def)\s+(?P<name>[A-Za-z_][A-Za-z0-9_:?!.=]*)").expect("valid ruby decl")
});
static LUA_FUNC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:local\s+)?function\s+(?P<name>[A-Za-z_][A-Za-z0-9_.:]*)").expect("valid lua func")
});
static ZIG_DECL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:pub\s+)?(?:inline\s+|export\s+)?fn\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)").expect("valid zig func")
});

const CONTROL_WORDS: &[&str] = &[
    "if", "else", "for", "while", "switch", "catch", "match", "return", "new", "try", "do", "with",
    "loop", "fn", "function", "throw", "assert", "synchronized", "super", "this", "sizeof",
    "typeof", "package", "import", "case", "default",
];

/// Extracts outline symbols from `content` using pragmatic, LSP-free regex rules for `language`.
pub fn extract_file_symbols(content: &str, language: &str) -> Vec<SymbolItem> {
    let lang = language.to_ascii_lowercase();
    let mut out = Vec::new();

    match lang.as_str() {
        "rust" | "rs" => extract_rust(content, &mut out),
        "typescript" | "tsx" | "javascript" | "jsx" | "ts" | "js" | "mts" | "cts" | "mjs"
        | "cjs" | "vue" | "svelte" | "astro" => extract_js_ts(content, &mut out),
        "python" | "py" => extract_python(content, &mut out),
        "go" => extract_go(content, &mut out),
        "sql" | "ddl" | "dml" | "psql" | "mysql" | "sqlite" | "hql" | "plsql" => {
            extract_sql(content, &mut out)
        }
        "css" | "scss" | "less" => extract_css(content, &mut out),
        "html" | "htm" | "xml" | "svg" | "xaml" | "plist" => extract_html(content, &mut out),
        "json" | "jsonc" | "json5" => extract_json(content, &mut out),
        "toml" | "ini" | "cfg" | "conf" | "dotenv" | "properties" => extract_toml(content, &mut out),
        "yaml" | "yml" => extract_yaml(content, &mut out),
        "markdown" | "md" | "mdx" => extract_markdown(content, &mut out),
        "shell" | "sh" | "bash" | "zsh" | "fish" => extract_shell(content, &mut out),
        "graphql" | "gql" => extract_graphql(content, &mut out),
        "proto" => extract_proto(content, &mut out),
        "prisma" => extract_prisma(content, &mut out),
        "terraform" | "hcl" => extract_terraform(content, &mut out),
        "makefile" => extract_makefile(content, &mut out),
        "dockerfile" => extract_dockerfile(content, &mut out),
        "ruby" | "rb" => extract_ruby(content, &mut out),
        "lua" => extract_lua(content, &mut out),
        "zig" => extract_zig(content, &mut out),
        "java" | "kotlin" | "csharp" | "c" | "cpp" | "php" | "swift" | "dart" | "scala"
        | "groovy" | "solidity" => extract_c_like(content, &mut out),
        _ => extract_generic(content, &mut out),
    }

    out
}

fn col_utf16_1based(line: &str, byte_offset: usize) -> usize {
    let safe_end = byte_offset.min(line.len());
    line[..safe_end].encode_utf16().count() + 1
}

fn push_symbol(
    out: &mut Vec<SymbolItem>,
    line_1based: usize,
    line: &str,
    m: regex::Match<'_>,
    kind: SymbolKind,
    detail: Option<String>,
) {
    out.push(SymbolItem {
        name: m.as_str().to_string(),
        kind,
        line: line_1based,
        col: col_utf16_1based(line, m.start()),
        detail,
    });
}

fn extract_rust(content: &str, out: &mut Vec<SymbolItem>) {
    let mut in_impl_indent: Option<usize> = None;

    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('*') {
            continue;
        }
        let indent = line.len() - trimmed.len();
        if let Some(impl_indent) = in_impl_indent {
            if indent <= impl_indent && trimmed.starts_with('}') {
                in_impl_indent = None;
            }
        }

        let line_no = idx + 1;
        if let Some(caps) = RS_IMPL.captures(line) {
            if let Some(m) = caps.name("head") {
                let raw = m.as_str().trim();
                let name = raw
                    .split(" for ")
                    .last()
                    .unwrap_or(raw)
                    .split('<')
                    .next()
                    .unwrap_or(raw)
                    .trim();
                if !name.is_empty() {
                    out.push(SymbolItem {
                        name: raw.to_string(),
                        kind: SymbolKind::Module,
                        line: line_no,
                        col: col_utf16_1based(line, m.start()),
                        detail: Some("impl".to_string()),
                    });
                    if line.contains('{') && !line.contains('}') {
                        in_impl_indent = Some(indent);
                    }
                    continue;
                }
            }
        }
        if let Some(caps) = RS_FN.captures(line) {
            if let Some(m) = caps.name("name") {
                let kind = if in_impl_indent.is_some_and(|i| indent > i) {
                    SymbolKind::Method
                } else {
                    SymbolKind::Function
                };
                push_symbol(out, line_no, line, m, kind, None);
                continue;
            }
        }
        if let Some(caps) = RS_TYPE.captures(line) {
            if let (Some(kw), Some(m)) = (caps.name("kw"), caps.name("name")) {
                let kind = match kw.as_str() {
                    "struct" | "union" => SymbolKind::Struct,
                    "enum" => SymbolKind::Enum,
                    "trait" => SymbolKind::Trait,
                    "mod" => SymbolKind::Module,
                    _ => SymbolKind::Type,
                };
                push_symbol(out, line_no, line, m, kind, None);
                continue;
            }
        }
        if let Some(caps) = RS_MACRO.captures(line) {
            if let Some(m) = caps.name("name") {
                push_symbol(
                    out,
                    line_no,
                    line,
                    m,
                    SymbolKind::Function,
                    Some("macro".to_string()),
                );
                continue;
            }
        }
        if indent == 0 {
            if let Some(caps) = RS_CONST.captures(line) {
                if let Some(m) = caps.name("name") {
                    push_symbol(out, line_no, line, m, SymbolKind::Constant, None);
                }
            }
        }
    }
}

fn extract_js_ts(content: &str, out: &mut Vec<SymbolItem>) {
    let mut in_class_indent: Option<usize> = None;

    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with("/*")
            || trimmed.starts_with('*')
        {
            continue;
        }
        let indent = line.len() - trimmed.len();
        if let Some(cls_indent) = in_class_indent {
            if indent <= cls_indent && trimmed.starts_with('}') {
                in_class_indent = None;
            }
        }
        let line_no = idx + 1;

        if let Some(caps) = JS_FN.captures(line) {
            if let Some(m) = caps.name("name") {
                push_symbol(out, line_no, line, m, SymbolKind::Function, None);
                continue;
            }
        }
        if let Some(caps) = JS_TYPE.captures(line) {
            if let (Some(kw), Some(m)) = (caps.name("kw"), caps.name("name")) {
                let kind = match kw.as_str() {
                    "class" => {
                        if line.contains('{') && !line.contains('}') {
                            in_class_indent = Some(indent);
                        }
                        SymbolKind::Class
                    }
                    "interface" => SymbolKind::Interface,
                    "enum" => SymbolKind::Enum,
                    "namespace" => SymbolKind::Module,
                    _ => SymbolKind::Type,
                };
                push_symbol(out, line_no, line, m, kind, None);
                continue;
            }
        }
        if let Some(caps) = JS_ARROW.captures(line) {
            if let Some(m) = caps.name("name") {
                push_symbol(
                    out,
                    line_no,
                    line,
                    m,
                    SymbolKind::Function,
                    Some("arrow".to_string()),
                );
                continue;
            }
        }
        if let Some(caps) = JS_CONST.captures(line) {
            if let Some(m) = caps.name("name") {
                push_symbol(out, line_no, line, m, SymbolKind::Constant, None);
                continue;
            }
        }
        if in_class_indent.is_some_and(|i| indent > i) {
            if let Some(caps) = JS_METHOD.captures(line) {
                if let Some(m) = caps.name("name") {
                    if !CONTROL_WORDS.contains(&m.as_str()) {
                        push_symbol(out, line_no, line, m, SymbolKind::Method, None);
                        continue;
                    }
                }
            }
        }
        // Single-line cross-file lookup mode (no surrounding class context)
        if !content.contains('\n') {
            if let Some(caps) = JS_OBJECT_METHOD.captures(line) {
                if let Some(m) = caps.name("name") {
                    let prefix = &line[..m.start()];
                    let bad_prefix = prefix.contains('=')
                        || prefix.contains('.')
                        || prefix.contains("return ")
                        || prefix.contains("new ");
                    if !bad_prefix && !CONTROL_WORDS.contains(&m.as_str()) {
                        push_symbol(out, line_no, line, m, SymbolKind::Method, None);
                        continue;
                    }
                }
            }
            if let Some(caps) = JS_VUE_BINDING.captures(line) {
                if let Some(m) = caps.name("name") {
                    push_symbol(out, line_no, line, m, SymbolKind::Variable, None);
                }
            }
        }
    }
}

fn extract_python(content: &str, out: &mut Vec<SymbolItem>) {
    let mut class_indents: Vec<usize> = Vec::new();

    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.len() - trimmed.len();
        while class_indents.last().is_some_and(|&ci| indent <= ci) {
            class_indents.pop();
        }
        let line_no = idx + 1;

        if let Some(caps) = PY_CLASS.captures(line) {
            if let Some(m) = caps.name("name") {
                push_symbol(out, line_no, line, m, SymbolKind::Class, None);
                class_indents.push(indent);
                continue;
            }
        }
        if let Some(caps) = PY_DEF.captures(line) {
            if let Some(m) = caps.name("name") {
                let kind = if class_indents.is_empty() {
                    SymbolKind::Function
                } else {
                    SymbolKind::Method
                };
                push_symbol(out, line_no, line, m, kind, None);
                continue;
            }
        }
        if indent == 0 {
            if let Some(caps) = PY_CONST.captures(line) {
                if let Some(m) = caps.name("name") {
                    push_symbol(out, line_no, line, m, SymbolKind::Constant, None);
                }
            }
        }
    }
}

fn extract_go(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }
        let line_no = idx + 1;

        if let Some(caps) = GO_METHOD.captures(line) {
            if let (Some(recv), Some(m)) = (caps.name("recv"), caps.name("name")) {
                push_symbol(
                    out,
                    line_no,
                    line,
                    m,
                    SymbolKind::Method,
                    Some(format!("({})", recv.as_str())),
                );
                continue;
            }
        }
        if let Some(caps) = GO_FUNC.captures(line) {
            if let Some(m) = caps.name("name") {
                push_symbol(out, line_no, line, m, SymbolKind::Function, None);
                continue;
            }
        }
        if let Some(caps) = GO_TYPE.captures(line) {
            if let (Some(kind_tok), Some(m)) = (caps.name("kind"), caps.name("name")) {
                let kind = match kind_tok.as_str() {
                    "struct" => SymbolKind::Struct,
                    "interface" => SymbolKind::Interface,
                    _ => SymbolKind::Type,
                };
                push_symbol(out, line_no, line, m, kind, None);
                continue;
            }
        }
        if let Some(caps) = GO_VAR.captures(line) {
            if let (Some(kw), Some(m)) = (caps.name("kw"), caps.name("name")) {
                let kind = if kw.as_str() == "const" {
                    SymbolKind::Constant
                } else {
                    SymbolKind::Variable
                };
                push_symbol(out, line_no, line, m, kind, None);
            }
        }
    }
}

fn extract_css(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("/*") || trimmed.starts_with("//") {
            continue;
        }
        if let Some(caps) = CSS_SELECTOR.captures(line) {
            if let Some(m) = caps.name("name") {
                let name = m.as_str().trim();
                if !name.is_empty() && name.len() <= 120 {
                    out.push(SymbolItem {
                        name: name.to_string(),
                        kind: SymbolKind::Selector,
                        line: idx + 1,
                        col: col_utf16_1based(line, m.start()),
                        detail: None,
                    });
                }
            }
        }
    }
}

fn extract_html(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        let line_no = idx + 1;
        if let Some(caps) = HTML_ID.captures(line) {
            if let (Some(tag), Some(id)) = (caps.name("tag"), caps.name("id")) {
                out.push(SymbolItem {
                    name: format!("#{}", id.as_str()),
                    kind: SymbolKind::Element,
                    line: line_no,
                    col: col_utf16_1based(line, id.start()),
                    detail: Some(format!("<{}>", tag.as_str())),
                });
                continue;
            }
        }
        if let Some(caps) = HTML_LANDMARK.captures(line) {
            if let Some(tag) = caps.name("tag") {
                out.push(SymbolItem {
                    name: format!("<{}>", tag.as_str()),
                    kind: SymbolKind::Element,
                    line: line_no,
                    col: col_utf16_1based(line, tag.start()),
                    detail: None,
                });
            }
        }
    }
}

fn extract_json(content: &str, out: &mut Vec<SymbolItem>) {
    let mut brace_depth = 0isize;
    for (idx, line) in content.lines().enumerate() {
        if brace_depth == 1 {
            if let Some(caps) = JSON_TOP_KEY.captures(line) {
                if let Some(m) = caps.name("name") {
                    let val = caps.name("val").map(|v| v.as_str().trim()).unwrap_or("");
                    let detail = if val.starts_with('{') {
                        Some("object".to_string())
                    } else if val.starts_with('[') {
                        Some("array".to_string())
                    } else {
                        None
                    };
                    push_symbol(out, idx + 1, line, m, SymbolKind::Section, detail);
                }
            }
        }

        let mut in_str = false;
        let mut escaped = false;
        for ch in line.chars() {
            if escaped {
                escaped = false;
                continue;
            }
            if in_str {
                if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    in_str = false;
                }
                continue;
            }
            match ch {
                '"' => in_str = true,
                '{' => brace_depth += 1,
                '}' => brace_depth = (brace_depth - 1).max(0),
                _ => {}
            }
        }
    }
}

fn extract_toml(content: &str, out: &mut Vec<SymbolItem>) {
    let mut seen_section = false;
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let line_no = idx + 1;
        if let Some(caps) = TOML_SECTION.captures(line) {
            if let Some(m) = caps.name("name") {
                push_symbol(out, line_no, line, m, SymbolKind::Section, None);
                seen_section = true;
                continue;
            }
        }
        if !seen_section {
            if let Some(caps) = TOML_KEY.captures(line) {
                if let Some(m) = caps.name("name") {
                    push_symbol(out, line_no, line, m, SymbolKind::Constant, None);
                }
            }
        }
    }
}

fn extract_markdown(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if let Some(caps) = MD_HEADING.captures(line) {
            if let (Some(hashes), Some(m)) = (caps.name("hashes"), caps.name("name")) {
                out.push(SymbolItem {
                    name: m.as_str().to_string(),
                    kind: SymbolKind::Section,
                    line: idx + 1,
                    col: 1,
                    detail: Some(format!("H{}", hashes.as_str().len())),
                });
            }
        }
    }
}

fn extract_generic(content: &str, out: &mut Vec<SymbolItem>) {
    extract_rust(content, out);
    if out.is_empty() {
        extract_js_ts(content, out);
    }
}

fn symbol_walker(root: &Path) -> WalkBuilder {
    let mut walker = WalkBuilder::new(root);
    walker
        .standard_filters(false)
        .hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .ignore(true)
        .parents(false)
        .require_git(false)
        .follow_links(false)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | "build" | ".idea" | ".winc"
            )
        });
    walker
}

/// 在工作区磁盘文件中按名称片段查找声明，返回路径及编辑器 UTF-16 坐标。
/// 跳过忽略项、二进制与超限文件。取消时舍弃已扫描结果，根目录无效时返回错误。
pub fn workspace_symbols(
    root: &Path,
    query: &str,
    cancelled: impl Fn() -> bool,
) -> Result<Vec<(String, SymbolItem)>> {
    let query = query.trim().to_lowercase();
    let mut matches = Vec::new();
    if query.is_empty() {
        return Ok(matches);
    }
    let root = resolve_workspace_root(root)?;
    for result in symbol_walker(&root).build() {
        if cancelled() {
            return Ok(Vec::new());
        }
        let Ok(entry) = result else { continue };
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.len() > DEFAULT_MAX_SEARCH_FILE_BYTES {
            continue;
        }
        let path = entry.path();
        let Ok(content) = std::fs::read_to_string(path) else { continue };
        if content.as_bytes().contains(&0) || !content.to_lowercase().contains(&query) {
            continue;
        }
        let relative = to_relative_slash_path(&root, path);
        for item in extract_file_symbols(&content, &detect_language(path)) {
            if item.name.to_lowercase().contains(&query) {
                matches.push((relative.clone(), item));
                if matches.len() >= DEFAULT_MAX_SYMBOL_LOCATIONS {
                    break;
                }
            }
        }
        if matches.len() >= DEFAULT_MAX_SYMBOL_LOCATIONS {
            break;
        }
    }
    matches.sort_by_cached_key(|(_, item)| {
        let name = item.name.to_lowercase();
        (name != query, !name.starts_with(&query), name)
    });
    Ok(matches)
}


/// Finds likely definitions of `symbol` across `workspace_root`, prioritizing `current_file`.
pub fn find_symbol_definitions(
    workspace_root: &Path,
    symbol: &str,
    current_file: Option<&Path>,
) -> Result<Vec<SymbolLocation>> {
    find_symbol_definitions_with_context(workspace_root, symbol, current_file, None)
}

/// Finds likely definitions of `symbol` with optional caller qualifier (e.g. `userService` from
/// `userService.findById()`) and import-aware ranking.
pub fn find_symbol_definitions_with_context(
    workspace_root: &Path,
    symbol: &str,
    current_file: Option<&Path>,
    qualifier: Option<&str>,
) -> Result<Vec<SymbolLocation>> {
    let trimmed = symbol.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let canon_root = resolve_workspace_root(workspace_root)?;
    let current_rel = match current_file {
        Some(cf) if !cf.as_os_str().is_empty() => {
            let safe = resolve_safe_path(&canon_root, cf)?;
            Some(to_relative_slash_path(&canon_root, &safe))
        }
        _ => None,
    };

    let mut import_hints: Vec<String> = Vec::new();
    let mut locations = Vec::new();
    let mut visited = HashSet::new();

    if let Some(ref cur_rel) = current_rel {
        let abs = canon_root.join(cur_rel);
        import_hints = collect_import_hints(&abs);
        scan_file_definitions(&abs, cur_rel, trimmed, true, &mut locations);
        visited.insert(cur_rel.clone());
    }

    let walker = symbol_walker(&canon_root);
    for result in walker.build() {
        if locations.len() >= DEFAULT_MAX_SYMBOL_LOCATIONS {
            break;
        }
        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.len() > DEFAULT_MAX_SEARCH_FILE_BYTES {
            continue;
        }

        let file_path = entry.path();
        let rel_path = to_relative_slash_path(&canon_root, file_path);
        if visited.contains(&rel_path) {
            continue;
        }
        visited.insert(rel_path.clone());
        scan_file_definitions(file_path, &rel_path, trimmed, false, &mut locations);
    }

    let qual_norm = qualifier
        .map(|q| q.trim().to_ascii_lowercase())
        .filter(|q| !q.is_empty());

    locations.sort_by(|a, b| {
        let sa = score_symbol_location(a, qual_norm.as_deref(), &import_hints);
        let sb = score_symbol_location(b, qual_norm.as_deref(), &import_hints);
        sb.cmp(&sa)
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.line.cmp(&b.line))
    });

    Ok(locations)
}

fn collect_import_hints(abs_path: &Path) -> Vec<String> {
    let Ok(file) = File::open(abs_path) else {
        return Vec::new();
    };
    let reader = BufReader::new(file);
    let mut hints = Vec::new();
    for (idx, line_res) in reader.lines().enumerate() {
        if idx > 220 {
            break;
        }
        let Ok(line) = line_res else {
            break;
        };
        if let Some(caps) = IMPORT_JAVA_RE.captures(&line) {
            if let Some(m) = caps.get(1) {
                let s = m.as_str().to_ascii_lowercase();
                if s != "*" && !hints.contains(&s) {
                    hints.push(s);
                }
            }
        } else if let Some(caps) = IMPORT_JS_FROM_RE.captures(&line) {
            if let Some(m) = caps.get(1) {
                let raw = m.as_str().replace('\\', "/");
                let seg = raw.rsplit('/').next().unwrap_or(&raw);
                let stem = seg.split('.').next().unwrap_or(seg).to_ascii_lowercase();
                if !stem.is_empty() && stem != "index" && !hints.contains(&stem) {
                    hints.push(stem);
                }
            }
        }
    }
    hints
}

fn file_stem_lower(rel_path: &str) -> String {
    let name = rel_path.rsplit('/').next().unwrap_or(rel_path);
    match name.rfind('.') {
        Some(dot) => name[..dot].to_ascii_lowercase(),
        None => name.to_ascii_lowercase(),
    }
}

fn score_symbol_location(
    loc: &SymbolLocation,
    qualifier_lower: Option<&str>,
    import_hints: &[String],
) -> i32 {
    let mut score = 0i32;
    let stem = file_stem_lower(&loc.path);

    if let Some(q) = qualifier_lower {
        if matches!(q, "this" | "self" | "super") {
            if loc.is_current_file {
                score += 1000;
            }
        } else {
            if stem == q {
                score += 900;
            } else if stem == format!("{q}impl") {
                score += 860;
            } else if stem.starts_with(q) {
                score += 720;
            } else if stem.contains(q) {
                score += 560;
            }
            if loc.is_current_file {
                score += 40;
            }
        }
    } else if loc.is_current_file {
        score += 320;
    }

    if import_hints.iter().any(|h| h == &stem || stem == format!("{h}impl")) {
        score += 220;
    }

    score += match loc.kind {
        Some(
            SymbolKind::Class
            | SymbolKind::Interface
            | SymbolKind::Struct
            | SymbolKind::Enum
            | SymbolKind::Trait,
        ) => 90,
        Some(SymbolKind::Method | SymbolKind::Function) => 80,
        Some(SymbolKind::Type | SymbolKind::Module) => 55,
        Some(SymbolKind::Constant) => 35,
        Some(SymbolKind::Variable) => 15,
        _ => 20,
    };

    score
}

fn scan_file_definitions(
    abs_path: &Path,
    rel_path: &str,
    symbol: &str,
    is_current_file: bool,
    out: &mut Vec<SymbolLocation>,
) {
    let mut file = match File::open(abs_path) {
        Ok(f) => f,
        Err(_) => return,
    };

    let mut probe = [0u8; BINARY_PROBE_BYTES];
    let probe_len = match file.read(&mut probe) {
        Ok(n) => n,
        Err(_) => return,
    };
    if probe[..probe_len].contains(&0u8) {
        return;
    }

    let language = detect_language(abs_path);
    let chained = std::io::Cursor::new(&probe[..probe_len]).chain(file);
    let reader = BufReader::new(chained);

    for (idx, line_res) in reader.lines().enumerate() {
        let Ok(line) = line_res else {
            break;
        };
        if !line.contains(symbol) {
            continue;
        }
        if let Some((col, kind)) = match_definition_in_line(&line, &language, symbol) {
            out.push(SymbolLocation {
                path: rel_path.to_string(),
                line: idx + 1,
                col,
                line_text: truncate_line(&line, 400),
                kind: Some(kind),
                is_current_file,
            });
            if out.len() >= DEFAULT_MAX_SYMBOL_LOCATIONS {
                break;
            }
        }
    }
}

fn match_definition_in_line(line: &str, language: &str, symbol: &str) -> Option<(usize, SymbolKind)> {
    let items = extract_file_symbols(line, language);
    for item in items {
        if item.name == symbol {
            return Some((item.col, item.kind));
        }
        // Handle Rust `impl Trait for Foo` when searching for `Foo`.
        if language == "rust" && item.detail.as_deref() == Some("impl") {
            let target = item.name.split(" for ").last().unwrap_or(&item.name);
            let bare = target.split('<').next().unwrap_or(target).trim();
            if bare == symbol {
                continue;
            }
        }
    }
    None
}

/// Finds whole-word, case-sensitive usages of `symbol` across `workspace_root`.
pub fn find_symbol_usages(
    workspace_root: &Path,
    symbol: &str,
    max_results: Option<usize>,
) -> Result<Vec<SymbolLocation>> {
    let trimmed = symbol.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let limit = max_results.unwrap_or(DEFAULT_MAX_SYMBOL_LOCATIONS);
    let search_res = search_workspace(
        workspace_root,
        &SearchOptions {
            query: trimmed.to_string(),
            is_regex: false,
            case_sensitive: true,
            whole_word: true,
            respect_gitignore: true,
            max_results: limit,
            ..SearchOptions::default()
        },
    )?;

    let mut out = Vec::new();
    for m in search_res.matches {
        for r in m.match_ranges {
            out.push(SymbolLocation {
                path: m.path.clone(),
                line: m.line_number,
                col: r.utf16_start + 1,
                line_text: m.line_text.clone(),
                kind: None,
                is_current_file: false,
            });
            if out.len() >= limit {
                return Ok(out);
            }
        }
    }
    Ok(out)
}

fn truncate_line(line: &str, max_chars: usize) -> String {
    if line.chars().count() <= max_chars {
        return line.to_string();
    }
    line.chars().take(max_chars).collect()
}

fn clean_sql_sym_name(raw: &str) -> String {
    raw.trim()
        .trim_matches(|c| c == '`' || c == '"' || c == '[' || c == ']')
        .to_string()
}

fn extract_sql(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with("--") || trimmed.starts_with('#') || trimmed.starts_with("/*") {
            continue;
        }
        let line_no = idx + 1;
        if let Some(caps) = SQL_SYM_TABLE.captures(line) {
            let m = caps.name("name").unwrap();
            out.push(SymbolItem {
                name: clean_sql_sym_name(m.as_str()),
                kind: SymbolKind::Table,
                line: line_no,
                col: col_utf16_1based(line, m.start()),
                detail: Some("TABLE".to_string()),
            });
        } else if let Some(caps) = SQL_SYM_VIEW.captures(line) {
            let m = caps.name("name").unwrap();
            out.push(SymbolItem {
                name: clean_sql_sym_name(m.as_str()),
                kind: SymbolKind::View,
                line: line_no,
                col: col_utf16_1based(line, m.start()),
                detail: Some("VIEW".to_string()),
            });
        } else if let Some(caps) = SQL_SYM_INDEX.captures(line) {
            let m = caps.name("name").unwrap();
            let detail = caps
                .name("tbl")
                .map(|t| format!("ON {}", clean_sql_sym_name(t.as_str())));
            out.push(SymbolItem {
                name: clean_sql_sym_name(m.as_str()),
                kind: SymbolKind::Index,
                line: line_no,
                col: col_utf16_1based(line, m.start()),
                detail,
            });
        } else if let Some(caps) = SQL_SYM_ROUTINE.captures(line) {
            let m = caps.name("name").unwrap();
            out.push(SymbolItem {
                name: clean_sql_sym_name(m.as_str()),
                kind: SymbolKind::Function,
                line: line_no,
                col: col_utf16_1based(line, m.start()),
                detail: Some(caps["kw"].to_ascii_uppercase()),
            });
        } else if let Some(caps) = SQL_SYM_TRIGGER.captures(line) {
            let m = caps.name("name").unwrap();
            out.push(SymbolItem {
                name: clean_sql_sym_name(m.as_str()),
                kind: SymbolKind::Trigger,
                line: line_no,
                col: col_utf16_1based(line, m.start()),
                detail: Some("TRIGGER".to_string()),
            });
        } else if let Some(caps) = SQL_SYM_ALTER.captures(line) {
            let m = caps.name("name").unwrap();
            out.push(SymbolItem {
                name: clean_sql_sym_name(m.as_str()),
                kind: SymbolKind::Table,
                line: line_no,
                col: col_utf16_1based(line, m.start()),
                detail: Some("ALTER".to_string()),
            });
        } else if let Some(caps) = SQL_SYM_CTE.captures(line) {
            let m = caps.name("name").unwrap();
            out.push(SymbolItem {
                name: clean_sql_sym_name(m.as_str()),
                kind: SymbolKind::View,
                line: line_no,
                col: col_utf16_1based(line, m.start()),
                detail: Some("CTE".to_string()),
            });
        }
    }
}

fn extract_shell(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(caps) = SH_FUNC.captures(line) {
            let m = caps.name("name").unwrap();
            if !CONTROL_WORDS.contains(&m.as_str()) {
                push_symbol(out, idx + 1, line, m, SymbolKind::Function, None);
            }
        }
    }
}

fn extract_yaml(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if line.starts_with('#') || line.starts_with(' ') || line.starts_with('\t') || line.trim().is_empty() {
            continue;
        }
        if let Some(caps) = YAML_TOP_KEY.captures(line) {
            push_symbol(out, idx + 1, line, caps.name("name").unwrap(), SymbolKind::Section, None);
        }
    }
}

fn extract_graphql(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if line.trim_start().starts_with('#') {
            continue;
        }
        if let Some(caps) = GRAPHQL_DECL.captures(line) {
            let kw = &caps["kw"];
            let kind = match kw {
                "enum" => SymbolKind::Enum,
                "interface" => SymbolKind::Interface,
                "query" | "mutation" | "subscription" => SymbolKind::Function,
                _ => SymbolKind::Type,
            };
            push_symbol(out, idx + 1, line, caps.name("name").unwrap(), kind, Some(kw.to_string()));
        }
    }
}

fn extract_proto(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if line.trim_start().starts_with("//") {
            continue;
        }
        if let Some(caps) = PROTO_DECL.captures(line) {
            let kw = &caps["kw"];
            let kind = match kw {
                "service" => SymbolKind::Interface,
                "enum" => SymbolKind::Enum,
                "rpc" => SymbolKind::Method,
                _ => SymbolKind::Struct,
            };
            push_symbol(out, idx + 1, line, caps.name("name").unwrap(), kind, Some(kw.to_string()));
        }
    }
}

fn extract_prisma(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if line.trim_start().starts_with("//") {
            continue;
        }
        if let Some(caps) = PRISMA_DECL.captures(line) {
            let kw = &caps["kw"];
            let kind = match kw {
                "model" => SymbolKind::Table,
                "enum" => SymbolKind::Enum,
                _ => SymbolKind::Section,
            };
            push_symbol(out, idx + 1, line, caps.name("name").unwrap(), kind, Some(kw.to_string()));
        }
    }
}

fn extract_terraform(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if line.trim_start().starts_with('#') || line.trim_start().starts_with("//") {
            continue;
        }
        if let Some(caps) = TF_DECL.captures(line) {
            let kw = &caps["kw"];
            let name = match (caps.name("t"), caps.name("n")) {
                (Some(t), Some(n)) => format!("{}.{}", t.as_str(), n.as_str()),
                (Some(t), None) => t.as_str().to_string(),
                _ => kw.to_string(),
            };
            out.push(SymbolItem {
                name,
                kind: SymbolKind::Section,
                line: idx + 1,
                col: 1,
                detail: Some(kw.to_string()),
            });
        }
    }
}

fn extract_makefile(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if line.starts_with('\t') || line.starts_with(' ') || line.starts_with('#') || line.starts_with('.') {
            continue;
        }
        if let Some(caps) = MAKE_TARGET.captures(line) {
            push_symbol(out, idx + 1, line, caps.name("name").unwrap(), SymbolKind::Function, Some("target".to_string()));
        }
    }
}

fn extract_dockerfile(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if let Some(caps) = DOCKER_STAGE.captures(line) {
            let label = caps
                .name("stage")
                .map(|m| m.as_str().to_string())
                .unwrap_or_else(|| "stage".to_string());
            out.push(SymbolItem {
                name: label,
                kind: SymbolKind::Module,
                line: idx + 1,
                col: 1,
                detail: Some("FROM".to_string()),
            });
        }
    }
}

fn extract_ruby(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if line.trim_start().starts_with('#') {
            continue;
        }
        if let Some(caps) = RUBY_DECL.captures(line) {
            let kind = match &caps["kw"] {
                "class" => SymbolKind::Class,
                "module" => SymbolKind::Module,
                _ => SymbolKind::Method,
            };
            push_symbol(out, idx + 1, line, caps.name("name").unwrap(), kind, None);
        }
    }
}

fn extract_lua(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if line.trim_start().starts_with("--") {
            continue;
        }
        if let Some(caps) = LUA_FUNC.captures(line) {
            push_symbol(out, idx + 1, line, caps.name("name").unwrap(), SymbolKind::Function, None);
        }
    }
}

fn extract_zig(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        if line.trim_start().starts_with("//") {
            continue;
        }
        if let Some(caps) = ZIG_DECL.captures(line) {
            push_symbol(out, idx + 1, line, caps.name("name").unwrap(), SymbolKind::Function, None);
        }
    }
}

fn extract_c_like(content: &str, out: &mut Vec<SymbolItem>) {
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with("/*")
            || trimmed.starts_with('*')
            || trimmed.starts_with('#')
            || trimmed.starts_with("package ")
            || trimmed.starts_with("import ")
        {
            continue;
        }
        let line_no = idx + 1;

        if let Some(caps) = C_LIKE_TYPE.captures(line) {
            let kind = match &caps["kw"] {
                "class" | "record" | "object" => SymbolKind::Class,
                "interface" | "@interface" | "protocol" => SymbolKind::Interface,
                "enum" => SymbolKind::Enum,
                "struct" => SymbolKind::Struct,
                "trait" => SymbolKind::Trait,
                "namespace" => SymbolKind::Module,
                _ => SymbolKind::Type,
            };
            push_symbol(out, line_no, line, caps.name("name").unwrap(), kind, None);
            continue;
        }

        if let Some(caps) = C_LIKE_METHOD.captures(line) {
            let m = caps.name("name").unwrap();
            let name = m.as_str();
            let prefix = &line[..m.start()];
            let bad_prefix = prefix.contains('=')
                || prefix.contains('.')
                || prefix.contains("->")
                || prefix.contains("::")
                || prefix.contains("return ")
                || prefix.contains("new ")
                || prefix.contains("throw ")
                || prefix.contains("else ")
                || prefix.contains("case ");
            if !bad_prefix && !CONTROL_WORDS.contains(&name) {
                push_symbol(out, line_no, line, m, SymbolKind::Method, None);
                continue;
            }
        }

        if let Some(caps) = C_LIKE_CONSTRUCTOR.captures(line) {
            let m = caps.name("name").unwrap();
            let name = m.as_str();
            if !CONTROL_WORDS.contains(&name) {
                push_symbol(
                    out,
                    line_no,
                    line,
                    m,
                    SymbolKind::Method,
                    Some("ctor".to_string()),
                );
                continue;
            }
        }

        if let Some(caps) = C_LIKE_CONST_FIELD.captures(line) {
            let m = caps.name("name").unwrap();
            let name = m.as_str();
            if !CONTROL_WORDS.contains(&name) && name != "class" && name != "interface" {
                push_symbol(out, line_no, line, m, SymbolKind::Constant, None);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn workspace_symbols_respect_filters_and_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join(".gitignore"), "ignored.ts\n").unwrap();
        fs::write(root.join("ignored.ts"), "export function payment() {}").unwrap();
        fs::write(root.join("a.rs"), "pub fn process_payment() {}").unwrap();
        fs::write(root.join("b.ts"), "\nexport function Payment() {}").unwrap();
        fs::write(root.join("binary.ts"), "export function Payment() {}\0").unwrap();
        let results = workspace_symbols(root, "pAYment", || false).unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].0, "b.ts");
        assert_eq!(results[0].1.line, 2);
        assert_eq!(results[0].1.col, 17);
        let count = std::cell::Cell::new(0);
        assert!(workspace_symbols(root, "payment", || {
            count.set(count.get() + 1);
            count.get() > 3
        }).unwrap().is_empty());
        assert_eq!(count.get(), 4);
    }

    #[test]
    fn extracts_java_types_methods_and_ignores_calls() {
        let src = r#"
package com.example;
import java.util.List;
public class GeoCopilotServiceImpl implements GeoCopilotService {
    private static final int MAX_LIMIT = 50;
    public GeoCopilotServiceImpl() {}
    @Override
    public List<String> queryList(String keyword) {
        List<String> rows = mapper.selectList(keyword);
        return helper.wrapResult(rows);
    }
}
"#;
        let syms = extract_file_symbols(src, "java");
        let names: Vec<(&str, SymbolKind)> = syms.iter().map(|s| (s.name.as_str(), s.kind)).collect();
        assert!(names.contains(&("GeoCopilotServiceImpl", SymbolKind::Class)));
        assert!(names.contains(&("MAX_LIMIT", SymbolKind::Constant)));
        assert!(names.contains(&("queryList", SymbolKind::Method)));
        assert!(!names.iter().any(|(n, _)| *n == "selectList"));
        assert!(!names.iter().any(|(n, _)| *n == "wrapResult"));
    }

    #[test]
    fn ranks_definitions_by_java_qualifier() {
        let tmp = std::env::temp_dir().join(format!("rw_sym_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        fs::write(
            tmp.join("OtherService.java"),
            "public class OtherService {\n    public void queryList() {}\n}\n",
        )
        .unwrap();
        fs::write(
            tmp.join("GeoCopilotService.java"),
            "public interface GeoCopilotService {\n    void queryList();\n}\n",
        )
        .unwrap();
        fs::write(
            tmp.join("GeoCopilotServiceImpl.java"),
            "public class GeoCopilotServiceImpl {\n    public void queryList() {}\n}\n",
        )
        .unwrap();
        fs::write(
            tmp.join("Controller.java"),
            "import com.example.GeoCopilotService;\npublic class Controller {\n    void go() { geoCopilotService.queryList(); }\n}\n",
        )
        .unwrap();

        let hits = find_symbol_definitions_with_context(
            &tmp,
            "queryList",
            Some(Path::new("Controller.java")),
            Some("geoCopilotService"),
        )
        .unwrap();
        let _ = fs::remove_dir_all(&tmp);

        assert!(hits.len() >= 3);
        assert!(hits[0].path.contains("GeoCopilotService"));
        assert!(hits[1].path.contains("GeoCopilotService"));
        assert_eq!(hits[2].path, "OtherService.java");
    }

    #[test]
    fn matches_single_line_ts_object_method_and_vue_ref() {
        let m = match_definition_in_line("  async handleSubmit(id: string) {", "typescript", "handleSubmit");
        assert_eq!(m.map(|(_, k)| k), Some(SymbolKind::Method));

        let v = match_definition_in_line("const loading = ref(false)", "vue", "loading");
        assert_eq!(v.map(|(_, k)| k), Some(SymbolKind::Variable));

        assert!(match_definition_in_line("  const res = api.handleSubmit(id);", "typescript", "handleSubmit").is_none());
    }
}
