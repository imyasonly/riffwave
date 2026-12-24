//! 仅在扫描范围内解析静态模块引用。不读取导入路径，也不执行项目代码。
use super::{adapters::join, DiscoveredRoute, OnceLock, Regex, RouteFramework};
use std::collections::{BTreeMap, BTreeSet, HashMap};

#[derive(Default, Clone)]
pub(super) struct Mounts {
    // 被挂载的模块 -> (调用模块, 路径前缀)
    parents: BTreeMap<String, BTreeSet<(String, String)>>,
}

fn resolve(file: &str, reference: &str, python: bool) -> Option<String> {
    let mut parts: Vec<&str> = file.split('/').collect();
    parts.pop();
    if python {
        let dots = reference.len() - reference.trim_start_matches('.').len();
        for _ in 1..dots {
            parts.pop()?;
        }
        parts.extend(reference[dots..].split('.').filter(|s| !s.is_empty()));
        return Some(format!("{}.py", parts.join("/")));
    }
    if !reference.starts_with('.') {
        return None;
    }
    for part in reference.split('/') {
        match part {
            "." | "" => (),
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(part),
        }
    }
    Some(super::strip_js_extension(&parts.join("/")).to_string())
}

impl Mounts {
    pub(super) fn merge(&mut self, other: &Self) {
        for (k, links) in &other.parents {
            self.parents
                .entry(k.clone())
                .or_default()
                .extend(links.iter().cloned());
        }
    }

    fn add(&mut self, file: &str, reference: &str, prefix: &str, python: bool) {
        let Some(child) = resolve(file, reference, python) else {
            return;
        };
        let parent = if python {
            file
        } else {
            super::strip_js_extension(file)
        };
        self.link(&child, parent, prefix);
    }

    pub(super) fn link(&mut self, child: &str, parent: &str, prefix: &str) {
        if child == parent {
            return;
        }
        self.parents
            .entry(child.to_owned())
            .or_default()
            .insert((parent.to_string(), prefix.to_owned()));
    }

    pub(super) fn js(&mut self, file: &str, content: &str) {
        if !content.contains(".use") {
            return;
        }
        static IMPORT: OnceLock<Regex> = OnceLock::new();
        static MOUNT: OnceLock<Regex> = OnceLock::new();
        let imports: HashMap<_,_> = IMPORT.get_or_init(|| Regex::new(
            r#"(?:import\s+\{?\s*(?:\w+\s+as\s+)?(\w+)\s*\}?\s+from\s*|(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*)["']([^"']+)["']"#
        ).unwrap()).captures_iter(content).filter_map(|cap| {
            Some((cap.get(1).or_else(|| cap.get(2))?.as_str(), cap.get(3)?.as_str()))
        }).collect();
        for cap in MOUNT
            .get_or_init(|| {
                Regex::new(
            r#"\.use\s*\(\s*["']([^"']+)["']\s*,\s*(?:(\w+)\s*\)|require\(\s*["']([^"']+)["'])"#
        ).unwrap()
            })
            .captures_iter(content)
        {
            let reference = cap
                .get(3)
                .map(|m| m.as_str())
                .or_else(|| imports.get(cap.get(2)?.as_str()).copied());
            if let Some(reference) = reference {
                self.add(file, reference, &cap[1], false);
            }
        }
    }

    pub(super) fn python(&mut self, file: &str, content: &str) {
        if !content.contains("include_router") {
            return;
        }
        static IMPORT: OnceLock<Regex> = OnceLock::new();
        static MOUNT: OnceLock<Regex> = OnceLock::new();
        let mut imports = HashMap::new();
        for cap in IMPORT
            .get_or_init(|| {
                Regex::new(r"(?m)^\s*from\s+([\w.]+)\s+import\s+(\w+)(?:\s+as\s+(\w+))?").unwrap()
            })
            .captures_iter(content)
        {
            let alias = cap.get(3).or_else(|| cap.get(2)).unwrap().as_str();
            let module = if cap[2].ends_with("router") {
                cap[1].to_string()
            } else if cap[1].ends_with('.') {
                format!("{}{}", &cap[1], &cap[2])
            } else {
                format!("{}.{}", &cap[1], &cap[2])
            };
            imports.insert(alias, module);
        }
        for cap in MOUNT
            .get_or_init(|| {
                Regex::new(
            r#"\.include_router\(\s*(\w+)(?:\.router)?\s*,[^)]*?prefix\s*=\s*["']([^"']+)["']"#
        ).unwrap()
            })
            .captures_iter(content)
        {
            if let Some(module) = imports.get(&cap[1]) {
                self.add(file, module, &cap[2], true);
            }
        }
    }

    fn expand(
        &self,
        key: &str,
        path: &str,
        stack: &mut Vec<String>,
        output: &mut BTreeSet<String>,
        budget: &mut usize,
    ) {
        // 多条重复挂载路径即使去重后结果很少，也可能导致指数级遍历。
        if *budget == 0 {
            return;
        }
        *budget -= 1;
        if stack.len() >= 12 || stack.iter().any(|s| s == key) || output.len() >= 64 {
            return;
        }
        if let Some(parents) = self.parents.get(key) {
            stack.push(key.to_string());
            for (parent, prefix) in parents {
                if *budget == 0 || output.len() >= 64 {
                    break;
                }
                self.expand(parent, &join(prefix, path), stack, output, budget);
            }
            stack.pop();
        } else {
            output.insert(path.to_string());
        }
    }

    pub(super) fn contains(&self, key: &str) -> bool {
        self.parents.contains_key(key)
    }

    pub(super) fn paths(&self, key: &str, path: &str) -> BTreeSet<String> {
        let mut paths = BTreeSet::new();
        let mut budget = 256;
        self.expand(key, path, &mut Vec::new(), &mut paths, &mut budget);
        if paths.is_empty() {
            paths.insert(path.to_string());
        }
        paths
    }

    pub(super) fn apply(self, routes: Vec<DiscoveredRoute>) -> Vec<DiscoveredRoute> {
        if self.parents.is_empty() {
            return routes;
        }
        let mut result = Vec::with_capacity(routes.len());
        for route in routes {
            let key = match route.framework {
                RouteFramework::Express => {
                    super::strip_js_extension(&route.source_file).trim_end_matches("/index")
                }
                RouteFramework::FastApi => &route.source_file,
                _ => {
                    result.push(route);
                    continue;
                }
            };
            for path in self.paths(key, &route.path) {
                result.push(DiscoveredRoute {
                    path,
                    ..route.clone()
                });
            }
        }
        result
    }
}
