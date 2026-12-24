//! 静态注册路由的公共处理和各语言适配器。只读取声明，不加载或执行项目代码。
use super::{
    clean_route_path, comment_info, line_number_at_offset, DiscoveredRoute, HttpMethod, OnceLock,
    Regex, RouteFramework as F,
};
use std::collections::HashMap;
use std::str::FromStr;

// 编译一次，避免每个源文件重复构造表达式。
macro_rules! re {
    ($s:literal) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($s).unwrap())
    }};
}

pub(super) fn join(base: &str, suffix: &str) -> String {
    if suffix.is_empty() {
        return clean_route_path(base);
    }
    clean_route_path(&format!(
        "{}/{}",
        base.trim_end_matches('/'),
        suffix.trim_start_matches('/')
    ))
}

fn quoted(text: &str, key: &str) -> Option<String> {
    re!(r#"(\w+)\s*[:=]\s*\[?\s*["']([^"']+)["']"#)
        .captures_iter(text)
        .find(|cap| &cap[1] == key)
        .map(|cap| cap[2].to_string())
}

pub(super) fn mask_comments(content: &str, python: bool) -> String {
    let regex = if python {
        re!(r#"(?s)(""".*?"""|'''.*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|#[^\n]*"#)
    } else {
        re!(r#"(?s)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|//[^\n]*|/\*.*?\*/"#)
    };
    let mut bytes = content.as_bytes().to_vec();
    for cap in regex.captures_iter(content) {
        if cap.get(1).is_none() {
            for b in &mut bytes[cap.get(0).unwrap().range()] {
                if *b != b'\n' {
                    *b = b' ';
                }
            }
        }
    }
    String::from_utf8(bytes).unwrap()
}

struct Source<'a> {
    file: &'a str,
    content: &'a str,
}

impl Source<'_> {
    fn route(
        &self,
        pos: usize,
        framework: F,
        verb: &str,
        path: String,
        handler: Option<String>,
    ) -> DiscoveredRoute {
        DiscoveredRoute {
            method: HttpMethod::from_str(verb).expect("静态规则只匹配受支持的方法"),
            path,
            framework,
            source_file: self.file.to_string(),
            line_number: line_number_at_offset(self.content, pos),
            handler_name: handler,
            summary: None,
            group: None,
            query_params: vec![],
            body_kind: None,
        }
    }
}

pub(super) fn javascript(file: &str, src: &str) -> Vec<DiscoveredRoute> {
    let source = Source { file, content: src };
    let mut mounts = super::mounts::Mounts::default();
    for m in re!(r#"\b(\w+)\.use\s*\(\s*['"]([^'"]+)['"]\s*,\s*(\w+)\s*\)"#).captures_iter(src) {
        mounts.link(&m[3], &m[1], &m[2]);
    }
    let mut out = super::scan_js_ts_file(file, src, &mounts);
    if src.contains("@Controller") {
        let controllers: Vec<_> = re!(r#"@Controller\s*\(\s*(?:\{\s*path\s*:\s*)?(?:['"`]([^'"`]*)['"`])?[^)]*\)\s*(?:@\w+\([^)]*\)\s*)*(?:export\s+)?class\s+(\w+)"#).captures_iter(src).collect();
        for (idx, c) in controllers.iter().enumerate() {
            let start = c.get(0).unwrap();
            let end = controllers
                .get(idx + 1)
                .map_or(src.len(), |c| c.get(0).unwrap().start());
            let prefix = c.get(1).map_or("", |m| m.as_str());
            let tags = re!(r#"@ApiTags\(\s*['"]([^'"]+)"#)
                .captures_iter(&src[..start.start()])
                .last()
                .filter(|m| !src[m.get(0).unwrap().end()..start.start()].contains("class "));
            for cap in re!(
                r#"@(Get|Put|Post|Delete|Patch|Head|Options)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)"#
            )
            .captures_iter(&src[start.end()..end])
            {
                let m = cap.get(0).unwrap();
                let pos = start.end() + m.start();
                let tail = &src[start.end() + m.end()..end];
                let handler = re!(r"^\s*(?:@[\w.]+\s*(?:\([^)]*\))?\s*)*(?:(?:public|private|protected|async|static)\s+)*(\w+)\s*\(")
                    .captures(tail).map(|h| h[1].to_string());
                let mut route = source.route(
                    pos,
                    F::NestJs,
                    &cap[1],
                    join(prefix, cap.get(2).map_or("", |s| s.as_str())),
                    handler,
                );
                route.group = Some(
                    tags.as_ref()
                        .map(|t| t[1].to_string())
                        .unwrap_or_else(|| c[2].trim_end_matches("Controller").to_string()),
                );
                let pre = src[start.end()..pos]
                    .rsplit('\n')
                    .take(6)
                    .take_while(|s| s.trim().is_empty() || s.trim().starts_with('@'))
                    .collect::<Vec<_>>()
                    .join("\n");
                let details = format!(
                    "{} {}",
                    pre,
                    super::safe_prefix_bytes(tail, 512)
                        .lines()
                        .take_while(|s| s.trim().is_empty() || s.trim().starts_with('@'))
                        .collect::<Vec<_>>()
                        .join("\n")
                );
                if details.contains("@ApiOperation") {
                    route.summary = quoted(&details, "summary");
                }
                out.push(route);
            }
        }
    }
    for cap in re!(r#"\b(\w+)\.route\s*\(\s*['"]([^'"]+)['"]\s*\)((?:\s*\.(?:get|post|put|patch|delete|head|options)\s*\([^)]*\))+)"#).captures_iter(src) {
        for method in re!(r"\.(get|post|put|patch|delete|head|options)\s*\(\s*([\w.]+)").captures_iter(&cap[3]) {
            for path in mounts.paths(&cap[1],&clean_route_path(&cap[2])) {
                out.push(source.route(cap.get(0).unwrap().start(), F::Express, &method[1],
                    path, Some(method[2].to_string())));
            }
        }
    }
    out
}

pub(super) fn python(file: &str, src: &str) -> Vec<DiscoveredRoute> {
    let source = Source { file, content: src };
    let mut out = super::scan_python_file(file, src);
    let mut groups = HashMap::new();
    for cap in re!(r"(?s)\b(\w+)\s*=\s*(?:[\w.]+\.)?(?:APIRouter|Blueprint)\s*\(([^)]*)\)")
        .captures_iter(src)
    {
        let prefix = quoted(&cap[2], "prefix")
            .or_else(|| quoted(&cap[2], "url_prefix"))
            .unwrap_or_default();
        groups.insert(cap[1].to_string(), (prefix, quoted(&cap[2], "tags")));
    }
    let mut mounts = super::mounts::Mounts::default();
    for cap in re!(r"\b(\w+)\.(include_router|register_blueprint)\s*\(\s*(\w+)\s*(,[^)]*)?\)")
        .captures_iter(src)
    {
        let parent = &cap[1];
        let child = &cap[3];
        let options = cap.get(4).map_or("", |m| m.as_str());
        let prefix = quoted(options, "prefix").or_else(|| quoted(options, "url_prefix"));
        if &cap[2] == "register_blueprint" && prefix.is_some() {
            if let Some((default, _)) = groups.get_mut(child) {
                default.clear();
            }
        }
        let parent_prefix = groups.get(parent).map_or("", |item| item.0.as_str());
        mounts.link(
            child,
            parent,
            &join(parent_prefix, prefix.as_deref().unwrap_or("")),
        );
    }
    for cap in re!(r#"@(\w+)\.api_route\(\s*['"]([^'"]+)['"]([^)]*)\)"#).captures_iter(src) {
        let m = cap.get(0).unwrap();
        let verbs = super::py_methods_arg_re()
            .captures(&cap[3])
            .map(|c| c[1].to_string())
            .unwrap_or_else(|| "'GET'".to_string());
        for word in super::py_quoted_word_re().captures_iter(&verbs) {
            if HttpMethod::from_str(&word[1]).is_ok() {
                out.push(source.route(
                    m.start(),
                    F::FastApi,
                    &word[1],
                    clean_route_path(&cap[2]),
                    super::find_next_py_def(&src[m.end()..]),
                ));
            }
        }
    }
    let lines: Vec<_> = src.lines().collect();
    let mut expanded = Vec::with_capacity(out.len());
    for mut route in out {
        let line = lines[route.line_number - 1].trim().trim_start_matches('@');
        let key = line.split('.').next().unwrap_or("");
        if let Some((prefix, group)) = groups.get(key) {
            route.path = join(prefix, &route.path);
            route.group = group.clone();
        }
        let attr = lines[route.line_number - 1..]
            .iter()
            .take(10)
            .copied()
            .collect::<Vec<_>>()
            .join("\n");
        let attr = attr.split(')').next().unwrap_or("");
        route.summary = quoted(attr, "summary");
        route.group = quoted(attr, "tags").or(route.group.take());
        if route.summary.is_none() {
            if let Some(doc) = lines[route.line_number..]
                .iter()
                .take(12)
                .skip_while(|s| !s.contains("def "))
                .nth(1)
            {
                let doc = doc.trim();
                if doc.starts_with("\"\"\"") || doc.starts_with("'''") {
                    let title = doc.trim_matches(['"', '\'']).trim();
                    if !title.is_empty() {
                        route.summary = Some(title.to_string());
                    }
                }
            }
        }
        for path in mounts.paths(key, &route.path) {
            expanded.push(DiscoveredRoute {
                path,
                ..route.clone()
            });
        }
    }
    let mut out = expanded;
    if src.contains("django.urls") {
        for cap in re!(r#"\bpath\(\s*['"]([^'"]*)['"]\s*,\s*([\w.]+)"#).captures_iter(src) {
            if &cap[2] == "include" {
                continue;
            }
            let path = re!(r"<(?:\w+:)?(\w+)>")
                .replace_all(&cap[1], "{$1}")
                .into_owned();
            out.push(source.route(
                cap.get(0).unwrap().start(),
                F::Django,
                "GET",
                clean_route_path(&path),
                Some(cap[2].to_string()),
            ));
        }
    }
    out
}

pub(super) fn dotnet(file: &str, src: &str) -> Vec<DiscoveredRoute> {
    let source = Source { file, content: src };
    let mut out = Vec::new();
    let groups: HashMap<_, _> = re!(r#"\b(\w+)\s*=\s*\w+\.MapGroup\(\s*"([^"]+)""#)
        .captures_iter(src)
        .map(|c| (c[1].to_string(), c[2].to_string()))
        .collect();
    for c in re!(r#"\b(\w+)\.Map(Get|Post|Put|Patch|Delete)\s*\(\s*"([^"]+)"\s*,\s*([\w.]+)?"#)
        .captures_iter(src)
    {
        out.push(source.route(
            c.get(0).unwrap().start(),
            F::AspNet,
            &c[2],
            join(groups.get(&c[1]).map_or("", String::as_str), &c[3]),
            c.get(4).map(|m| m.as_str().to_string()),
        ));
    }
    let classes: Vec<_> = re!(r"\bclass\s+(\w+)Controller\b")
        .captures_iter(src)
        .collect();
    let mut previous = 0;
    for (i, c) in classes.iter().enumerate() {
        let class = c.get(0).unwrap();
        let end = classes
            .get(i + 1)
            .map_or(src.len(), |c| c.get(0).unwrap().start());
        let prefix = re!(r#"\[Route\(\s*"([^"]*)"\s*\)\]"#)
            .captures_iter(&src[previous..class.start()])
            .last()
            .map(|r| r[1].replace("[controller]", &c[1]))
            .unwrap_or_default();
        previous = class.end();
        for cap in re!(
            r#"\[Http(Get|Post|Put|Patch|Delete|Head|Options)(?:\(\s*(?:"([^"]*)")?[^)]*\))?\]"#
        )
        .captures_iter(&src[class.end()..end])
        {
            let m = cap.get(0).unwrap();
            let tail = &src[class.end() + m.end()..end];
            let handler = re!(r"(?s)^\s*(?:\[[^\]]+\]\s*)*public\s+[\w<>,.?\[\]\s]+?\s+(\w+)\s*\(")
                .captures(tail)
                .map(|c| c[1].to_string());
            let suffix = cap.get(2).map_or("", |s| s.as_str());
            let path = if suffix.starts_with('/') || suffix.starts_with("~/") {
                suffix.trim_start_matches('~').to_string()
            } else {
                join(&prefix, suffix)
            };
            let path = path.replace("[action]", handler.as_deref().unwrap_or("[action]"));
            let mut route =
                source.route(class.end() + m.start(), F::AspNet, &cap[1], path, handler);
            route.group = Some(c[1].to_string());
            out.push(route);
        }
    }
    out
}

pub(super) fn laravel(file: &str, src: &str) -> Vec<DiscoveredRoute> {
    let source = Source { file, content: src };
    let mut out = Vec::new();
    let mut groups = Vec::new();
    let base = if file.ends_with("routes/api.php") {
        "/api"
    } else {
        ""
    };
    for cap in re!(r#"Route::prefix\(\s*['"]([^'"]+)['"]\s*\)[^;{]*->group\s*\([^;{]*\{|Route::(get|post|put|patch|delete|options)\s*\(\s*['"]([^'"]*)['"]|[{}]"#).captures_iter(src) {
        let m = cap.get(0).unwrap();
        if m.as_str() == "}" { groups.pop(); }
        else if m.as_str() == "{" { groups.push(String::new()); }
        else if let Some(prefix) = cap.get(1) { groups.push(prefix.as_str().to_string()); }
        else {
            let prefix = groups.iter().filter(|p| !p.is_empty()).fold(base.to_string(),|p,s|join(&p,s));
            let body = src[m.end()..].split(';').next().unwrap_or("");
            let handler = re!(r#"(\w+)::class,\s*['"](\w+)['"]"#).captures(body).map(|c|format!("{}@{}",&c[1],&c[2]));
            out.push(source.route(m.start(),F::Laravel,&cap[2],join(&prefix,&cap[3]),handler));
        }
    }
    out
}

pub(super) fn openapi(file: &str, src: &str) -> Vec<DiscoveredRoute> {
    if !src.contains("\"paths\"") || !(src.contains("\"openapi\"") || src.contains("\"swagger\"")) {
        return vec![];
    }
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(src) else {
        return vec![];
    };
    let Some(paths) = doc["paths"].as_object() else {
        return vec![];
    };
    let mut out = Vec::new();
    for (path, spec) in paths {
        let Some(entries) = spec.as_object() else {
            continue;
        };
        let line = line_number_at_offset(src, src.find(&format!("\"{path}\"")).unwrap_or(0));
        for (verb, op) in entries {
            let Ok(method) = HttpMethod::from_str(verb) else {
                continue;
            };
            out.push(DiscoveredRoute {
                method,
                path: path.clone(),
                framework: F::OpenApi,
                source_file: file.to_string(),
                line_number: line,
                handler_name: op["operationId"].as_str().map(String::from),
                summary: op["summary"].as_str().map(String::from),
                group: op["tags"][0].as_str().map(String::from),
                query_params: op["parameters"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|v| v["in"] == "query")
                    .filter_map(|v| v["name"].as_str().map(String::from))
                    .collect(),
                body_kind: op["requestBody"]["content"]
                    .get("application/json")
                    .map(|_| "json".to_string()),
            });
        }
    }
    out
}

type Documentation = (Option<String>, Option<String>);

pub(super) fn handler_docs(lines: &[&str], extension: &str) -> HashMap<String, Documentation> {
    let mut result = HashMap::new();
    if !matches!(
        extension,
        "ts" | "tsx" | "js" | "jsx" | "mts" | "cts" | "cjs" | "mjs" | "py" | "rs"
    ) {
        return result;
    }
    let handler = re!(
        r"^\s*(?:(?:export|pub|default|async)\s+)*(?:(?:fn|def|function)\s+([\w$]+)\s*\(|(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s*)?\()"
    );
    for (idx, line) in lines.iter().enumerate() {
        let Some(cap) = handler.captures(line) else {
            continue;
        };
        let Some(name) = cap.get(1).or_else(|| cap.get(2)) else {
            continue;
        };
        let docs: Vec<_> = lines[..idx]
            .iter()
            .rev()
            .take_while(|line| {
                ["//", "# ", "*", "/*"]
                    .iter()
                    .any(|prefix| line.trim().starts_with(prefix))
            })
            .take(24)
            .map(|line| line.trim())
            .collect();
        let (title, group) = comment_info(docs.into_iter().rev());
        let opens_body = line.trim_end().ends_with(['{', ':']);
        let body = lines[idx + 1..]
            .iter()
            .take(if opens_body { 8 } else { 0 })
            .map(|line| line.trim())
            .take_while(|line| {
                line.starts_with("//")
                    || line.starts_with("# ")
                    || line.starts_with("/*")
                    || line.starts_with('*')
            });
        let (inner, category) = comment_info(body);
        result.insert(
            name.as_str().to_string(),
            (title.or(inner), group.or(category)),
        );
    }
    result
}

pub(super) fn enrich(
    route: &mut DiscoveredRoute,
    lines: &[&str],
    handlers: &HashMap<String, Documentation>,
) {
    let i = route.line_number.saturating_sub(1).min(lines.len());
    let docs: Vec<_> = lines[..i]
        .iter()
        .rev()
        .skip_while(|line| line.trim().starts_with('@') || line.trim().starts_with('['))
        .take_while(|line| {
            ["//", "# ", "*", "/*"]
                .iter()
                .any(|prefix| line.trim().starts_with(prefix))
        })
        .take(24)
        .map(|line| line.trim())
        .collect();
    let (title, group) = comment_info(docs.into_iter().rev());
    // 只有确实进入函数体才能读取下一行，避免误取相邻路由的说明。
    let start = lines
        .get(i..)
        .into_iter()
        .flatten()
        .take(8)
        .enumerate()
        .find(|(n, line)| {
            *n == 0 && line.trim_end().ends_with('{')
                || !matches!(route.framework, F::NestJs | F::AspNet | F::Actix)
                || !line.trim().is_empty() && !line.trim_start().starts_with(['@', '['])
        })
        .filter(|(_, line)| line.trim_end().ends_with('{'))
        .map(|(n, _)| i + n + 1);
    let (inner, category) = comment_info(
        start
            .into_iter()
            .flat_map(|idx| lines[idx..].iter().copied())
            .take(8)
            .map(str::trim)
            .take_while(|line| {
                line.starts_with("//") || line.starts_with("/*") || line.starts_with('*')
            }),
    );
    route.summary = route.summary.take().or(title).or(inner);
    route.group = group.or(category).or(route.group.take());
    if let Some((summary, category)) = route.handler_name.as_deref().and_then(|s| handlers.get(s)) {
        route.summary = route.summary.take().or_else(|| summary.clone());
        route.group = category.clone().or(route.group.take());
    }
}
