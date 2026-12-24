//! Spring MVC 声明扫描。先划分注解、字符串和注释，再按类与方法的作用域合并映射。
use super::{comment_info, DiscoveredRoute, HttpMethod, OnceLock, Regex, RouteFramework};
use std::collections::HashMap;
use std::str::FromStr;

#[derive(Clone, Copy)]
struct Token<'a> {
    text: &'a str,
    line: usize,
}

fn tokenize(content: &str) -> Vec<Token<'_>> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let matcher = RE.get_or_init(|| Regex::new(
        r#"(?s)//[^\r\n]*|/\*.*?\*/|""".*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[\w.$]+|[\w$]+|[^\s]"#
    ).unwrap());
    let mut offset = 0;
    let mut line = 1;
    matcher
        .find_iter(content)
        .map(|m| {
            line += content[offset..m.start()]
                .bytes()
                .filter(|b| *b == b'\n')
                .count();
            offset = m.start();
            Token {
                text: m.as_str(),
                line,
            }
        })
        .collect()
}

fn is_comment(s: &str) -> bool {
    s.starts_with("//") || s.starts_with("/*")
}

fn at<'a>(tokens: &[Token<'a>], i: usize) -> &'a str {
    tokens.get(i).map_or("", |t| t.text)
}

fn closing(tokens: &[Token<'_>], start: usize, open: &str, close: &str) -> usize {
    let mut depth = 0usize;
    for (index, token) in tokens.iter().enumerate().skip(start) {
        if token.text == open {
            depth += 1;
        }
        if token.text == close {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return index;
            }
        }
    }
    tokens.len()
}

struct Annotation<'a> {
    name: &'a str,
    args: &'a [Token<'a>],
    line: usize,
}

fn annotation<'a>(tokens: &'a [Token<'a>], i: &mut usize) -> Annotation<'a> {
    let token = tokens[*i];
    *i += 1;
    let mut args = &tokens[0..0];
    if at(tokens, *i) == "(" {
        let end = closing(tokens, *i, "(", ")");
        args = &tokens[*i + 1..end];
        *i = end + 1;
    }
    Annotation {
        name: token
            .text
            .trim_start_matches('@')
            .rsplit('.')
            .next()
            .unwrap_or(""),
        args,
        line: token.line,
    }
}

impl<'a> Annotation<'a> {
    // 仅解析目标属性，忽略 consumes、produces 和权限注解里的字符串。
    fn values(&self, names: &[&str]) -> Vec<&'a str> {
        let mut values = Vec::new();
        let mut key = "value";
        let mut depth = 0usize;
        let mut i = 0;
        while i < self.args.len() {
            let text = at(self.args, i);
            i += 1;
            if is_comment(text) {
                continue;
            }
            match text {
                "(" | "{" | "[" => depth += 1,
                ")" | "}" | "]" => depth = depth.saturating_sub(1),
                "," if depth == 0 => key = "value",
                "," => (),
                _ if depth == 0 && at(self.args, i) == "=" => {
                    key = text;
                    i += 1;
                }
                _ if names.contains(&key) => values.push(text),
                _ => (),
            }
        }
        values
    }

    fn methods(&self) -> Vec<HttpMethod> {
        if self.name == "RequestMapping" {
            self.values(&["method"])
                .iter()
                .filter_map(|val| HttpMethod::from_str(val).ok())
                .collect()
        } else {
            self.name
                .strip_suffix("Mapping")
                .and_then(|name| HttpMethod::from_str(name).ok())
                .into_iter()
                .collect()
        }
    }

    fn paths(&self, constants: &HashMap<&str, &str>) -> Vec<String> {
        let values = self.values(&["value", "path"]);
        if values.is_empty() {
            return vec![String::new()];
        }
        let mut paths = Vec::new();
        let mut concat = false;
        for value in values {
            if value == "+" {
                concat = true;
                continue;
            }
            if value == "." {
                return Vec::new();
            }
            let Some(path) = literal(value).or_else(|| constants.get(value).copied()) else {
                return Vec::new();
            };
            if concat {
                if let Some(last) = paths.last_mut() {
                    String::push_str(last, path);
                }
                concat = false;
            } else {
                paths.push(path.to_string());
            }
        }
        paths
    }
}

fn literal(value: &str) -> Option<&str> {
    value.strip_prefix('"')?.strip_suffix('"')
}

fn mapping<'a>(annotations: &'a [Annotation<'a>]) -> Option<&'a Annotation<'a>> {
    annotations.iter().find(|a| {
        matches!(
            a.name,
            "RequestMapping"
                | "GetMapping"
                | "PostMapping"
                | "PutMapping"
                | "PatchMapping"
                | "DeleteMapping"
        )
    })
}

fn label(annotations: &[Annotation<'_>], names: &[&str], fields: &[&str]) -> Option<String> {
    annotations
        .iter()
        .filter(|a| names.contains(&a.name))
        .flat_map(|a| a.values(fields))
        .filter_map(literal)
        .find(|s| !s.is_empty())
        .map(String::from)
}

fn parameter_info(params: &[Token<'_>], mapping: &Annotation<'_>) -> (Vec<String>, String) {
    let mut query = Vec::new();
    let mut body =
        if mapping.args.iter().any(|t| {
            t.text.contains("MULTIPART_FORM_DATA") || t.text.contains("multipart/form-data")
        }) {
            "multipart"
        } else {
            "none"
        };
    let mut i = 0;
    while i < params.len() {
        if at(params, i) == "MultipartFile" {
            body = "multipart";
        }
        if !at(params, i).starts_with('@') {
            i += 1;
            continue;
        }
        let ann = annotation(params, &mut i);
        match ann.name {
            "RequestBody" if body != "multipart" => body = "json",
            "RequestPart" => body = "multipart",
            "RequestParam" => {
                let start = i;
                while i < params.len() && at(params, i) != "," {
                    if at(params, i) == "(" {
                        i = closing(params, i, "(", ")");
                    }
                    if at(params, i) == "MultipartFile" {
                        body = "multipart";
                    }
                    i += 1;
                }
                let key = ann
                    .values(&["value", "name"])
                    .into_iter()
                    .find_map(literal)
                    .unwrap_or_else(|| at(params, i.saturating_sub(1)));
                if i > start && !key.is_empty() && body != "multipart" {
                    query.push(key.to_string());
                }
            }
            _ => (),
        }
    }
    (query, body.to_string())
}

struct Controller {
    paths: Vec<String>,
    group: String,
    methods: Vec<HttpMethod>,
}

pub(super) fn scan(file: &str, content: &str) -> Vec<DiscoveredRoute> {
    if !content.contains("Mapping") {
        return vec![];
    }
    let tokens = tokenize(content);
    let constants: HashMap<_, _> = tokens
        .windows(5)
        .filter_map(|w| {
            (w[0].text == "String" && w[2].text == "=" && w[4].text == ";")
                .then(|| literal(w[3].text).map(|v| (w[1].text, v)))
                .flatten()
        })
        .collect();
    let mut result = Vec::new();
    let mut classes: Vec<Controller> = vec![];
    let mut docs = Vec::new();
    let mut attrs = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let word = at(&tokens, i);
        if is_comment(word) {
            if i == 0 || tokens[i].line != tokens[i - 1].line || word.starts_with("/**") {
                docs.push(word);
            }
            i += 1;
        } else if word.starts_with('@') {
            attrs.push(annotation(&tokens, &mut i));
        } else if matches!(word, "class" | "interface" | "record" | "enum")
            && (i == 0 || at(&tokens, i - 1) != ".")
        {
            let name = at(&tokens, i + 1);
            let (description, category) = comment_info(docs.drain(..));
            let group = label(&attrs, &["Tag", "Api"], &["name", "tags", "value"])
                .or(category)
                .or(description)
                .unwrap_or_else(|| name.trim_end_matches("Controller").to_string());
            let map = mapping(&attrs);
            let paths = map
                .map(|a| a.paths(&constants))
                .unwrap_or_else(|| vec![String::new()]);
            let methods = map.map(Annotation::methods).unwrap_or_default();
            classes.push(Controller {
                paths,
                group,
                methods,
            });
            attrs.clear();
            while i < tokens.len() && at(&tokens, i) != "{" {
                i += 1;
            }
            i += 1;
        } else if word == "(" && i > 0 && !classes.is_empty() {
            let end = closing(&tokens, i, "(", ")");
            let mut body = end + 1;
            while body < tokens.len() && !matches!(at(&tokens, body), "{" | ";" | "}") {
                if file.ends_with(".kt") && at(&tokens, body).starts_with('@') {
                    break;
                }
                body += 1;
            }
            if let (Some(controller), Some(map)) = (classes.last(), mapping(&attrs)) {
                let (doc_title, doc_group) = comment_info(docs.iter().copied());
                let (inner_title, inner_group) = if at(&tokens, body) == "{" {
                    comment_info(
                        tokens[body + 1..]
                            .iter()
                            .take(96)
                            .take_while(|t| t.text != "}")
                            .filter(|t| is_comment(t.text))
                            .map(|t| t.text),
                    )
                } else {
                    (None, None)
                };
                let summary = doc_title
                    .or_else(|| {
                        label(
                            &attrs,
                            &["Operation", "ApiOperation", "OpenApi"],
                            &["summary", "value"],
                        )
                    })
                    .or(inner_title)
                    .or_else(|| label(&attrs, &["Log"], &["title"]));
                let group = doc_group
                    .or(inner_group)
                    .or_else(|| {
                        label(
                            &attrs,
                            &["Operation", "ApiOperation", "Tag"],
                            &["tags", "name"],
                        )
                    })
                    .unwrap_or_else(|| controller.group.clone());
                let mut methods = map.methods();
                if methods.is_empty() && map.values(&["method"]).is_empty() {
                    methods = controller.methods.clone();
                    if methods.is_empty() {
                        methods = vec![
                            HttpMethod::Get,
                            HttpMethod::Post,
                            HttpMethod::Put,
                            HttpMethod::Patch,
                            HttpMethod::Delete,
                            HttpMethod::Head,
                            HttpMethod::Options,
                        ];
                    }
                }
                let (query_params, body_kind) = parameter_info(&tokens[i + 1..end], map);
                for suffix in map.paths(&constants) {
                    for prefix in &controller.paths {
                        let mut path = super::clean_route_path(prefix.trim_end_matches('/'));
                        if !suffix.is_empty() {
                            path = format!(
                                "{}/{}",
                                path.trim_end_matches('/'),
                                suffix.trim_start_matches('/')
                            );
                        }
                        for &method in &methods {
                            result.push(DiscoveredRoute {
                                method,
                                path: path.clone(),
                                framework: RouteFramework::SpringMvc,
                                source_file: file.to_string(),
                                line_number: map.line,
                                handler_name: Some(at(&tokens, i - 1).to_string()),
                                summary: summary.clone(),
                                group: Some(group.clone()),
                                query_params: query_params.clone(),
                                body_kind: Some(body_kind.clone()),
                            });
                        }
                    }
                }
            }
            i = body;
            attrs.clear();
            docs.clear();
        } else {
            match word {
                "{" => i = closing(&tokens, i, "{", "}"),
                "}" => {
                    classes.pop();
                }
                _ => (),
            }
            if matches!(word, "{" | "}" | ";") {
                attrs.clear();
                docs.clear();
            }
            i += 1;
        }
    }
    result
}
