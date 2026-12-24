//! 从工作区中的框架声明提取接口、注释和源码位置。
mod adapters;
mod gin;
mod mounts;
mod semantic;
pub use semantic::{Contract, Field};
use std::collections::{hash_map::DefaultHasher, HashMap};
use std::hash::{Hash, Hasher};
use std::time::Instant;
mod spring;
#[cfg(test)]
mod tests;

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::str::FromStr;
use std::sync::OnceLock;

use ignore::WalkBuilder;
use regex::Regex;

use crate::error::HttpError;
use crate::models::{DiscoveredRoute, HttpMethod, RouteFramework};

const MAX_SCAN_FILE_BYTES: u64 = 1024 * 1024; // 1 MiB safety cap per source file

const SKIP_DIR_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "vendor",
    "obj",
    ".gradle",
    ".idea",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".astro",
    ".nuxt",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".ruff_cache",
];

// 只取说明首行，避免把参数、作者、日期等信息当作接口名称。
fn comment_info<'a>(parts: impl Iterator<Item = &'a str>) -> (Option<String>, Option<String>) {
    let mut summary = None;
    let mut group = None;
    for line in parts.flat_map(str::lines) {
        let line = line
            .trim()
            .trim_end_matches("*/")
            .trim_start_matches(['/', '*', '#'])
            .trim();
        if line.is_empty() {
            continue;
        }
        if let Some(category) = [
            "@group ",
            "@category ",
            "@tag ",
            "@Tags ",
            "分组：",
            "分组:",
            "分类：",
            "分类:",
        ]
        .iter()
        .find_map(|key| line.strip_prefix(key))
        {
            let value = category.trim();
            if !value.is_empty() {
                group = Some(value.chars().take(80).collect());
            }
            continue;
        }
        let label = line
            .strip_prefix("@Summary ")
            .or_else(|| line.strip_prefix("@summary "))
            .unwrap_or(line);
        let label = label
            .trim_start_matches("<summary>")
            .trim_end_matches("</summary>")
            .trim();
        let label = label.trim_matches(['-', '=', ' ']);
        if !label.is_empty()
            && summary.is_none()
            && !label.starts_with('@')
            && !label.starts_with("TODO")
        {
            summary = Some(label.trim().chars().take(160).collect());
        }
    }
    (summary, group)
}

fn normalize_rel_path(root: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(path);
    rel.components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn safe_prefix_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn line_number_at_offset(source: &str, byte_offset: usize) -> usize {
    safe_prefix_bytes(source, byte_offset)
        .bytes()
        .filter(|&b| b == b'\n')
        .count()
        + 1
}

fn clean_route_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "/".to_string()
    } else if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    }
}

fn should_skip_dir(name: &str) -> bool {
    SKIP_DIR_NAMES
        .iter()
        .any(|skip| skip.eq_ignore_ascii_case(name))
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanStats {
    pub files: usize,
    pub reused: usize,
    pub parsed: usize,
    pub skipped: usize,
    pub warnings: usize,
    pub issues: Vec<String>,
    pub elapsed_ms: u128,
}
impl ScanStats {
    fn warn(&mut self, msg: String) {
        self.warnings += 1;
        if self.issues.len() < 60 {
            self.issues.push(msg);
        }
    }
}
#[derive(Default)]
pub struct RouteIndex {
    root: std::path::PathBuf,
    files: HashMap<String, FileIndex>,
}
struct FileIndex {
    fingerprint: u64,
    routes: Vec<DiscoveredRoute>,
    mounts: mounts::Mounts,
    facts: semantic::Facts,
}
pub struct ScanReport {
    pub routes: Vec<(DiscoveredRoute, Contract)>,
    pub stats: ScanStats,
}

/// 遍历工作区，尊重忽略规则并按文件和行号稳定排序，跳过无法读取的文件。
pub fn discover_workspace_routes(workspace_root: &Path) -> Result<Vec<DiscoveredRoute>, HttpError> {
    Ok(RouteIndex::default()
        .scan(workspace_root)?
        .routes
        .into_iter()
        .map(|(r, _)| r)
        .collect())
}

impl RouteIndex {
    pub fn scan(&mut self, workspace_root: &Path) -> Result<ScanReport, HttpError> {
        let started = Instant::now();
        let mut stats = ScanStats::default();
        if !workspace_root.is_dir() {
            return Err(HttpError::NotFound(format!(
                "workspace path does not exist: {}",
                workspace_root.display()
            )));
        }

        if self.root != workspace_root {
            self.files.clear();
            self.root = workspace_root.into();
        }
        let mut next = HashMap::new();
        let mut routes: Vec<DiscoveredRoute> = Vec::new();
        let mut mounts = mounts::Mounts::default();
        let mut seen: BTreeSet<(String, usize, HttpMethod, String)> = BTreeSet::new();

        let walker = WalkBuilder::new(workspace_root)
            .standard_filters(true)
            .parents(false)
            .require_git(false)
            .filter_entry(|entry| {
                if entry.depth() == 0 {
                    return true;
                }
                if entry.file_type().is_some_and(|ft| ft.is_dir()) {
                    if let Some(name) = entry.file_name().to_str() {
                        return !should_skip_dir(name);
                    }
                }
                true
            })
            .build();

        for entry_result in walker {
            let Ok(entry) = entry_result else {
                stats.skipped += 1;
                stats.warn("部分目录无法读取".into());
                continue;
            };
            if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                continue;
            }
            let path = entry.path();
            let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            let ext_lower = ext.to_ascii_lowercase();
            if !matches!(
                ext_lower.as_str(),
                "rs" | "ts"
                    | "tsx"
                    | "js"
                    | "jsx"
                    | "mjs"
                    | "cjs"
                    | "py"
                    | "java"
                    | "kt"
                    | "go"
                    | "php"
                    | "cs"
                    | "json"
                    | "mts"
                    | "cts"
            ) {
                continue;
            }

            let rel_path = normalize_rel_path(workspace_root, path);
            let Ok(meta) = fs::metadata(path) else {
                stats.skipped += 1;
                stats.warn(format!("{rel_path} · 无法读取文件信息"));
                continue;
            };
            if meta.len() > MAX_SCAN_FILE_BYTES {
                stats.skipped += 1;
                stats.warn(format!("{rel_path} · 超过 1 MiB"));
                continue;
            }
            let Ok(content) = fs::read_to_string(path) else {
                stats.skipped += 1;
                stats.warn(format!("{rel_path} · 无法读取 UTF-8 文本"));
                continue;
            };
            stats.files += 1;
            // 按内容校验，能识别保留时间戳的文件替换。每次重新合并挂载关系，自动剔除已删除的文件。
            let mut hash = DefaultHasher::new();
            content.hash(&mut hash);
            let fingerprint = hash.finish();
            let index = if let Some(prev) = self
                .files
                .remove(&rel_path)
                .filter(|p| p.fingerprint == fingerprint)
            {
                stats.reused += 1;
                prev
            } else {
                scan_file(&rel_path, &ext_lower, &content, fingerprint)
            };
            if index.facts.parsed {
                stats.parsed += 1;
            }
            if index.facts.incomplete {
                stats.warn(format!("{rel_path} · 语法树不完整，结果可能有遗漏"));
            }
            mounts.merge(&index.mounts);
            for route in &index.routes {
                let key = (
                    route.source_file.clone(),
                    route.line_number,
                    route.method,
                    route.path.clone(),
                );
                if seen.insert(key) {
                    routes.push(route.clone());
                }
            }
            next.insert(rel_path, index);
        }
        self.files = next;

        let mut routes = mounts.apply(routes);
        routes.sort_by(|a, b| {
            a.source_file
                .cmp(&b.source_file)
                .then_with(|| a.line_number.cmp(&b.line_number))
                .then_with(|| a.path.cmp(&b.path))
                .then_with(|| a.method.cmp(&b.method))
        });

        let mut models = HashMap::new();
        for (path, file) in &self.files {
            for (name, fields) in &file.facts.models {
                models
                    .entry((semantic::language(path), name.as_str()))
                    .and_modify(|v| *v = None)
                    .or_insert(Some(fields));
            }
        }
        let routes = routes
            .into_iter()
            .map(|mut route| {
                let contract =
                    semantic::resolve(&route, &self.files[&route.source_file].facts, &models);
                for arg in &contract.params {
                    if arg.location == "query" && !route.query_params.contains(&arg.name) {
                        route.query_params.push(arg.name.clone());
                    }
                }
                if !contract.request_type.is_empty() && route.body_kind.is_none() {
                    route.body_kind = Some("json".into());
                }
                (route, contract)
            })
            .collect();
        stats.elapsed_ms = started.elapsed().as_millis();
        Ok(ScanReport { routes, stats })
    }
}

fn scan_file(rel_path: &str, ext_lower: &str, original: &str, fingerprint: u64) -> FileIndex {
    let mut mounts = mounts::Mounts::default();
    let mut routes = Vec::new();
    let candidate = [
        "Mapping",
        ".get",
        ".post",
        ".put",
        ".patch",
        ".delete",
        ".route",
        ".api_route",
        "@Controller",
        ".GET",
        ".POST",
        "Router",
        ".head",
        ".options",
    ]
    .iter()
    .any(|marker| original.contains(marker));
    let (facts, adapted) = semantic::parse(ext_lower, original, candidate);
    let content = adapted.as_deref().unwrap_or(original);
    let found = match ext_lower {
        "java" | "kt" => spring::scan(rel_path, content),
        "go" => gin::scan(rel_path, content),
        "json" => adapters::openapi(rel_path, content),
        "rs" if content.contains("route") || content.contains("#[") => {
            scan_rust_file(rel_path, &adapters::mask_comments(content, false))
        }
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "cts" | "mts" => {
            if !rel_path.contains("/api/")
                && !rel_path.starts_with("api/")
                && !rel_path
                    .rsplit('/')
                    .next()
                    .unwrap_or("")
                    .starts_with("route.")
                && ![
                    ".use",
                    ".get",
                    ".post",
                    ".put",
                    ".patch",
                    ".delete",
                    ".head",
                    ".options",
                    ".route",
                    "Router",
                    "express",
                    "fastify",
                    "@Controller",
                ]
                .iter()
                .any(|token| content.contains(token))
            {
                return FileIndex {
                    fingerprint,
                    routes: vec![],
                    mounts,
                    facts,
                };
            }
            let source = adapters::mask_comments(content, false);
            mounts.js(rel_path, &source);
            adapters::javascript(rel_path, &source)
        }
        "py" => {
            let source = adapters::mask_comments(content, true);
            mounts.python(rel_path, &source);
            adapters::python(rel_path, &source)
        }
        "cs" if content.contains("[Http") || content.contains(".Map") => {
            adapters::dotnet(rel_path, &adapters::mask_comments(content, false))
        }
        "php" if content.contains("Route::") => {
            adapters::laravel(rel_path, &adapters::mask_comments(content, false))
        }
        _ => Vec::new(),
    };

    if found.is_empty() {
        return FileIndex {
            fingerprint,
            routes: vec![],
            mounts,
            facts,
        };
    }
    let lines: Vec<_> = original.lines().collect();
    let handlers = adapters::handler_docs(&lines, ext_lower);
    for mut route in found {
        if !matches!(
            route.framework,
            RouteFramework::SpringMvc | RouteFramework::OpenApi
        ) {
            adapters::enrich(&mut route, &lines, &handlers);
        }

        routes.push(route);
    }
    FileIndex {
        routes,
        mounts,
        facts,
        fingerprint,
    }
}

// ---------- Rust (Axum & Actix-web) ----------

fn rust_axum_route_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"\.route\s*\(\s*"([^"]+)"\s*,"#).expect("axum route regex is valid")
    })
}

fn rust_axum_verb_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?:axum::routing::|routing::|\b)(get|post|put|patch|delete|head|options)\s*\(\s*([A-Za-z0-9_:]+)"#,
        )
        .expect("axum verb regex is valid")
    })
}

fn rust_actix_attr_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"#\[(?:actix_web::)?(get|post|put|patch|delete|head|options)\s*\(\s*"([^"]+)"[^\)]*\)\]"#,
        )
        .expect("actix attr regex is valid")
    })
}

fn rust_actix_route_attr_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"#\[(?:actix_web::)?route\s*\(\s*"([^"]+)"[^\]]*method\s*=\s*"([A-Za-z]+)"[^\]]*\)\]"#,
        )
        .expect("actix route attr regex is valid")
    })
}

fn rust_actix_web_route_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"\.(?:route|resource)\s*\(\s*"([^"]+)"[^;]{0,160}?web::(get|post|put|patch|delete|head|options)\s*\(\s*\)\s*\.to\s*\(\s*([A-Za-z0-9_:]+)"#,
        )
        .expect("actix web::route regex is valid")
    })
}

fn rust_fn_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)"#)
            .expect("rust fn regex is valid")
    })
}

fn find_next_rust_fn(after_slice: &str) -> Option<String> {
    let window = safe_prefix_bytes(after_slice, 300);
    rust_fn_name_re()
        .captures(window)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

fn scan_rust_file(rel_path: &str, content: &str) -> Vec<DiscoveredRoute> {
    let mut out = Vec::new();

    // Actix attribute macros: #[get("/users")]
    for caps in rust_actix_attr_re().captures_iter(content) {
        let Some(whole) = caps.get(0) else { continue };
        let Ok(method) = HttpMethod::from_str(&caps[1]) else {
            continue;
        };
        let path = clean_route_path(&caps[2]);
        let handler_name = find_next_rust_fn(&content[whole.end()..]);
        out.push(DiscoveredRoute {
            method,
            path,
            framework: RouteFramework::Actix,
            source_file: rel_path.to_string(),
            line_number: line_number_at_offset(content, whole.start()),
            handler_name,
            summary: None,
            group: None,
            query_params: Vec::new(),
            body_kind: None,
        });
    }

    // Actix #[route("/path", method = "POST")]
    for caps in rust_actix_route_attr_re().captures_iter(content) {
        let Some(whole) = caps.get(0) else { continue };
        let Ok(method) = HttpMethod::from_str(&caps[2]) else {
            continue;
        };
        let path = clean_route_path(&caps[1]);
        let handler_name = find_next_rust_fn(&content[whole.end()..]);
        out.push(DiscoveredRoute {
            method,
            path,
            framework: RouteFramework::Actix,
            source_file: rel_path.to_string(),
            line_number: line_number_at_offset(content, whole.start()),
            handler_name,
            summary: None,
            group: None,
            query_params: Vec::new(),
            body_kind: None,
        });
    }

    // Actix imperative web::get().to(handler)
    for caps in rust_actix_web_route_re().captures_iter(content) {
        let Some(whole) = caps.get(0) else { continue };
        let Ok(method) = HttpMethod::from_str(&caps[2]) else {
            continue;
        };
        let path = clean_route_path(&caps[1]);
        let handler = caps[3].rsplit("::").next().map(str::to_string);
        out.push(DiscoveredRoute {
            method,
            path,
            framework: RouteFramework::Actix,
            source_file: rel_path.to_string(),
            line_number: line_number_at_offset(content, whole.start()),
            handler_name: handler,
            summary: None,
            group: None,
            query_params: Vec::new(),
            body_kind: None,
        });
    }

    // Axum .route("/path", get(a).post(b))
    // Scan from each `.route(` up to matching parenthesis so chained methods are all captured.
    for caps in rust_axum_route_re().captures_iter(content) {
        let Some(whole) = caps.get(0) else { continue };
        let path = clean_route_path(&caps[1]);
        let route_start = whole.start();
        let line_number = line_number_at_offset(content, route_start);

        // Extract balanced call body after `.route(` so nested parentheses like `get(a).post(b)` stay intact.
        let Some(expr) = extract_balanced_paren_body(&content[route_start..]) else {
            continue;
        };

        // Skip Actix `web::get()` calls already handled above.
        if expr.contains("web::") {
            continue;
        }

        for verb_caps in rust_axum_verb_re().captures_iter(expr) {
            let Ok(method) = HttpMethod::from_str(&verb_caps[1]) else {
                continue;
            };
            let handler = verb_caps[2].rsplit("::").next().map(str::to_string);
            out.push(DiscoveredRoute {
                method,
                path: path.clone(),
                framework: RouteFramework::Axum,
                source_file: rel_path.to_string(),
                line_number,
                handler_name: handler,
                summary: None,
                group: None,
                query_params: Vec::new(),
                body_kind: None,
            });
        }
    }

    out
}

fn extract_balanced_paren_body(slice: &str) -> Option<&str> {
    let open_idx = slice.find('(')?;
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for (idx, ch) in slice[open_idx..].char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '(' => depth += 1,
            ')' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(&slice[open_idx + 1..open_idx + idx]);
                }
            }
            _ => {}
        }
    }
    None
}

// ---------- TypeScript / JavaScript (Express / Fastify / Next.js / Astro) ----------

fn js_imperative_route_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"\b([A-Za-z_$][A-Za-z0-9_$]*)\.(get|post|put|patch|delete|head|options)\s*\(\s*['"`]([^'"`]+)['"`]"#,
        )
        .expect("js imperative route regex is valid")
    })
}

fn js_fastify_route_obj_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"\.route\s*\(\s*\{[^\}]{0,400}?method\s*:\s*['"`]([A-Za-z]+)['"`][^\}]{0,400}?url\s*:\s*['"`]([^'"`]+)['"`]"#,
        )
        .expect("fastify route object regex is valid")
    })
}

fn js_export_verb_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"\bexport\s+(?:async\s+function|function|const|let)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b"#,
        )
        .expect("js exported verb regex is valid")
    })
}

fn js_req_method_check_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"req\.method\s*===?\s*['"`](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)['"`]"#)
            .expect("req.method check regex is valid")
    })
}

fn convert_file_segments_to_route(segments: &[&str]) -> String {
    let mut parts: Vec<String> = Vec::new();
    for &seg in segments {
        if seg.is_empty() || seg == "index" {
            continue;
        }
        // Strip Next.js route groups like `(marketing)`
        if seg.starts_with('(') && seg.ends_with(')') {
            continue;
        }
        if let Some(inner) = seg.strip_prefix("[...").and_then(|s| s.strip_suffix(']')) {
            parts.push(format!("*{inner}"));
        } else if let Some(inner) = seg.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            parts.push(format!(":{inner}"));
        } else {
            parts.push(seg.to_string());
        }
    }
    if parts.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", parts.join("/"))
    }
}

fn strip_js_extension(file_name: &str) -> &str {
    for ext in [".tsx", ".jsx", ".ts", ".js", ".mjs", ".cjs", ".mts", ".cts"] {
        if let Some(stripped) = file_name.strip_suffix(ext) {
            return stripped;
        }
    }
    file_name
}

fn scan_js_ts_file(rel_path: &str, content: &str, mounts: &mounts::Mounts) -> Vec<DiscoveredRoute> {
    let mut out = Vec::new();
    let segments: Vec<&str> = rel_path.split('/').collect();

    // 1. Next.js App Router: (src/)?app/.../route.{ts,tsx,js,jsx,mjs}
    if let Some(last) = segments.last() {
        let stem = strip_js_extension(last);
        if stem == "route" {
            if let Some(app_idx) = segments.iter().position(|&s| s == "app") {
                let route_segments = &segments[app_idx + 1..segments.len() - 1];
                let route_path = convert_file_segments_to_route(route_segments);
                for caps in js_export_verb_re().captures_iter(content) {
                    let Some(whole) = caps.get(0) else { continue };
                    let Ok(method) = HttpMethod::from_str(&caps[1]) else {
                        continue;
                    };
                    out.push(DiscoveredRoute {
                        method,
                        path: route_path.clone(),
                        framework: RouteFramework::NextJs,
                        source_file: rel_path.to_string(),
                        line_number: line_number_at_offset(content, whole.start()),
                        handler_name: Some(caps[1].to_string()),
                        summary: None,
                        group: None,
                        query_params: Vec::new(),
                        body_kind: None,
                    });
                }
                if !out.is_empty() {
                    return out;
                }
            }
        }
    }

    // 2. Next.js Pages API OR Astro API endpoints under `pages/` or `src/pages/`
    if let Some(pages_idx) = segments.iter().position(|&s| s == "pages") {
        let tail = &segments[pages_idx + 1..];
        if !tail.is_empty() {
            let mut route_segs: Vec<&str> = tail[..tail.len() - 1].to_vec();
            let file_stem = strip_js_extension(tail[tail.len() - 1]);
            route_segs.push(file_stem);
            let route_path = convert_file_segments_to_route(&route_segs);

            // Exported HTTP verb functions (Astro API routes e.g. `export const GET: APIRoute = ...`)
            let mut exported_verbs = Vec::new();
            for caps in js_export_verb_re().captures_iter(content) {
                let Some(whole) = caps.get(0) else { continue };
                if let Ok(method) = HttpMethod::from_str(&caps[1]) {
                    exported_verbs.push((
                        method,
                        line_number_at_offset(content, whole.start()),
                        caps[1].to_string(),
                    ));
                }
            }

            if !exported_verbs.is_empty() {
                let is_next_pages_api =
                    rel_path.starts_with("pages/api/") || rel_path.contains("/pages/api/");
                let is_astro =
                    content.contains("APIRoute") || content.contains("astro") || !is_next_pages_api;
                let fw = if is_astro {
                    RouteFramework::Astro
                } else {
                    RouteFramework::NextJs
                };
                for (method, line_number, handler) in exported_verbs {
                    out.push(DiscoveredRoute {
                        method,
                        path: route_path.clone(),
                        framework: fw,
                        source_file: rel_path.to_string(),
                        line_number,
                        handler_name: Some(handler),
                        summary: None,
                        group: None,
                        query_params: Vec::new(),
                        body_kind: None,
                    });
                }
                return out;
            }

            // Next.js Pages API default export under `pages/api/**`
            if tail.first().copied() == Some("api")
                && (content.contains("export default") || content.contains("module.exports"))
            {
                let mut detected_methods: Vec<(HttpMethod, usize)> = Vec::new();
                for caps in js_req_method_check_re().captures_iter(content) {
                    let Some(whole) = caps.get(0) else { continue };
                    if let Ok(method) = HttpMethod::from_str(&caps[1]) {
                        detected_methods
                            .push((method, line_number_at_offset(content, whole.start())));
                    }
                }
                if detected_methods.is_empty() {
                    detected_methods.push((HttpMethod::Get, 1));
                }
                for (method, line_number) in detected_methods {
                    out.push(DiscoveredRoute {
                        method,
                        path: route_path.clone(),
                        framework: RouteFramework::NextJs,
                        source_file: rel_path.to_string(),
                        line_number,
                        handler_name: Some("default".to_string()),
                        summary: None,
                        group: None,
                        query_params: Vec::new(),
                        body_kind: None,
                    });
                }
                return out;
            }
        }
    }

    // 3. Express / Fastify imperative registrations
    let file_mentions_fastify = content.contains("fastify") || content.contains("Fastify");

    for caps in js_fastify_route_obj_re().captures_iter(content) {
        let Some(whole) = caps.get(0) else { continue };
        let Ok(method) = HttpMethod::from_str(&caps[1]) else {
            continue;
        };
        out.push(DiscoveredRoute {
            method,
            path: clean_route_path(&caps[2]),
            framework: RouteFramework::Fastify,
            source_file: rel_path.to_string(),
            line_number: line_number_at_offset(content, whole.start()),
            handler_name: None,
            summary: None,
            group: None,
            query_params: Vec::new(),
            body_kind: None,
        });
    }

    static ROUTER: OnceLock<Regex> = OnceLock::new();
    let routers: BTreeSet<_> = ROUTER
        .get_or_init(|| Regex::new(r"(\w+)\s*=\s*(?:express\.)?Router\s*\(").unwrap())
        .captures_iter(content)
        .map(|c| c[1].to_string())
        .collect();
    static HANDLER: OnceLock<Regex> = OnceLock::new();
    let handler = HANDLER.get_or_init(|| Regex::new(r"^\s*,\s*([\w.]+)\s*\)").unwrap());
    for caps in js_imperative_route_re().captures_iter(content) {
        let Some(whole) = caps.get(0) else { continue };
        let receiver = &caps[1];
        let lower_recv = receiver.to_ascii_lowercase();
        let is_likely_router = matches!(
            lower_recv.as_str(),
            "app" | "router" | "fastify" | "server" | "api" | "v1" | "routes"
        ) || lower_recv.ends_with("router")
            || lower_recv.ends_with("app");
        if !is_likely_router && !routers.contains(receiver) && !mounts.contains(receiver) {
            continue;
        }
        let raw_path = &caps[3];
        if !raw_path.starts_with('/') {
            continue;
        }
        let Ok(method) = HttpMethod::from_str(&caps[2]) else {
            continue;
        };
        let framework = if lower_recv.contains("fastify") || file_mentions_fastify {
            RouteFramework::Fastify
        } else {
            RouteFramework::Express
        };
        for path in mounts.paths(receiver, raw_path) {
            out.push(DiscoveredRoute {
                method,
                path,
                framework,
                source_file: rel_path.to_string(),
                line_number: line_number_at_offset(content, whole.start()),
                handler_name: handler
                    .captures(&content[whole.end()..])
                    .map(|c| c[1].to_string()),
                summary: None,
                group: None,
                query_params: Vec::new(),
                body_kind: None,
            });
        }
    }

    out
}

// ---------- Python (FastAPI & Flask) ----------

fn py_decorator_verb_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"@([A-Za-z_][A-Za-z0-9_.]*)\.(get|post|put|patch|delete|head|options)\s*\(\s*['"]([^'"]+)['"]"#,
        )
        .expect("python verb decorator regex is valid")
    })
}

fn py_flask_route_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"@([A-Za-z_][A-Za-z0-9_.]*)\.route\s*\(\s*['"]([^'"]+)['"]([^\)]*)\)"#)
            .expect("flask route decorator regex is valid")
    })
}

fn py_methods_arg_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"methods\s*=\s*[\[\(]([^\]\)]+)[\]\)]"#).expect("flask methods regex is valid")
    })
}

fn py_quoted_word_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"['"]([A-Za-z]+)['"]"#).expect("quoted word regex is valid"))
}

fn py_def_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\("#)
            .expect("python def regex is valid")
    })
}

fn find_next_py_def(after_slice: &str) -> Option<String> {
    let window = safe_prefix_bytes(after_slice, 300);
    py_def_name_re()
        .captures(window)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

fn scan_python_file(rel_path: &str, content: &str) -> Vec<DiscoveredRoute> {
    let mut out = Vec::new();
    let mentions_flask = content.contains("flask") || content.contains("Flask");
    let mentions_fastapi =
        content.contains("fastapi") || content.contains("FastAPI") || content.contains("APIRouter");

    // @app.get("/items") / @router.post("/items") (FastAPI or Flask 2+)
    for caps in py_decorator_verb_re().captures_iter(content) {
        let Some(whole) = caps.get(0) else { continue };
        let Ok(method) = HttpMethod::from_str(&caps[2]) else {
            continue;
        };
        let path = clean_route_path(&caps[3]);
        let handler_name = find_next_py_def(&content[whole.end()..]);
        let framework = if mentions_flask && !mentions_fastapi {
            RouteFramework::Flask
        } else {
            RouteFramework::FastApi
        };
        out.push(DiscoveredRoute {
            method,
            path,
            framework,
            source_file: rel_path.to_string(),
            line_number: line_number_at_offset(content, whole.start()),
            handler_name,
            summary: None,
            group: None,
            query_params: Vec::new(),
            body_kind: None,
        });
    }

    // @app.route("/items", methods=["GET", "POST"])
    for caps in py_flask_route_re().captures_iter(content) {
        let Some(whole) = caps.get(0) else { continue };
        let path = clean_route_path(&caps[2]);
        let extra = &caps[3];
        let line_number = line_number_at_offset(content, whole.start());
        let handler_name = find_next_py_def(&content[whole.end()..]);

        let mut methods: Vec<HttpMethod> = Vec::new();
        if let Some(m_caps) = py_methods_arg_re().captures(extra) {
            for word in py_quoted_word_re().captures_iter(&m_caps[1]) {
                if let Ok(m) = HttpMethod::from_str(&word[1]) {
                    methods.push(m);
                }
            }
        }
        if methods.is_empty() {
            methods.push(HttpMethod::Get);
        }

        for method in methods {
            out.push(DiscoveredRoute {
                method,
                path: path.clone(),
                framework: RouteFramework::Flask,
                source_file: rel_path.to_string(),
                line_number,
                handler_name: handler_name.clone(),
                summary: None,
                group: None,
                query_params: Vec::new(),
                body_kind: None,
            });
        }
    }

    out
}
