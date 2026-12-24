//! 从语法树收集声明。缓存只保留签名和字段，不持有源码或整棵树。
use super::{DiscoveredRoute, OnceLock, Regex};
use serde::Serialize;
use std::collections::HashMap;
use tree_sitter::{Node, Parser};

#[derive(Clone, Default, Debug, Serialize)]
pub struct Field {
    pub name: String,
    pub ty: String,
    pub required: Option<bool>,
    pub location: String,
}

#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Contract {
    pub params: Vec<Field>,
    pub request_type: String,
    pub response_type: String,
    pub request_fields: Vec<Field>,
    pub response_fields: Vec<Field>,
}

#[derive(Default, Clone)]
pub(super) struct Facts {
    pub models: HashMap<String, Vec<Field>>,
    pub handlers: HashMap<String, Vec<(usize, Contract)>>,
    pub parsed: bool,
    pub incomplete: bool,
}

fn value<'s>(node: Node, src: &'s str) -> &'s str {
    &src[node.byte_range()]
}
fn field<'s>(node: Node, key: &str, src: &'s str) -> &'s str {
    node.child_by_field_name(key)
        .map_or("", |n| value(n, src))
        .trim_start_matches(':')
        .trim()
}
fn children(node: Node) -> Vec<Node> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}
fn required(raw: &str, ty: &str, ext: &str, is_param: bool) -> Option<bool> {
    if [
        "@NotNull",
        "@NotEmpty",
        "@NotBlank",
        "@IsDefined",
        "@IsNotEmpty",
        "required=true",
        "required = true",
        "binding:\"required",
    ]
    .iter()
    .any(|s| raw.contains(s))
    {
        return Some(true);
    }
    if [
        "@IsOptional",
        "?:",
        "required=false",
        "required = false",
        "defaultValue",
        "Optional<",
        "omitempty",
    ]
    .iter()
    .any(|s| raw.contains(s))
    {
        return Some(false);
    }
    match ext {
        "py" => Some(
            !raw.contains('=')
                || raw.contains("Field(...")
                || raw.contains("Query(...")
                || raw.contains("Body(..."),
        ),
        "ts" | "tsx" => Some(!raw.contains('=') && !raw.contains("?:")),
        "java" if is_param && (raw.contains("@Request") || raw.contains("@PathVariable")) => {
            Some(!ty.starts_with("Optional"))
        }
        _ => None,
    }
}

fn member(node: Node, src: &str, ext: &str, is_param: bool) -> Option<Field> {
    let raw = value(node, src);
    if raw.contains(" static ") || raw.starts_with("static ") || raw.contains("@JsonIgnore") {
        return None;
    }
    let mut name = field(node, "name", src);
    let mut ty = field(node, "type", src);
    if name.is_empty() {
        name = field(node, "pattern", src);
    }
    if name.is_empty() {
        name = field(node, "left", src);
    }
    if name.is_empty() {
        for child in children(node) {
            if child.kind() == "variable_declarator" {
                name = field(child, "name", src);
                break;
            }
            if child.kind() == "identifier" {
                name = value(child, src);
                break;
            }
        }
    }
    if ext == "go" {
        if let Some(tag) = raw.split("json:\"").nth(1) {
            name = tag.split(['"', ',']).next().unwrap_or(name);
        }
    }
    if name.is_empty()
        || name == "-"
        || name == "self"
        || name.len() > 100
        || ty.is_empty()
        || ty.len() > 256
    {
        return None;
    }
    let location = if !is_param {
        "field"
    } else if raw.contains("@RequestBody") || raw.contains("@Body(") || raw.contains("Body(") {
        "body"
    } else if raw.contains("@PathVariable") || raw.contains("@Param(") || raw.contains("Path(") {
        "path"
    } else if raw.contains("@RequestParam") || raw.contains("@Query(") || raw.contains("Query(") {
        "query"
    } else if raw.contains("@RequestHeader") || raw.contains("Header(") {
        "header"
    } else {
        "argument"
    };
    if location != "argument" && location != "field" {
        static ALIAS: OnceLock<Regex> = OnceLock::new();
        if let Some(cap)=ALIAS.get_or_init(||Regex::new(r#"@(?:RequestParam|RequestHeader|PathVariable|Query|Param)\(\s*(?:(?:name|value)\s*=\s*)?['"]([\w.-]+)"#).unwrap()).captures(raw) {
            name=cap.get(1)?.as_str();
        }
    }
    ty = ty.trim();
    Some(Field {
        name: name.into(),
        ty: ty.into(),
        required: required(raw, ty, ext, is_param),
        location: location.into(),
    })
}

fn model(node: Node, src: &str, ext: &str, facts: &mut Facts) {
    let name = field(node, "name", src);
    if name.is_empty() {
        return;
    }
    let Some(body) = node
        .child_by_field_name("parameters")
        .or_else(|| node.child_by_field_name("body"))
        .or_else(|| node.child_by_field_name("type"))
        .or_else(|| node.child_by_field_name("value"))
    else {
        return;
    };
    let mut fields = vec![];
    for child in children(body) {
        let mut child = child;
        if child.kind() == "field_declaration_list" {
            fields.extend(
                children(child)
                    .into_iter()
                    .filter_map(|n| member(n, src, ext, false))
                    .take(100),
            );
            continue;
        }
        if child.kind() == "expression_statement" {
            if let Some(n) = child.named_child(0) {
                child = n;
            }
        }
        if matches!(
            child.kind(),
            "assignment"
                | "field_declaration"
                | "formal_parameter"
                | "public_field_definition"
                | "property_signature"
        ) {
            if let Some(f) = member(child, src, ext, false) {
                fields.push(f);
            }
        }
        if fields.len() >= 100 {
            break;
        }
    }
    if !fields.is_empty() {
        facts.models.insert(name.to_string(), fields);
    }
}

fn function(node: Node, src: &str, ext: &str, facts: &mut Facts) {
    let name = field(node, "name", src);
    if name.is_empty() {
        return;
    }
    let mut info = Contract::default();
    for key in ["return_type", "type", "result"] {
        let result = field(node, key, src);
        if !result.is_empty() && result.len() <= 256 {
            info.response_type = result.into();
            break;
        }
    }
    if let Some(params) = node.child_by_field_name("parameters") {
        for p in children(params) {
            if let Some(item) = member(p, src, ext, true) {
                if item.location == "body" {
                    info.request_type = item.ty.clone();
                }
                info.params.push(item);
            }
        }
    }
    facts
        .handlers
        .entry(name.to_string())
        .or_default()
        .push((node.start_position().row + 1, info));
}

// 用语法树校验 JS 和 Python 调用，避免将字符串或文档中的路由示例当作注册代码。
// 对同文件只声明一次的静态常量作等行替换，保留源码跳转位置。
pub(super) fn parse(ext: &str, src: &str, has_routes: bool) -> (Facts, Option<String>) {
    let mut facts = Facts::default();
    let language = match ext {
        "java" if has_routes || src.contains("class ") || src.contains("record ") => {
            tree_sitter_java::LANGUAGE
        }
        "ts" | "mts" | "cts"
            if has_routes
                || src.contains("interface ")
                || src.contains("class ")
                || src.contains("type ") =>
        {
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT
        }
        "tsx" if has_routes => tree_sitter_typescript::LANGUAGE_TSX,
        "js" | "jsx" | "cjs" | "mjs" if has_routes => tree_sitter_javascript::LANGUAGE,
        "py" => tree_sitter_python::LANGUAGE,
        "go" if has_routes || src.contains("struct {") => tree_sitter_go::LANGUAGE,
        _ => return (facts, None),
    };
    let mut parser = Parser::new();
    if parser.set_language(&language.into()).is_err() {
        facts.incomplete = true;
        return (facts, None);
    }
    let Some(tree) = parser.parse(src, None) else {
        facts.incomplete = true;
        return (facts, None);
    };
    facts.parsed = true;
    facts.incomplete = tree.root_node().has_error();
    let mut stack = vec![tree.root_node()];
    let mut constants = HashMap::new();
    let mut uses = vec![];
    let mut edits = vec![];
    while let Some(n) = stack.pop() {
        match n.kind() {
            "class_declaration"
            | "interface_declaration"
            | "type_alias_declaration"
            | "class_definition"
            | "record_declaration"
            | "type_spec" => model(n, src, ext, &mut facts),
            "method_declaration"
            | "function_declaration"
            | "method_definition"
            | "function_definition" => function(n, src, ext, &mut facts),
            "variable_declarator" | "assignment" if has_routes && ext != "java" => {
                let (key, val) = if ext == "py" {
                    ("left", "right")
                } else {
                    ("name", "value")
                };
                let name = field(n, key, src);
                let literal = field(n, val, src);
                let constant = if ext == "py" {
                    name.chars()
                        .all(|c| c.is_uppercase() || c == '_' || c.is_ascii_digit())
                } else {
                    n.parent()
                        .is_some_and(|p| value(p, src).starts_with("const "))
                };
                if !name.is_empty()
                    && constant
                    && (literal.starts_with("\"/") || literal.starts_with("'/"))
                    && !literal.contains(['\n', '+'])
                    && literal.len() < 1024
                    && literal.ends_with(['\'', '"'])
                {
                    constants
                        .entry(name)
                        .and_modify(|v| *v = None)
                        .or_insert(Some(literal));
                }
            }
            "call" | "call_expression" if has_routes => {
                if let Some(arg) = n
                    .child_by_field_name("arguments")
                    .and_then(|a| a.named_child(0))
                    .filter(|v| v.kind() == "identifier")
                {
                    let callee = field(n, "function", src);
                    if matches!(
                        callee.rsplit('.').next(),
                        Some("get" | "put" | "post" | "delete" | "patch" | "route" | "api_route")
                    ) {
                        uses.push((arg.byte_range(), value(arg, src)));
                    }
                }
            }
            "string" | "template_string"
                if has_routes
                    && (value(n, src).contains(".get(")
                        || value(n, src).contains(".post(")
                        || value(n, src).contains(".route(")) =>
            {
                edits.push((
                    n.byte_range(),
                    value(n, src)
                        .bytes()
                        .map(|b| if b == 10 { '\n' } else { ' ' })
                        .collect::<String>(),
                ));
                continue;
            }
            _ => (),
        }
        if !matches!(n.kind(),"method_declaration"|"block" if ext=="java") {
            stack.extend(children(n));
        }
    }
    for (span, key) in uses {
        if let Some(Some(literal)) = constants.get(key) {
            edits.push((span, literal.to_string()));
        }
    }
    if edits.is_empty() {
        return (facts, None);
    }
    let mut output = src.to_string();
    edits.sort_by_key(|(span, _)| span.start);
    for (span, replacement) in edits.into_iter().rev() {
        output.replace_range(span, &replacement);
    }
    (facts, Some(output))
}

pub(super) fn language(file: &str) -> &str {
    match file.rsplit('.').next().unwrap_or("") {
        "tsx" | "mts" | "cts" => "ts",
        "jsx" | "cjs" | "mjs" => "js",
        other => other,
    }
}

pub(super) fn resolve(
    route: &DiscoveredRoute,
    facts: &Facts,
    models: &HashMap<(&str, &str), Option<&Vec<Field>>>,
) -> Contract {
    let handler = route
        .handler_name
        .as_deref()
        .unwrap_or("")
        .rsplit('.')
        .next()
        .unwrap_or("");
    let mut info = facts
        .handlers
        .get(handler)
        .and_then(|entries| {
            entries
                .iter()
                .min_by_key(|(line, _)| line.abs_diff(route.line_number))
        })
        .map(|(_, c)| c.clone())
        .unwrap_or_default();
    let lookup = |ty: &str| {
        ty.split(|c: char| !c.is_alphanumeric() && c != '_')
            .rev()
            .filter(|s| !s.is_empty())
            .find_map(|s| {
                facts.models.get(s).or_else(|| {
                    models
                        .get(&(language(&route.source_file), s))
                        .copied()
                        .flatten()
                })
            })
            .cloned()
            .unwrap_or_default()
    };
    for p in &mut info.params {
        if p.location == "argument" && route.path.contains(&format!("{{{}}}", p.name)) {
            p.location = "path".into();
            p.required = Some(true);
        }
        if route.source_file.ends_with(".py") && p.location == "argument" {
            p.location = if !lookup(&p.ty).is_empty() {
                "body"
            } else {
                "query"
            }
            .to_string();
        }
        if p.location == "body" {
            info.request_type = p.ty.clone();
        }
    }
    info.request_fields = lookup(&info.request_type);
    info.response_fields = lookup(&info.response_type);
    info
}
