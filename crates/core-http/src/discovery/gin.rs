//! 识别 Gin 的静态路由组及常用方法注册。
use super::{comment_info, DiscoveredRoute, HttpMethod, OnceLock, Regex, RouteFramework};
use std::collections::HashMap;
use std::str::FromStr;

pub(super) fn scan(file: &str, content: &str) -> Vec<DiscoveredRoute> {
    if !content.contains("gin.") && !content.contains("gin-gonic/gin") {
        return vec![];
    }
    static GROUP: OnceLock<Regex> = OnceLock::new();
    static ROUTE: OnceLock<Regex> = OnceLock::new();
    static HANDLER: OnceLock<Regex> = OnceLock::new();
    let group = GROUP
        .get_or_init(|| Regex::new(r#"^\s*(\w+)\s*:?=\s*(\w+)\.Group\(\s*"([^"]*)""#).unwrap());
    let route = ROUTE.get_or_init(|| {
        Regex::new(
            r#"^\s*(\w+)\.(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\(\s*"([^"]*)"\s*,\s*([\w.]+)"#,
        )
        .unwrap()
    });
    let handler =
        HANDLER.get_or_init(|| Regex::new(r"^\s*func\s+(?:\([^)]*\)\s*)?(\w+)\s*\(").unwrap());
    let mut prefixes = HashMap::<String, String>::new();
    let mut methods = HashMap::new();
    let mut comments = Vec::new();
    let mut result = Vec::new();
    for (idx, line) in content.lines().enumerate() {
        if line.trim().starts_with("//") {
            comments.push(line);
            continue;
        }
        if let Some(cap) = handler.captures(line) {
            prefixes.clear();
            methods.insert(cap[1].to_string(), comment_info(comments.iter().copied()));
        } else if let Some(cap) = group.captures(line) {
            let prefix = prefixes.get(&cap[2]).map_or("", String::as_str);
            let full = format!(
                "{}/{}",
                prefix.trim_end_matches('/'),
                cap[3].trim_start_matches('/')
            );
            prefixes.insert(cap[1].to_string(), full);
        } else if let Some(cap) = route.captures(line) {
            let prefix = prefixes.get(&cap[1]).map_or("", String::as_str);
            let (summary, category) = comment_info(comments.iter().copied());
            if let Ok(method) = HttpMethod::from_str(&cap[2]) {
                result.push(DiscoveredRoute {
                    method,
                    path: format!(
                        "{}/{}",
                        prefix.trim_end_matches('/'),
                        cap[3].trim_start_matches('/')
                    ),
                    framework: RouteFramework::Gin,
                    source_file: file.to_string(),
                    line_number: idx + 1,
                    handler_name: Some(cap[4].to_string()),
                    summary,
                    group: category,
                    query_params: vec![],
                    body_kind: None,
                });
            }
        }
        comments.clear();
    }
    for item in &mut result {
        if let Some((title, category)) = item
            .handler_name
            .as_deref()
            .and_then(|s| s.rsplit('.').next())
            .and_then(|s| methods.get(s))
        {
            item.summary = item.summary.take().or_else(|| title.clone());
            item.group = item.group.take().or_else(|| category.clone());
        }
    }
    result
}
