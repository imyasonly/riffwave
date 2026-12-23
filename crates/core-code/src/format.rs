//! Winc-inspired document formatting via zero-dependency built-in formatters
//! (`sql`, `json`, `jsonl`, `xml`/`svg`/`html`, `css`/`scss`/`less`, `toml`)
//! and real installed external CLI tools (`rustfmt`, `gofmt`, `biome`, `prettier`,
//! `ruff`, `black`, `taplo`, `clang-format`, `shfmt`, `stylua`, `zig`, `dart`, `terraform`).

use std::env;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::error::{CodeError, Result};
use crate::path::{resolve_safe_write_path, resolve_workspace_root, to_relative_slash_path};

/// Default timeout for invoking external formatter processes.
pub const DEFAULT_FORMAT_TIMEOUT: Duration = Duration::from_secs(10);

/// Result of formatting a document buffer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FormatResult {
    pub formatted: String,
    pub formatter: String,
    pub changed: bool,
}

/// Optional user formatting preferences passed from desktop settings.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatOptions {
    pub tab_size: Option<usize>,
    pub insert_spaces: Option<bool>,
    /// `"auto"` (default: prefer external CLI, fall back to built-in), `"builtin"`, or `"external"`.
    pub mode: Option<String>,
    /// Optional custom CLI command reading stdin and writing stdout (`{file}` placeholder supported).
    pub custom_command: Option<String>,
}

/// Probe result describing a local external formatter CLI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatterProbeEntry {
    pub id: String,
    pub label: String,
    pub languages: Vec<String>,
    pub installed: bool,
    pub path: Option<String>,
    pub has_builtin_fallback: bool,
}

/// Probes known external formatter CLIs in the workspace (`node_modules/.bin`, `.venv`) and `PATH`.
pub fn detect_formatters(workspace_root: &Path) -> Vec<FormatterProbeEntry> {
    let probe_root = if workspace_root.exists() {
        resolve_workspace_root(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf())
    } else {
        PathBuf::from(".")
    };

    let specs: &[(&str, &str, &[&str], bool)] = &[
        ("google-java-format", "google-java-format", &["java"], true),
        ("clang-format", "clang-format", &["c", "cpp", "java", "csharp", "proto"], true),
        ("prettier", "Prettier", &["ts", "js", "vue", "css", "html", "json", "md", "yaml"], true),
        ("biome", "Biome", &["ts", "js", "css", "json"], true),
        ("rustfmt", "rustfmt", &["rust"], false),
        ("gofmt", "gofmt", &["go"], false),
        ("ruff", "Ruff", &["python"], false),
        ("black", "Black", &["python"], false),
        ("taplo", "Taplo", &["toml"], true),
        ("shfmt", "shfmt", &["shell"], false),
        ("stylua", "StyLua", &["lua"], false),
        ("zig", "zig fmt", &["zig"], false),
        ("dart", "dart format", &["dart"], true),
        ("terraform", "terraform fmt", &["terraform", "hcl"], false),
    ];

    specs
        .iter()
        .map(|(id, label, langs, has_builtin)| {
            let found = find_executable(&probe_root, id);
            FormatterProbeEntry {
                id: (*id).to_string(),
                label: (*label).to_string(),
                languages: langs.iter().map(|s| (*s).to_string()).collect(),
                installed: found.is_some(),
                path: found.map(|p| p.display().to_string()),
                has_builtin_fallback: *has_builtin,
            }
        })
        .collect()
}

fn default_tab_size_for(lang: &str) -> usize {
    match lang {
        "java" | "kotlin" | "csharp" | "python" | "py" | "php" | "scala" | "groovy" => 4,
        _ => 2,
    }
}

fn split_command_line(raw: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut in_quote: Option<char> = None;
    let mut chars = raw.chars().peekable();
    let mut has_token = false;

    while let Some(ch) = chars.next() {
        if let Some(q) = in_quote {
            if ch == '\\' && q == '"' {
                if let Some(&next) = chars.peek() {
                    if next == '"' || next == '\\' {
                        cur.push(chars.next().unwrap());
                    } else {
                        cur.push(ch);
                    }
                } else {
                    cur.push(ch);
                }
            } else if ch == q {
                in_quote = None;
            } else {
                cur.push(ch);
            }
            has_token = true;
            continue;
        }
        match ch {
            '"' | '\'' => {
                in_quote = Some(ch);
                has_token = true;
            }
            c if c.is_whitespace() => {
                if has_token {
                    parts.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            _ => {
                cur.push(ch);
                has_token = true;
            }
        }
    }
    if has_token {
        parts.push(cur);
    }
    parts
}

/// Formats `content` using default options (`auto` mode: prefer external CLI, fall back to built-in).
pub fn format_code(
    workspace_root: &Path,
    relative_path: &Path,
    content: &str,
    language: &str,
) -> Result<FormatResult> {
    format_code_with_options(workspace_root, relative_path, content, language, None)
}

/// Formats `content` respecting optional user [`FormatOptions`] (custom CLI, mode, indent width, spaces/tabs).
pub fn format_code_with_options(
    workspace_root: &Path,
    relative_path: &Path,
    content: &str,
    language: &str,
    options: Option<&FormatOptions>,
) -> Result<FormatResult> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let safe_path = resolve_safe_write_path(&canon_root, relative_path)?;
    let rel_str = to_relative_slash_path(&canon_root, &safe_path);
    let lang = language.to_ascii_lowercase();

    let tab_size = options
        .and_then(|o| o.tab_size)
        .unwrap_or_else(|| default_tab_size_for(&lang))
        .clamp(1, 8);
    let insert_spaces = options.and_then(|o| o.insert_spaces).unwrap_or(true);
    let mode = options
        .and_then(|o| o.mode.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("auto");

    // Priority 1: Custom per-language formatter command (unless explicitly forced builtin)
    if mode != "builtin" {
        if let Some(custom_cmd) = options
            .and_then(|o| o.custom_command.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let tokens = split_command_line(custom_cmd);
            if !tokens.is_empty() {
                let exe_raw = &tokens[0];
                let exe_path = {
                    let p = Path::new(exe_raw);
                    if p.is_absolute() || exe_raw.contains('/') || exe_raw.contains('\\') {
                        if p.is_file() {
                            Some(p.to_path_buf())
                        } else {
                            None
                        }
                    } else {
                        find_executable(&canon_root, exe_raw)
                    }
                }
                .ok_or_else(|| CodeError::FormatterUnavailable {
                    language: lang.clone(),
                    message: format!("未找到自定义格式化命令 `{exe_raw}`，请检查路径或 PATH"),
                })?;

                let file_arg = if rel_str.is_empty() {
                    default_stdin_filename(&lang)
                } else {
                    rel_str.as_str()
                };
                let args_owned: Vec<String> = tokens[1..]
                    .iter()
                    .map(|t| t.replace("{file}", file_arg))
                    .collect();
                let arg_refs: Vec<&str> = args_owned.iter().map(String::as_str).collect();
                let exe_name = Path::new(exe_raw)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(exe_raw);
                let label = format!("custom ({exe_name})");
                let formatted = run_formatter_stdin(
                    &exe_path,
                    &arg_refs,
                    &canon_root,
                    content,
                    &label,
                    DEFAULT_FORMAT_TIMEOUT,
                )?;
                return Ok(FormatResult {
                    changed: formatted != content,
                    formatted,
                    formatter: label,
                });
            }
        }
    }

    // Priority 2: Built-in only mode
    if mode == "builtin" {
        return match lang.as_str() {
            "json" => format_json_builtin_opts(content, tab_size, insert_spaces),
            "jsonl" | "ndjson" => Ok(format_jsonl_builtin(content)?),
            "sql" | "ddl" | "dml" | "psql" | "mysql" | "sqlite" | "hql" | "plsql" => {
                Ok(format_sql_builtin(content))
            }
            "xml" | "svg" | "xaml" | "plist" => Ok(format_xml_builtin(content, "builtin-xml")),
            "html" | "htm" => Ok(format_xml_builtin(content, "builtin-html")),
            "toml" => format_toml_builtin(content),
            "css" | "scss" | "less" => Ok(format_css_builtin(content)),
            "java" | "kotlin" | "csharp" | "c" | "cpp" | "swift" | "scala" | "groovy" | "php"
            | "proto" | "dart" | "solidity" => Ok(format_clike_builtin(
                content,
                tab_size,
                insert_spaces,
                &format!("builtin-{lang}"),
            )),
            "typescript" | "tsx" | "javascript" | "jsx" | "ts" | "js" | "jsonc" => Ok(
                format_clike_builtin(content, tab_size, insert_spaces, "builtin-js"),
            ),
            "vue" | "svelte" | "astro" => Ok(format_sfc_builtin(
                content,
                tab_size,
                insert_spaces,
                &format!("builtin-{lang}"),
            )),
            _ => Err(CodeError::FormatterUnavailable {
                language: lang,
                message: "该语言暂无内置格式化器，请切换为「自动」或配置自定义命令".to_string(),
            }),
        };
    }

    // Priority 3: "auto" (external CLI with built-in fallback) or "external" (CLI only)
    let allow_builtin = mode != "external";

    match lang.as_str() {
        "json" => {
            if let Some(res) = try_biome_or_prettier(&canon_root, &rel_str, &lang, content) {
                return res;
            }
            if allow_builtin {
                format_json_builtin_opts(content, tab_size, insert_spaces)
            } else {
                Err(CodeError::FormatterUnavailable {
                    language: lang,
                    message: "请安装 `biome` 或 `prettier`".to_string(),
                })
            }
        }
        "jsonl" | "ndjson" => format_jsonl_builtin(content),
        "sql" | "ddl" | "dml" | "psql" | "mysql" | "sqlite" | "hql" | "plsql" => {
            Ok(format_sql_builtin(content))
        }
        "xml" | "svg" | "xaml" | "plist" => Ok(format_xml_builtin(content, "builtin-xml")),
        "toml" => {
            if let Some(taplo) = find_executable(&canon_root, "taplo") {
                if let Ok(formatted) = run_formatter_stdin(
                    &taplo,
                    &["fmt", "-"],
                    &canon_root,
                    content,
                    "taplo fmt",
                    DEFAULT_FORMAT_TIMEOUT,
                ) {
                    return Ok(FormatResult {
                        changed: formatted != content,
                        formatted,
                        formatter: "taplo fmt".to_string(),
                    });
                }
            }
            if allow_builtin {
                format_toml_builtin(content)
            } else {
                Err(CodeError::FormatterUnavailable {
                    language: lang,
                    message: "请安装 `taplo` 并确保位于 PATH 中".to_string(),
                })
            }
        }
        "rust" | "rs" => {
            let edition = detect_rust_edition(&canon_root, &safe_path);
            let bin = find_executable(&canon_root, "rustfmt").ok_or_else(|| {
                CodeError::FormatterUnavailable {
                    language: lang.clone(),
                    message: "请通过 `rustup component add rustfmt` 安装 `rustfmt`".to_string(),
                }
            })?;
            let formatted = run_formatter_stdin(
                &bin,
                &["--edition", edition],
                &canon_root,
                content,
                "rustfmt",
                DEFAULT_FORMAT_TIMEOUT,
            )?;
            Ok(FormatResult {
                changed: formatted != content,
                formatted,
                formatter: "rustfmt".to_string(),
            })
        }
        "go" => {
            let bin = find_executable(&canon_root, "gofmt").ok_or_else(|| {
                CodeError::FormatterUnavailable {
                    language: lang.clone(),
                    message: "请安装 Go 工具链并确保 `gofmt` 在 PATH 中".to_string(),
                }
            })?;
            let formatted = run_formatter_stdin(
                &bin,
                &[],
                &canon_root,
                content,
                "gofmt",
                DEFAULT_FORMAT_TIMEOUT,
            )?;
            Ok(FormatResult {
                changed: formatted != content,
                formatted,
                formatter: "gofmt".to_string(),
            })
        }
        "python" | "py" => {
            let filename = if rel_str.is_empty() {
                "stdin.py"
            } else {
                rel_str.as_str()
            };
            if let Some(ruff) = find_executable(&canon_root, "ruff") {
                let formatted = run_formatter_stdin(
                    &ruff,
                    &["format", "--stdin-filename", filename, "-"],
                    &canon_root,
                    content,
                    "ruff format",
                    DEFAULT_FORMAT_TIMEOUT,
                )?;
                return Ok(FormatResult {
                    changed: formatted != content,
                    formatted,
                    formatter: "ruff format".to_string(),
                });
            }
            if let Some(black) = find_executable(&canon_root, "black") {
                let formatted = run_formatter_stdin(
                    &black,
                    &["--quiet", "--stdin-filename", filename, "-"],
                    &canon_root,
                    content,
                    "black",
                    DEFAULT_FORMAT_TIMEOUT,
                )?;
                return Ok(FormatResult {
                    changed: formatted != content,
                    formatted,
                    formatter: "black".to_string(),
                });
            }
            Err(CodeError::FormatterUnavailable {
                language: lang,
                message: "请安装 `ruff` 或 `black` 并确保位于 PATH 或项目 .venv 中".to_string(),
            })
        }
        "css" | "scss" | "less" => {
            if let Some(res) = try_biome_or_prettier(&canon_root, &rel_str, &lang, content) {
                return res;
            }
            if allow_builtin {
                Ok(format_css_builtin(content))
            } else {
                Err(CodeError::FormatterUnavailable {
                    language: lang,
                    message: "请安装 `biome` 或 `prettier`".to_string(),
                })
            }
        }
        "html" | "htm" => {
            if let Some(res) = try_prettier(&canon_root, &rel_str, &lang, content) {
                return res;
            }
            if allow_builtin {
                Ok(format_xml_builtin(content, "builtin-html"))
            } else {
                Err(CodeError::FormatterUnavailable {
                    language: lang,
                    message: "请安装 `prettier`".to_string(),
                })
            }
        }
        "typescript" | "tsx" | "javascript" | "jsx" | "ts" | "js" | "jsonc" => {
            if let Some(res) = try_biome_or_prettier(&canon_root, &rel_str, &lang, content) {
                return res;
            }
            if allow_builtin {
                Ok(format_clike_builtin(
                    content,
                    tab_size,
                    insert_spaces,
                    "builtin-js",
                ))
            } else {
                Err(CodeError::FormatterUnavailable {
                    language: lang,
                    message: "请在项目 node_modules/.bin 或全局 PATH 中安装 `biome` 或 `prettier`"
                        .to_string(),
                })
            }
        }
        "vue" | "svelte" | "astro" => {
            if let Some(res) = try_prettier(&canon_root, &rel_str, &lang, content) {
                return res;
            }
            if allow_builtin {
                Ok(format_sfc_builtin(
                    content,
                    tab_size,
                    insert_spaces,
                    &format!("builtin-{lang}"),
                ))
            } else {
                Err(CodeError::FormatterUnavailable {
                    language: lang,
                    message: "请在项目 node_modules/.bin 或全局 PATH 中安装 `prettier`".to_string(),
                })
            }
        }
        "markdown" | "md" | "yaml" | "yml" | "graphql" => {
            if let Some(res) = try_prettier(&canon_root, &rel_str, &lang, content) {
                return res;
            }
            Err(CodeError::FormatterUnavailable {
                language: lang,
                message: "请在项目 node_modules/.bin 或全局 PATH 中安装 `prettier`".to_string(),
            })
        }
        "java" => {
            if let Some(res) = try_google_java_format(&canon_root, content, tab_size) {
                return res;
            }
            if let Some(res) = try_clang_format(&canon_root, &rel_str, &lang, content) {
                return res;
            }
            if allow_builtin {
                Ok(format_clike_builtin(
                    content,
                    tab_size,
                    insert_spaces,
                    "builtin-java",
                ))
            } else {
                Err(CodeError::FormatterUnavailable {
                    language: lang,
                    message: "请安装 `google-java-format` 或 `clang-format`，或在设置中切换为「自动/仅内置」或填写自定义命令".to_string(),
                })
            }
        }
        "c" | "cpp" | "csharp" | "proto" => {
            if let Some(res) = try_clang_format(&canon_root, &rel_str, &lang, content) {
                return res;
            }
            if allow_builtin {
                Ok(format_clike_builtin(
                    content,
                    tab_size,
                    insert_spaces,
                    &format!("builtin-{lang}"),
                ))
            } else {
                Err(CodeError::FormatterUnavailable {
                    language: lang,
                    message: "请安装 `clang-format` 并确保位于 PATH 中".to_string(),
                })
            }
        }
        "kotlin" | "swift" | "scala" | "groovy" | "php" | "solidity" => {
            if allow_builtin {
                Ok(format_clike_builtin(
                    content,
                    tab_size,
                    insert_spaces,
                    &format!("builtin-{lang}"),
                ))
            } else {
                Err(CodeError::FormatterUnavailable {
                    language: lang,
                    message: "请在设置中为该语言配置自定义外部格式化命令".to_string(),
                })
            }
        }
        "shell" | "sh" | "bash" | "zsh" => {
            let bin = find_executable(&canon_root, "shfmt").ok_or_else(|| {
                CodeError::FormatterUnavailable {
                    language: lang.clone(),
                    message: "请安装 `shfmt` 并确保位于 PATH 中".to_string(),
                }
            })?;
            let indent_str = tab_size.to_string();
            let formatted = run_formatter_stdin(
                &bin,
                &["-i", indent_str.as_str()],
                &canon_root,
                content,
                "shfmt",
                DEFAULT_FORMAT_TIMEOUT,
            )?;
            Ok(FormatResult {
                changed: formatted != content,
                formatted,
                formatter: "shfmt".to_string(),
            })
        }
        "lua" => {
            let bin = find_executable(&canon_root, "stylua").ok_or_else(|| {
                CodeError::FormatterUnavailable {
                    language: lang.clone(),
                    message: "请安装 `stylua` 并确保位于 PATH 中".to_string(),
                }
            })?;
            let formatted = run_formatter_stdin(
                &bin,
                &["-"],
                &canon_root,
                content,
                "stylua",
                DEFAULT_FORMAT_TIMEOUT,
            )?;
            Ok(FormatResult {
                changed: formatted != content,
                formatted,
                formatter: "stylua".to_string(),
            })
        }
        "zig" => {
            let bin = find_executable(&canon_root, "zig").ok_or_else(|| {
                CodeError::FormatterUnavailable {
                    language: lang.clone(),
                    message: "请安装 Zig 工具链并确保 `zig` 在 PATH 中".to_string(),
                }
            })?;
            let formatted = run_formatter_stdin(
                &bin,
                &["fmt", "--stdin"],
                &canon_root,
                content,
                "zig fmt",
                DEFAULT_FORMAT_TIMEOUT,
            )?;
            Ok(FormatResult {
                changed: formatted != content,
                formatted,
                formatter: "zig fmt".to_string(),
            })
        }
        "dart" => {
            if let Some(bin) = find_executable(&canon_root, "dart") {
                let formatted = run_formatter_stdin(
                    &bin,
                    &["format"],
                    &canon_root,
                    content,
                    "dart format",
                    DEFAULT_FORMAT_TIMEOUT,
                )?;
                return Ok(FormatResult {
                    changed: formatted != content,
                    formatted,
                    formatter: "dart format".to_string(),
                });
            }
            if allow_builtin {
                Ok(format_clike_builtin(
                    content,
                    tab_size,
                    insert_spaces,
                    "builtin-dart",
                ))
            } else {
                Err(CodeError::FormatterUnavailable {
                    language: lang,
                    message: "请安装 Dart SDK 并确保 `dart` 在 PATH 中".to_string(),
                })
            }
        }
        "terraform" | "hcl" => {
            let bin = find_executable(&canon_root, "terraform").ok_or_else(|| {
                CodeError::FormatterUnavailable {
                    language: lang.clone(),
                    message: "请安装 `terraform` CLI 并确保位于 PATH 中".to_string(),
                }
            })?;
            let formatted = run_formatter_stdin(
                &bin,
                &["fmt", "-"],
                &canon_root,
                content,
                "terraform fmt",
                DEFAULT_FORMAT_TIMEOUT,
            )?;
            Ok(FormatResult {
                changed: formatted != content,
                formatted,
                formatter: "terraform fmt".to_string(),
            })
        }
        _ => Err(CodeError::FormatterUnavailable {
            language: lang,
            message: "该语言暂无内置或外部格式化器".to_string(),
        }),
    }
}

fn try_google_java_format(
    canon_root: &Path,
    content: &str,
    tab_size: usize,
) -> Option<Result<FormatResult>> {
    let bin = find_executable(canon_root, "google-java-format")?;
    let args: &[&str] = if tab_size >= 4 {
        &["--aosp", "-"]
    } else {
        &["-"]
    };
    let res = run_formatter_stdin(
        &bin,
        args,
        canon_root,
        content,
        "google-java-format",
        DEFAULT_FORMAT_TIMEOUT,
    )
    .map(|formatted| FormatResult {
        changed: formatted != content,
        formatted,
        formatter: "google-java-format".to_string(),
    });
    Some(res)
}

fn try_clang_format(
    canon_root: &Path,
    rel_str: &str,
    lang: &str,
    content: &str,
) -> Option<Result<FormatResult>> {
    let bin = find_executable(canon_root, "clang-format")?;
    let assume = if rel_str.is_empty() {
        default_stdin_filename(lang)
    } else {
        rel_str
    };
    let assume_arg = format!("--assume-filename={assume}");
    let res = run_formatter_stdin(
        &bin,
        &[assume_arg.as_str()],
        canon_root,
        content,
        "clang-format",
        DEFAULT_FORMAT_TIMEOUT,
    )
    .map(|formatted| FormatResult {
        changed: formatted != content,
        formatted,
        formatter: "clang-format".to_string(),
    });
    Some(res)
}

fn try_prettier(
    canon_root: &Path,
    rel_str: &str,
    lang: &str,
    content: &str,
) -> Option<Result<FormatResult>> {
    let bin = find_executable(canon_root, "prettier")?;
    let filepath = if rel_str.is_empty() {
        default_stdin_filename(lang)
    } else {
        rel_str
    };
    let res = run_formatter_stdin(
        &bin,
        &["--stdin-filepath", filepath],
        canon_root,
        content,
        "prettier",
        DEFAULT_FORMAT_TIMEOUT,
    )
    .map(|formatted| FormatResult {
        changed: formatted != content,
        formatted,
        formatter: "prettier".to_string(),
    });
    Some(res)
}

fn try_biome_or_prettier(
    canon_root: &Path,
    rel_str: &str,
    lang: &str,
    content: &str,
) -> Option<Result<FormatResult>> {
    if let Some(biome) = find_executable(canon_root, "biome") {
        let filepath = if rel_str.is_empty() {
            default_stdin_filename(lang)
        } else {
            rel_str
        };
        if let Ok(formatted) = run_formatter_stdin(
            &biome,
            &["format", "--stdin-file-path", filepath],
            canon_root,
            content,
            "biome",
            DEFAULT_FORMAT_TIMEOUT,
        ) {
            return Some(Ok(FormatResult {
                changed: formatted != content,
                formatted,
                formatter: "biome".to_string(),
            }));
        }
    }
    try_prettier(canon_root, rel_str, lang, content)
}

fn format_json_builtin_opts(
    content: &str,
    tab_size: usize,
    insert_spaces: bool,
) -> Result<FormatResult> {
    let value: serde_json::Value =
        serde_json::from_str(content).map_err(|err| CodeError::FormatterFailed {
            formatter: "builtin-json".to_string(),
            message: err.to_string(),
        })?;
    let mut formatted =
        serde_json::to_string_pretty(&value).map_err(|err| CodeError::FormatterFailed {
            formatter: "builtin-json".to_string(),
            message: err.to_string(),
        })?;
    if !insert_spaces || tab_size != 2 {
        let indent_unit = if insert_spaces {
            " ".repeat(tab_size)
        } else {
            "\t".to_string()
        };
        formatted = formatted
            .lines()
            .map(|line| {
                let spaces = line.bytes().take_while(|&b| b == b' ').count();
                let level = spaces / 2;
                let rest = &line[spaces..];
                format!("{}{}", indent_unit.repeat(level), rest)
            })
            .collect::<Vec<_>>()
            .join("\n");
    }
    if content.ends_with("\r\n") {
        formatted = formatted.replace('\n', "\r\n");
        formatted.push_str("\r\n");
    } else if content.ends_with('\n') {
        formatted.push('\n');
    }
    Ok(FormatResult {
        changed: formatted != content,
        formatted,
        formatter: "builtin-json".to_string(),
    })
}

fn format_jsonl_builtin(content: &str) -> Result<FormatResult> {
    let use_crlf = content.contains("\r\n");
    let mut out_lines = Vec::new();
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let value: serde_json::Value =
            serde_json::from_str(trimmed).map_err(|err| CodeError::FormatterFailed {
                formatter: "builtin-jsonl".to_string(),
                message: format!("第 {} 行 JSON 解析失败: {err}", idx + 1),
            })?;
        let compact = serde_json::to_string(&value).map_err(|err| CodeError::FormatterFailed {
            formatter: "builtin-jsonl".to_string(),
            message: err.to_string(),
        })?;
        out_lines.push(compact);
    }
    let sep = if use_crlf { "\r\n" } else { "\n" };
    let mut formatted = out_lines.join(sep);
    if !formatted.is_empty() && content.ends_with('\n') {
        formatted.push_str(sep);
    }
    Ok(FormatResult {
        changed: formatted != content,
        formatted,
        formatter: "builtin-jsonl".to_string(),
    })
}

fn format_toml_builtin(content: &str) -> Result<FormatResult> {
    // Validate first with real TOML parser for honest line/column diagnostics.
    toml::from_str::<toml::Value>(content).map_err(|err| CodeError::FormatterFailed {
        formatter: "builtin-toml".to_string(),
        message: err.to_string(),
    })?;

    let use_crlf = content.contains("\r\n");
    let mut out: Vec<String> = Vec::new();
    let mut prev_blank = true;

    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            if !prev_blank {
                out.push(String::new());
                prev_blank = true;
            }
            continue;
        }
        if trimmed.starts_with('#') {
            out.push(trimmed.to_string());
            prev_blank = false;
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            if !out.is_empty() && !prev_blank {
                out.push(String::new());
            }
            out.push(trimmed.to_string());
            prev_blank = false;
            continue;
        }
        // Normalize `key = value` spacing outside quotes/comments.
        if let Some((lhs, rhs)) = split_toml_key_value(trimmed) {
            out.push(format!("{lhs} = {rhs}"));
        } else {
            out.push(raw_line.trim_end().to_string());
        }
        prev_blank = false;
    }

    while out.last().is_some_and(|l| l.is_empty()) {
        out.pop();
    }

    let sep = if use_crlf { "\r\n" } else { "\n" };
    let mut formatted = out.join(sep);
    if !formatted.is_empty() && (content.ends_with('\n') || !out.is_empty()) {
        formatted.push_str(sep);
    }
    Ok(FormatResult {
        changed: formatted != content,
        formatted,
        formatter: "builtin-toml".to_string(),
    })
}

fn split_toml_key_value(line: &str) -> Option<(String, String)> {
    let mut in_single = false;
    let mut in_double = false;
    let mut escape = false;
    for (idx, ch) in line.char_indices() {
        if in_double {
            if escape {
                escape = false;
            } else if ch == '\\' {
                escape = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => in_double = true,
            '\'' => in_single = true,
            '#' => return None,
            '=' => {
                let lhs = line[..idx].trim();
                let rhs = line[idx + 1..].trim();
                if lhs.is_empty() || rhs.is_empty() {
                    return None;
                }
                return Some((lhs.to_string(), rhs.to_string()));
            }
            _ => {}
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Built-in SQL Formatter (Lexer-driven, multi-dialect, zero external deps)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum SqlTokKind {
    Word,
    StringLit,
    QuotedIdent,
    LineComment,
    BlockComment,
    Param,
    Number,
    LParen,
    RParen,
    Comma,
    Semicolon,
    Op,
}

#[derive(Debug, Clone)]
struct SqlTok {
    kind: SqlTokKind,
    text: String,
}

fn lex_sql(input: &str) -> Vec<SqlTok> {
    let mut tokens = Vec::new();
    let chars: Vec<char> = input.chars().collect();
    let len = chars.len();
    let mut i = 0;

    while i < len {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }

        // Line comment `--` or `#` (MySQL)
        if ch == '-' && i + 1 < len && chars[i + 1] == '-' {
            let start = i;
            i += 2;
            while i < len && chars[i] != '\n' {
                i += 1;
            }
            let text: String = chars[start..i].iter().collect();
            tokens.push(SqlTok {
                kind: SqlTokKind::LineComment,
                text: text.trim_end().to_string(),
            });
            continue;
        }
        if ch == '#' && (i + 1 >= len || chars[i + 1] != '>') {
            let start = i;
            i += 1;
            while i < len && chars[i] != '\n' {
                i += 1;
            }
            let text: String = chars[start..i].iter().collect();
            tokens.push(SqlTok {
                kind: SqlTokKind::LineComment,
                text: text.trim_end().to_string(),
            });
            continue;
        }

        // Block comment `/* ... */`
        if ch == '/' && i + 1 < len && chars[i + 1] == '*' {
            let start = i;
            i += 2;
            while i + 1 < len && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = if i + 1 < len { i + 2 } else { len };
            let text: String = chars[start..i].iter().collect();
            tokens.push(SqlTok {
                kind: SqlTokKind::BlockComment,
                text,
            });
            continue;
        }

        // Single-quoted string (supports '' escape and backslash escape)
        if ch == '\'' {
            let start = i;
            i += 1;
            while i < len {
                if chars[i] == '\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if chars[i] == '\'' {
                    if i + 1 < len && chars[i + 1] == '\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            tokens.push(SqlTok {
                kind: SqlTokKind::StringLit,
                text: chars[start..i].iter().collect(),
            });
            continue;
        }

        // Quoted identifier: backtick, double quote, or SQL Server [bracket]
        if ch == '`' || ch == '"' || ch == '[' {
            let close = if ch == '[' { ']' } else { ch };
            let start = i;
            i += 1;
            while i < len {
                if chars[i] == close {
                    if close != ']' && i + 1 < len && chars[i + 1] == close {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            tokens.push(SqlTok {
                kind: SqlTokKind::QuotedIdent,
                text: chars[start..i].iter().collect(),
            });
            continue;
        }

        // Parameters: `:name`, `$1`, `@var`, `?`
        if (ch == ':' && i + 1 < len && (chars[i + 1].is_ascii_alphanumeric() || chars[i + 1] == '_'))
            || (ch == '$' && i + 1 < len && chars[i + 1].is_ascii_alphanumeric())
            || (ch == '@' && i + 1 < len && (chars[i + 1].is_ascii_alphanumeric() || chars[i + 1] == '_'))
        {
            let start = i;
            i += 1;
            while i < len && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '$') {
                i += 1;
            }
            tokens.push(SqlTok {
                kind: SqlTokKind::Param,
                text: chars[start..i].iter().collect(),
            });
            continue;
        }

        if ch == '(' {
            tokens.push(SqlTok {
                kind: SqlTokKind::LParen,
                text: "(".to_string(),
            });
            i += 1;
            continue;
        }
        if ch == ')' {
            tokens.push(SqlTok {
                kind: SqlTokKind::RParen,
                text: ")".to_string(),
            });
            i += 1;
            continue;
        }
        if ch == ',' {
            tokens.push(SqlTok {
                kind: SqlTokKind::Comma,
                text: ",".to_string(),
            });
            i += 1;
            continue;
        }
        if ch == ';' {
            tokens.push(SqlTok {
                kind: SqlTokKind::Semicolon,
                text: ";".to_string(),
            });
            i += 1;
            continue;
        }

        // Numeric literal
        if ch.is_ascii_digit() {
            let start = i;
            while i < len && (chars[i].is_ascii_alphanumeric() || chars[i] == '.') {
                i += 1;
            }
            tokens.push(SqlTok {
                kind: SqlTokKind::Number,
                text: chars[start..i].iter().collect(),
            });
            continue;
        }

        // Identifier / keyword
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            while i < len && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '$') {
                i += 1;
            }
            tokens.push(SqlTok {
                kind: SqlTokKind::Word,
                text: chars[start..i].iter().collect(),
            });
            continue;
        }

        // Multi-char operators
        let two: String = chars[i..(i + 2).min(len)].iter().collect();
        if matches!(
            two.as_str(),
            "<=" | ">=" | "<>" | "!=" | "||" | "::" | "->" | "->>" | "#>" | "#>>" | ":=" | "=="
        ) {
            tokens.push(SqlTok {
                kind: SqlTokKind::Op,
                text: two,
            });
            i += 2;
            continue;
        }

        tokens.push(SqlTok {
            kind: SqlTokKind::Op,
            text: ch.to_string(),
        });
        i += 1;
    }

    tokens
}

const SQL_UPPER_KEYWORDS: &[&str] = &[
    "SELECT", "DISTINCT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "IS", "NULL", "AS", "ON",
    "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "NATURAL", "USING", "GROUP", "BY",
    "HAVING", "ORDER", "ASC", "DESC", "NULLS", "FIRST", "LAST", "LIMIT", "OFFSET", "FETCH", "NEXT",
    "ROWS", "ONLY", "UNION", "ALL", "INTERSECT", "EXCEPT", "INSERT", "INTO", "VALUES", "UPDATE",
    "SET", "DELETE", "MERGE", "WITH", "RECURSIVE", "RETURNING", "CASE", "WHEN", "THEN", "ELSE",
    "END", "EXISTS", "BETWEEN", "LIKE", "ILIKE", "SIMILAR", "CAST", "CREATE", "ALTER", "DROP",
    "TRUNCATE", "TABLE", "TABLES", "VIEW", "MATERIALIZED", "INDEX", "UNIQUE", "TRIGGER", "FUNCTION",
    "PROCEDURE", "DATABASE", "SCHEMA", "IF", "REPLACE", "TEMP", "TEMPORARY", "PRIMARY", "FOREIGN",
    "KEY", "REFERENCES", "CONSTRAINT", "DEFAULT", "CHECK", "AUTO_INCREMENT", "AUTOINCREMENT",
    "SERIAL", "BIGSERIAL", "ENGINE", "CHARSET", "COLLATE", "COMMENT", "BEGIN", "COMMIT", "ROLLBACK",
    "TRANSACTION", "GRANT", "REVOKE", "EXPLAIN", "ANALYZE", "PRAGMA", "OVER", "PARTITION", "WINDOW",
    "FILTER", "CONFLICT", "DO", "NOTHING", "TRUE", "FALSE", "CASCADE", "RESTRICT", "ADD", "COLUMN",
    "RENAME", "TO", "SHOW", "USE",
];

fn is_sql_keyword(word: &str) -> bool {
    let upper = word.to_ascii_uppercase();
    SQL_UPPER_KEYWORDS.contains(&upper.as_str())
}

fn find_matching_rparen(tokens: &[SqlTok], open_idx: usize) -> usize {
    let mut depth = 0usize;
    for (i, tok) in tokens.iter().enumerate().skip(open_idx) {
        match tok.kind {
            SqlTokKind::LParen => depth += 1,
            SqlTokKind::RParen => {
                depth -= 1;
                if depth == 0 {
                    return i;
                }
            }
            _ => {}
        }
    }
    tokens.len().saturating_sub(1)
}

fn is_ddl_paren_block(tokens: &[SqlTok], open_idx: usize) -> bool {
    if open_idx == 0 {
        return false;
    }
    let close_idx = find_matching_rparen(tokens, open_idx);
    // Walk backwards up to 8 tokens to check for CREATE [TEMP] TABLE [IF NOT EXISTS] name
    let start = open_idx.saturating_sub(8);
    let mut saw_create = false;
    let mut saw_table = false;
    for tok in &tokens[start..open_idx] {
        if tok.kind == SqlTokKind::Word {
            let u = tok.text.to_ascii_uppercase();
            if u == "CREATE" {
                saw_create = true;
            } else if u == "TABLE" && saw_create {
                saw_table = true;
            }
        }
    }
    if saw_table {
        return true;
    }
    // Check for subquery inside parens `(SELECT ...)` or `(WITH ...)`
    if let Some(first) = tokens.get(open_idx + 1) {
        if first.kind == SqlTokKind::Word {
            let u = first.text.to_ascii_uppercase();
            if u == "SELECT" || u == "WITH" {
                return true;
            }
        }
    }
    // Multi-item long paren list
    let inner = &tokens[open_idx + 1..close_idx];
    let inner_len: usize = inner.iter().map(|t| t.text.len() + 1).sum();
    let comma_count = inner.iter().filter(|t| t.kind == SqlTokKind::Comma).count();
    comma_count >= 4 && inner_len > 70
}

fn sql_upper_at(tokens: &[SqlTok], idx: usize) -> Option<String> {
    tokens.get(idx).and_then(|t| {
        if t.kind == SqlTokKind::Word {
            Some(t.text.to_ascii_uppercase())
        } else {
            None
        }
    })
}

fn format_sql_builtin(content: &str) -> FormatResult {
    let tokens = lex_sql(content);
    if tokens.is_empty() {
        return FormatResult {
            formatted: String::new(),
            formatter: "builtin-sql".to_string(),
            changed: !content.is_empty(),
        };
    }

    let use_crlf = content.contains("\r\n");
    let mut out = String::with_capacity(content.len() + 128);
    let mut indent: usize = 0;
    let mut paren_stack: Vec<bool> = Vec::new(); // true => multiline block paren
    let mut in_select_list = false;
    let mut case_depth: usize = 0;
    let mut at_line_start = true;
    let mut need_space = false;

    let push_newline = |out: &mut String, indent: usize, at_start: &mut bool, need_sp: &mut bool| {
        while out.ends_with(' ') || out.ends_with('\t') {
            out.pop();
        }
        out.push('\n');
        for _ in 0..indent {
            out.push_str("  ");
        }
        *at_start = true;
        *need_sp = false;
    };

    let push_text = |out: &mut String, text: &str, at_start: &mut bool, need_sp: &mut bool| {
        if *need_sp && !*at_start {
            out.push(' ');
        }
        out.push_str(text);
        *at_start = false;
        *need_sp = true;
    };

    let mut i = 0;
    while i < tokens.len() {
        let tok = &tokens[i];
        let prev = i.checked_sub(1).and_then(|p| tokens.get(p));
        let prev_is_dot = prev.is_some_and(|p| p.kind == SqlTokKind::Op && p.text == ".");

        match tok.kind {
            SqlTokKind::LineComment => {
                if !at_line_start {
                    out.push(' ');
                }
                out.push_str(&tok.text);
                push_newline(&mut out, indent, &mut at_line_start, &mut need_space);
                i += 1;
                continue;
            }
            SqlTokKind::BlockComment => {
                push_text(&mut out, &tok.text, &mut at_line_start, &mut need_space);
                if tok.text.contains('\n') {
                    push_newline(&mut out, indent, &mut at_line_start, &mut need_space);
                }
                i += 1;
                continue;
            }
            SqlTokKind::Semicolon => {
                need_space = false;
                while out.ends_with(' ') {
                    out.pop();
                }
                out.push(';');
                in_select_list = false;
                case_depth = 0;
                if i + 1 < tokens.len() {
                    out.push('\n');
                    push_newline(&mut out, 0, &mut at_line_start, &mut need_space);
                    indent = 0;
                    paren_stack.clear();
                } else {
                    at_line_start = false;
                    need_space = false;
                }
                i += 1;
                continue;
            }
            SqlTokKind::Comma => {
                need_space = false;
                while out.ends_with(' ') {
                    out.pop();
                }
                out.push(',');
                let in_block_paren = paren_stack.last().copied().unwrap_or(false);
                if in_block_paren || in_select_list {
                    push_newline(&mut out, indent, &mut at_line_start, &mut need_space);
                } else {
                    need_space = true;
                    at_line_start = false;
                }
                i += 1;
                continue;
            }
            SqlTokKind::LParen => {
                let is_block = is_ddl_paren_block(&tokens, i);
                let after_word = prev.is_some_and(|p| p.kind == SqlTokKind::Word);
                let prev_kw = prev.and_then(|p| {
                    if p.kind == SqlTokKind::Word {
                        Some(p.text.to_ascii_uppercase())
                    } else {
                        None
                    }
                });
                let no_space_before = !is_block
                    && after_word
                    && prev_kw.as_deref().is_some_and(|k| {
                        !is_sql_keyword(k)
                            || matches!(
                                k,
                                "CAST"
                                    | "COUNT"
                                    | "SUM"
                                    | "AVG"
                                    | "MIN"
                                    | "MAX"
                                    | "COALESCE"
                                    | "IF"
                                    | "OVER"
                                    | "FILTER"
                            )
                    });
                if no_space_before {
                    need_space = false;
                }
                push_text(&mut out, "(", &mut at_line_start, &mut need_space);
                paren_stack.push(is_block);
                if is_block {
                    indent += 1;
                    push_newline(&mut out, indent, &mut at_line_start, &mut need_space);
                } else {
                    need_space = false;
                }
                i += 1;
                continue;
            }
            SqlTokKind::RParen => {
                let was_block = paren_stack.pop().unwrap_or(false);
                if was_block {
                    indent = indent.saturating_sub(1);
                    push_newline(&mut out, indent, &mut at_line_start, &mut need_space);
                }
                while out.ends_with(' ') {
                    out.pop();
                }
                out.push(')');
                at_line_start = false;
                need_space = true;
                i += 1;
                continue;
            }
            SqlTokKind::Op => {
                if tok.text == "." || tok.text == "::" {
                    while out.ends_with(' ') {
                        out.pop();
                    }
                    out.push_str(&tok.text);
                    at_line_start = false;
                    need_space = false;
                } else {
                    push_text(&mut out, &tok.text, &mut at_line_start, &mut need_space);
                }
                i += 1;
                continue;
            }
            SqlTokKind::Word => {
                let upper = tok.text.to_ascii_uppercase();
                let next_upper = sql_upper_at(&tokens, i + 1);
                let next2_upper = sql_upper_at(&tokens, i + 2);

                // Avoid breaking compound phrases like `ORDER BY`, `GROUP BY`, `LEFT JOIN`
                if !prev_is_dot && is_sql_keyword(&tok.text) {
                    let clause_newline = matches!(
                        upper.as_str(),
                        "FROM" | "WHERE" | "HAVING" | "LIMIT" | "OFFSET" | "SET" | "VALUES"
                            | "RETURNING" | "UNION" | "INTERSECT" | "EXCEPT" | "JOIN"
                    ) || (matches!(upper.as_str(), "GROUP" | "ORDER" | "PARTITION")
                        && next_upper.as_deref() == Some("BY"))
                        || (matches!(upper.as_str(), "INNER" | "LEFT" | "RIGHT" | "FULL" | "CROSS" | "NATURAL")
                            && (next_upper.as_deref() == Some("JOIN")
                                || (next_upper.as_deref() == Some("OUTER")
                                    && next2_upper.as_deref() == Some("JOIN"))))
                        || (upper == "AND" && case_depth == 0 && !in_select_list)
                        || (upper == "OR" && case_depth == 0 && !in_select_list);

                    // Special handling: `SELECT`
                    if upper == "SELECT" {
                        if !out.is_empty() && !at_line_start {
                            push_newline(&mut out, indent, &mut at_line_start, &mut need_space);
                        }
                        push_text(&mut out, "SELECT", &mut at_line_start, &mut need_space);
                        in_select_list = true;
                        i += 1;
                        continue;
                    }

                    // Keep `LEFT OUTER JOIN` / `INNER JOIN` on one line
                    if upper == "JOIN"
                        && prev.is_some_and(|p| {
                            p.kind == SqlTokKind::Word
                                && matches!(
                                    p.text.to_ascii_uppercase().as_str(),
                                    "INNER" | "LEFT" | "RIGHT" | "FULL" | "CROSS" | "OUTER" | "NATURAL"
                                )
                        })
                    {
                        push_text(&mut out, "JOIN", &mut at_line_start, &mut need_space);
                        i += 1;
                        continue;
                    }

                    // Don't newline `ON` inside `ON CONFLICT` / `ON DELETE` / `ON UPDATE`
                    let is_join_on = upper == "ON"
                        && !matches!(
                            next_upper.as_deref(),
                            Some("CONFLICT" | "DELETE" | "UPDATE" | "DUPLICATE")
                        )
                        && !matches!(
                            sql_upper_at(&tokens, i.saturating_sub(2)),
                            Some(ref s) if s == "CREATE"
                        );

                    // Keep `SET` inside `ON UPDATE` / `ON DELETE` inline
                    let is_top_set = upper == "SET"
                        && !prev.is_some_and(|p| {
                            matches!(
                                p.text.to_ascii_uppercase().as_str(),
                                "DELETE" | "UPDATE"
                            )
                        });

                    if upper == "CASE" {
                        case_depth += 1;
                    } else if upper == "END" {
                        case_depth = case_depth.saturating_sub(1);
                        push_newline(&mut out, indent, &mut at_line_start, &mut need_space);
                    } else if matches!(upper.as_str(), "WHEN" | "ELSE") && case_depth > 0 {
                        push_newline(&mut out, indent + 1, &mut at_line_start, &mut need_space);
                    } else if (clause_newline && (upper != "SET" || is_top_set)) || (is_join_on && !in_select_list) {
                        in_select_list = false;
                        if !out.is_empty() && !at_line_start {
                            let extra_indent = if matches!(upper.as_str(), "AND" | "OR") || is_join_on {
                                indent + 1
                            } else {
                                indent
                            };
                            push_newline(&mut out, extra_indent, &mut at_line_start, &mut need_space);
                        }
                    }

                    push_text(&mut out, &upper, &mut at_line_start, &mut need_space);
                } else {
                    push_text(&mut out, &tok.text, &mut at_line_start, &mut need_space);
                }
                i += 1;
                continue;
            }
            SqlTokKind::StringLit | SqlTokKind::QuotedIdent | SqlTokKind::Param | SqlTokKind::Number => {
                push_text(&mut out, &tok.text, &mut at_line_start, &mut need_space);
                i += 1;
                continue;
            }
        }
    }

    let trimmed_end = out.trim_end().to_string();
    let mut formatted = if use_crlf {
        trimmed_end.replace('\n', "\r\n")
    } else {
        trimmed_end
    };
    if !formatted.is_empty() && content.ends_with('\n') {
        formatted.push_str(if use_crlf { "\r\n" } else { "\n" });
    }
    FormatResult {
        changed: formatted != content,
        formatted,
        formatter: "builtin-sql".to_string(),
    }
}

// ---------------------------------------------------------------------------
// Built-in XML / SVG / HTML Formatter
// ---------------------------------------------------------------------------

fn format_xml_builtin(content: &str, label: &str) -> FormatResult {
    let use_crlf = content.contains("\r\n");
    let mut out = Vec::new();
    let mut indent: usize = 0;
    let bytes = content.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    let void_html = [
        "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
        "source", "track", "wbr",
    ];

    while i < len {
        if bytes[i] == b'<' {
            let start = i;
            if content[i..].starts_with("<!--") {
                if let Some(end) = content[i + 4..].find("-->") {
                    i = i + 4 + end + 3;
                } else {
                    i = len;
                }
                let tok = content[start..i].trim();
                out.push(format!("{}{}", "  ".repeat(indent), tok));
                continue;
            }
            if content[i..].starts_with("<![CDATA[") {
                if let Some(end) = content[i + 9..].find("]]>") {
                    i = i + 9 + end + 3;
                } else {
                    i = len;
                }
                let tok = content[start..i].trim();
                out.push(format!("{}{}", "  ".repeat(indent), tok));
                continue;
            }
            let mut in_quote: Option<u8> = None;
            i += 1;
            while i < len {
                let b = bytes[i];
                if let Some(q) = in_quote {
                    if b == q {
                        in_quote = None;
                    }
                } else if b == b'"' || b == b'\'' {
                    in_quote = Some(b);
                } else if b == b'>' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            let tag = content[start..i].trim();
            if tag.starts_with("</") {
                indent = indent.saturating_sub(1);
                // Inline short text + closing tag onto the same line
                if let Some(last) = out.last_mut() {
                    if !last.trim_start().starts_with('<') && last.len() < 120 {
                        let text = out.pop().unwrap_or_default();
                        if let Some(open_line) = out.last_mut() {
                            if !open_line.contains("</")
                                && open_line.len() + text.trim().len() + tag.len() < 140
                            {
                                open_line.push_str(text.trim());
                                open_line.push_str(tag);
                                continue;
                            }
                        }
                        out.push(text);
                    }
                }
                out.push(format!("{}{}", "  ".repeat(indent), tag));
            } else if tag.starts_with("<?") || tag.starts_with("<!") || tag.ends_with("/>") {
                out.push(format!("{}{}", "  ".repeat(indent), tag));
            } else {
                let tag_name = tag
                    .trim_start_matches('<')
                    .split(|c: char| c.is_whitespace() || c == '>' || c == '/')
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                out.push(format!("{}{}", "  ".repeat(indent), tag));
                if label != "builtin-html" || !void_html.contains(&tag_name.as_str()) {
                    indent += 1;
                }
            }
        } else {
            let start = i;
            while i < len && bytes[i] != b'<' {
                i += 1;
            }
            let text = content[start..i].trim();
            if !text.is_empty() {
                out.push(format!("{}{}", "  ".repeat(indent), text));
            }
        }
    }

    let sep = if use_crlf { "\r\n" } else { "\n" };
    let mut formatted = out.join(sep);
    if !formatted.is_empty() && content.ends_with('\n') {
        formatted.push_str(sep);
    }
    FormatResult {
        changed: formatted != content,
        formatted,
        formatter: label.to_string(),
    }
}

// ---------------------------------------------------------------------------
// Built-in CSS / SCSS / LESS Formatter
// ---------------------------------------------------------------------------

fn format_css_builtin(content: &str) -> FormatResult {
    let use_crlf = content.contains("\r\n");
    let chars: Vec<char> = content.chars().collect();
    let len = chars.len();
    let mut out = String::with_capacity(content.len() + 64);
    let mut indent: usize = 0;
    let mut i = 0;

    let trim_trailing_spaces = |s: &mut String| {
        while s.ends_with(' ') || s.ends_with('\t') {
            s.pop();
        }
    };
    let push_nl = |s: &mut String, ind: usize| {
        trim_trailing_spaces(s);
        if !s.is_empty() && !s.ends_with('\n') {
            s.push('\n');
        }
        for _ in 0..ind {
            s.push_str("  ");
        }
    };

    while i < len {
        let ch = chars[i];
        // Comment `/* ... */`
        if ch == '/' && i + 1 < len && chars[i + 1] == '*' {
            let start = i;
            i += 2;
            while i + 1 < len && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = if i + 1 < len { i + 2 } else { len };
            let comment: String = chars[start..i].iter().collect();
            out.push_str(&comment);
            push_nl(&mut out, indent);
            continue;
        }
        // Quoted strings
        if ch == '"' || ch == '\'' {
            let quote = ch;
            out.push(ch);
            i += 1;
            while i < len {
                out.push(chars[i]);
                if chars[i] == '\\' && i + 1 < len {
                    i += 1;
                    out.push(chars[i]);
                } else if chars[i] == quote {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        match ch {
            '{' => {
                trim_trailing_spaces(&mut out);
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push(' ');
                }
                out.push('{');
                indent += 1;
                push_nl(&mut out, indent);
            }
            '}' => {
                indent = indent.saturating_sub(1);
                push_nl(&mut out, indent);
                out.push('}');
                push_nl(&mut out, indent);
            }
            ';' => {
                trim_trailing_spaces(&mut out);
                out.push(';');
                push_nl(&mut out, indent);
            }
            '\r' | '\n' | '\t' | ' ' => {
                if !out.ends_with('\n') && !out.ends_with(' ') && !out.is_empty() {
                    out.push(' ');
                }
            }
            _ => out.push(ch),
        }
        i += 1;
    }

    let cleaned: Vec<&str> = out.lines().map(|l| l.trim_end()).collect();
    let mut joined = cleaned.join(if use_crlf { "\r\n" } else { "\n" });
    joined = joined.trim_end().to_string();
    if !joined.is_empty() && content.ends_with('\n') {
        joined.push_str(if use_crlf { "\r\n" } else { "\n" });
    }
    FormatResult {
        changed: joined != content,
        formatted: joined,
        formatter: "builtin-css".to_string(),
    }
}

// ---------------------------------------------------------------------------
// Built-in C-like / Java / Kotlin / C# / JS / TS Indent & Hygiene Formatter
// ---------------------------------------------------------------------------

fn format_clike_builtin(
    content: &str,
    tab_size: usize,
    insert_spaces: bool,
    formatter_label: &str,
) -> FormatResult {
    let use_crlf = content.contains("\r\n");
    let eol = if use_crlf { "\r\n" } else { "\n" };
    let unit = if insert_spaces {
        " ".repeat(tab_size.clamp(1, 8))
    } else {
        "\t".to_string()
    };

    let mut brace_depth: usize = 0;
    let mut paren_depth: usize = 0;
    let mut bracket_depth: usize = 0;
    let mut in_block_comment = false;
    let mut in_text_block = false;
    let mut switch_depths: Vec<usize> = Vec::new();
    let mut pending_switch = false;
    let mut prev_blank = false;
    let mut out_lines: Vec<String> = Vec::new();

    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            if !in_text_block && !out_lines.is_empty() && !prev_blank {
                out_lines.push(String::new());
                prev_blank = true;
            } else if in_text_block {
                out_lines.push(String::new());
                prev_blank = false;
            }
            continue;
        }
        prev_blank = false;

        // Inside Java """ text block: keep inner indentation untouched until closing """
        if in_text_block {
            out_lines.push(raw_line.trim_end().to_string());
            if trimmed.contains("\"\"\"") {
                let count = trimmed.matches("\"\"\"").count();
                if count % 2 == 1 {
                    in_text_block = false;
                }
            }
            continue;
        }

        // Inside block / Javadoc comment
        if in_block_comment {
            let level = brace_depth + paren_depth.min(2) + bracket_depth.min(2);
            let indent = unit.repeat(level);
            if trimmed.starts_with('*') {
                out_lines.push(format!("{indent} {trimmed}"));
            } else {
                out_lines.push(format!("{indent}{trimmed}"));
            }
            if trimmed.contains("*/") {
                in_block_comment = false;
            }
            continue;
        }

        // Leading closing delimiters dedent the current line immediately
        let mut leading_close_braces = 0usize;
        let mut leading_close_parens = 0usize;
        let mut leading_close_brackets = 0usize;
        for ch in trimmed.chars() {
            match ch {
                '}' => leading_close_braces += 1,
                ')' => leading_close_parens += 1,
                ']' => leading_close_brackets += 1,
                ' ' | '\t' => {}
                _ => break,
            }
        }

        let effective_brace = brace_depth.saturating_sub(leading_close_braces);
        let effective_paren = paren_depth.saturating_sub(leading_close_parens);
        let effective_bracket = bracket_depth.saturating_sub(leading_close_brackets);

        let is_case_label = switch_depths
            .last()
            .is_some_and(|&sd| effective_brace == sd)
            && (trimmed.starts_with("case ")
                || trimmed.starts_with("case\t")
                || trimmed == "default:"
                || trimmed.starts_with("default :"));

        let mut level = effective_brace + effective_paren.min(2) + effective_bracket.min(2);
        if is_case_label {
            level = level.saturating_sub(1);
        }

        out_lines.push(format!("{}{}", unit.repeat(level), trimmed));

        // Lexical scan of the line to update brace/paren/bracket/comment/string state
        let chars: Vec<char> = trimmed.chars().collect();
        let len = chars.len();
        let mut i = 0usize;
        let mut code_tokens = String::new();
        while i < len {
            let ch = chars[i];
            if ch == '/' && i + 1 < len && chars[i + 1] == '/' {
                break; // rest of line is comment
            }
            if ch == '/' && i + 1 < len && chars[i + 1] == '*' {
                i += 2;
                let mut closed = false;
                while i + 1 < len {
                    if chars[i] == '*' && chars[i + 1] == '/' {
                        i += 2;
                        closed = true;
                        break;
                    }
                    i += 1;
                }
                if !closed {
                    in_block_comment = true;
                    break;
                }
                continue;
            }
            if ch == '"' && i + 2 < len && chars[i + 1] == '"' && chars[i + 2] == '"' {
                in_text_block = !in_text_block;
                i += 3;
                continue;
            }
            if ch == '"' || ch == '\'' || ch == '`' {
                let q = ch;
                i += 1;
                while i < len {
                    if chars[i] == '\\' && i + 1 < len {
                        i += 2;
                        continue;
                    }
                    if chars[i] == q {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            match ch {
                '{' => {
                    brace_depth += 1;
                    if pending_switch {
                        switch_depths.push(brace_depth);
                        pending_switch = false;
                    }
                }
                '}' => {
                    if switch_depths.last().is_some_and(|&sd| sd == brace_depth) {
                        switch_depths.pop();
                    }
                    brace_depth = brace_depth.saturating_sub(1);
                }
                '(' => paren_depth += 1,
                ')' => paren_depth = paren_depth.saturating_sub(1),
                '[' => bracket_depth += 1,
                ']' => bracket_depth = bracket_depth.saturating_sub(1),
                _ => code_tokens.push(ch),
            }
            i += 1;
        }

        if code_tokens.contains("switch") {
            let trimmed_code = code_tokens.trim();
            if trimmed_code.starts_with("switch") && !trimmed_code.contains('{') {
                pending_switch = true;
            }
        }
        if trimmed.ends_with(';') {
            pending_switch = false;
        }
    }

    while out_lines.last().is_some_and(|l| l.is_empty()) {
        out_lines.pop();
    }

    let mut formatted = out_lines.join(eol);
    if !formatted.is_empty() && content.ends_with('\n') {
        formatted.push_str(eol);
    }

    FormatResult {
        changed: formatted != content,
        formatted,
        formatter: formatter_label.to_string(),
    }
}

// ---------------------------------------------------------------------------
// Built-in Vue / Svelte / Astro SFC Formatter (formats <script> & <style>)
// ---------------------------------------------------------------------------

fn format_sfc_builtin(
    content: &str,
    tab_size: usize,
    insert_spaces: bool,
    formatter_label: &str,
) -> FormatResult {
    let use_crlf = content.contains("\r\n");
    let eol = if use_crlf { "\r\n" } else { "\n" };
    let mut lines: Vec<&str> = content.lines().collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut i = 0;

    while i < lines.len() {
        let trimmed = lines[i].trim_start();
        let lower = trimmed.to_ascii_lowercase();
        let block_kind = if lower.starts_with("<script") && !lower.contains("</script>") {
            Some(("script", "</script>"))
        } else if lower.starts_with("<style") && !lower.contains("</style>") {
            Some(("style", "</style>"))
        } else {
            None
        };

        if let Some((kind, close_tag)) = block_kind {
            out.push(lines[i].trim_end().to_string());
            i += 1;
            let start = i;
            while i < lines.len() && !lines[i].trim_start().to_ascii_lowercase().starts_with(close_tag) {
                i += 1;
            }
            let body = lines[start..i].join("\n");
            let formatted_body = if kind == "script" {
                format_clike_builtin(&body, tab_size, insert_spaces, "builtin-js").formatted
            } else {
                format_css_builtin(&body).formatted
            };
            if !formatted_body.trim().is_empty() {
                for l in formatted_body.lines() {
                    out.push(l.to_string());
                }
            }
            if i < lines.len() {
                out.push(lines[i].trim_end().to_string());
                i += 1;
            }
            continue;
        }

        // Preserve <template> directives safely while trimming trailing whitespace
        out.push(lines[i].trim_end().to_string());
        i += 1;
    }

    lines.clear();
    let mut formatted = out.join(eol);
    if !formatted.is_empty() && content.ends_with('\n') {
        formatted.push_str(eol);
    }

    FormatResult {
        changed: formatted != content,
        formatted,
        formatter: formatter_label.to_string(),
    }
}

fn default_stdin_filename(lang: &str) -> &'static str {
    match lang {
        "typescript" | "ts" => "file.ts",
        "tsx" => "file.tsx",
        "javascript" | "js" => "file.js",
        "jsx" => "file.jsx",
        "json" => "file.json",
        "css" => "file.css",
        "scss" => "file.scss",
        "less" => "file.less",
        "html" | "htm" => "file.html",
        "markdown" | "md" => "file.md",
        "yaml" | "yml" => "file.yml",
        "graphql" => "file.graphql",
        "vue" => "file.vue",
        "svelte" => "file.svelte",
        "astro" => "file.astro",
        "jsonc" => "file.jsonc",
        "c" => "file.c",
        "cpp" => "file.cpp",
        "java" => "file.java",
        "csharp" => "file.cs",
        "proto" => "file.proto",
        _ => "file.txt",
    }
}

fn detect_rust_edition(workspace_root: &Path, file_path: &Path) -> &'static str {
    let mut cursor = file_path.parent();
    while let Some(dir) = cursor {
        let cargo_toml = dir.join("Cargo.toml");
        if cargo_toml.is_file() {
            if let Ok(text) = std::fs::read_to_string(&cargo_toml) {
                for line in text.lines() {
                    let trimmed = line.trim();
                    if trimmed.starts_with("edition") && trimmed.contains("2024") {
                        return "2024";
                    }
                    if trimmed.starts_with("edition") && trimmed.contains("2021") {
                        return "2021";
                    }
                    if trimmed.starts_with("edition") && trimmed.contains("2018") {
                        return "2018";
                    }
                    if trimmed.starts_with("edition") && trimmed.contains("2015") {
                        return "2015";
                    }
                }
            }
        }
        if dir == workspace_root {
            break;
        }
        cursor = dir.parent();
    }
    "2021"
}

fn find_executable(workspace_root: &Path, name: &str) -> Option<PathBuf> {
    let candidates: &[&str] = if cfg!(windows) {
        &[".cmd", ".exe", ".bat", ""]
    } else {
        &[""]
    };

    let local_bin = workspace_root.join("node_modules").join(".bin");
    if local_bin.is_dir() {
        for ext in candidates {
            let candidate = local_bin.join(format!("{name}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    if name == "ruff" || name == "black" {
        let venv_dirs = if cfg!(windows) {
            [
                workspace_root.join(".venv").join("Scripts"),
                workspace_root.join("venv").join("Scripts"),
            ]
        } else {
            [
                workspace_root.join(".venv").join("bin"),
                workspace_root.join("venv").join("bin"),
            ]
        };
        for dir in venv_dirs {
            if dir.is_dir() {
                for ext in candidates {
                    let candidate = dir.join(format!("{name}{ext}"));
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
    }

    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        for ext in candidates {
            let candidate = dir.join(format!("{name}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

fn run_formatter_stdin(
    executable: &Path,
    args: &[&str],
    cwd: &Path,
    input: &str,
    formatter_label: &str,
    timeout: Duration,
) -> Result<String> {
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|err| CodeError::FormatterFailed {
        formatter: formatter_label.to_string(),
        message: format!("failed to launch '{}': {err}", executable.display()),
    })?;

    let stdin_data = input.as_bytes().to_vec();
    let stdin_handle = child.stdin.take().map(|mut stdin| {
        thread::spawn(move || {
            let _ = stdin.write_all(&stdin_data);
            let _ = stdin.flush();
        })
    });

    let stdout_handle = child.stdout.take().map(|mut stdout| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stdout.read_to_end(&mut buf);
            buf
        })
    });

    let stderr_handle = child.stderr.take().map(|mut stderr| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stderr.read_to_end(&mut buf);
            buf
        })
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(CodeError::FormatterTimeout {
                        formatter: formatter_label.to_string(),
                        timeout_secs: timeout.as_secs(),
                    });
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CodeError::FormatterFailed {
                    formatter: formatter_label.to_string(),
                    message: format!("process wait failed: {err}"),
                });
            }
        }
    };

    if let Some(h) = stdin_handle {
        let _ = h.join();
    }
    let stdout_bytes = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr_bytes = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    if !status.success() {
        let stderr_msg = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
        let detail = if stderr_msg.is_empty() {
            format!("exited with status {status}")
        } else {
            stderr_msg
        };
        return Err(CodeError::FormatterFailed {
            formatter: formatter_label.to_string(),
            message: detail,
        });
    }

    String::from_utf8(stdout_bytes).map_err(|_| CodeError::FormatterFailed {
        formatter: formatter_label.to_string(),
        message: "formatter produced invalid UTF-8 output".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_java_with_javadoc_strings_and_switch() {
        let raw = "package demo;\npublic class Foo {\n/**\n* doc\n*/\n@Override\npublic String run(int x) {\nString s = \"}\\\"{{\";\nswitch (x) {\ncase 1:\nreturn s;\ndefault:\nreturn \"\";\n}\n}\n}\n";
        let res = format_clike_builtin(raw, 4, true, "builtin-java");
        assert_eq!(res.formatter, "builtin-java");
        assert!(res.changed);
        assert!(res.formatted.contains("    /**\n     * doc\n     */"));
        assert!(res.formatted.contains("        String s = \"}\\\"{{\";"));
        assert!(res.formatted.contains("        case 1:\n            return s;"));
        assert!(res.formatted.contains("        default:\n            return \"\";"));
        assert!(res.formatted.ends_with("}\n"));
    }

    #[test]
    fn split_command_line_handles_quotes() {
        let parts = split_command_line(r#"java -jar "C:\Program Files\gjf.jar" --aosp -"#);
        assert_eq!(
            parts,
            vec!["java", "-jar", r#"C:\Program Files\gjf.jar"#, "--aosp", "-"]
        );
    }

    #[test]
    fn detect_formatters_returns_known_entries() {
        let list = detect_formatters(Path::new("."));
        assert!(list.iter().any(|e| e.id == "google-java-format" && e.has_builtin_fallback));
        assert!(list.iter().any(|e| e.id == "clang-format" && e.has_builtin_fallback));
        assert!(list.iter().any(|e| e.id == "prettier" && e.has_builtin_fallback));
    }
}
