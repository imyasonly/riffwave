//! `SKILL.md` skill discovery, frontmatter parsing, toggle persistence, and authoring.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{HarnessError, Result};

/// Compact skill summary published to the UI and session system prompt catalog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillSummary {
    pub name: String,
    pub description: String,
    pub source: String,
    pub path: String,
    pub enabled: bool,
}

/// Full loaded skill document including markdown instructions body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDocument {
    pub name: String,
    pub description: String,
    pub source: String,
    pub path: String,
    pub body: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SkillsStateFile {
    #[serde(default)]
    disabled: Vec<String>,
}

/// Discovers and manages reusable `SKILL.md` instruction packages across workspace and global dirs.
#[derive(Debug, Clone)]
pub struct SkillRegistry {
    global_skills_dir: PathBuf,
    state_path: PathBuf,
}

impl SkillRegistry {
    /// Opens a `SkillRegistry` backed by `<data_dir>/skills` and `<data_dir>/skills-state.json`.
    pub fn open(data_dir: &Path) -> Result<Self> {
        let global_skills_dir = data_dir.join("skills");
        fs::create_dir_all(&global_skills_dir)?;
        Ok(Self {
            global_skills_dir,
            state_path: data_dir.join("skills-state.json"),
        })
    }

    /// Global user skills directory path.
    pub fn global_dir(&self) -> &Path {
        &self.global_skills_dir
    }

    fn load_disabled(&self) -> HashSet<String> {
        let Ok(bytes) = fs::read(&self.state_path) else {
            return HashSet::new();
        };
        serde_json::from_slice::<SkillsStateFile>(&bytes)
            .map(|s| s.disabled.into_iter().collect())
            .unwrap_or_default()
    }

    /// Enables or disables a discovered skill by name (persisted in `skills-state.json`).
    pub fn set_enabled(&self, name: &str, enabled: bool) -> Result<()> {
        let mut disabled = self.load_disabled();
        if enabled {
            disabled.remove(name);
        } else {
            disabled.insert(name.to_string());
        }
        let mut list: Vec<String> = disabled.into_iter().collect();
        list.sort();
        let data = serde_json::to_vec_pretty(&SkillsStateFile { disabled: list })?;
        if let Some(parent) = self.state_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&self.state_path, data)?;
        Ok(())
    }

    /// Discovers all skills from workspace (`.riffwave/skills`, `.claude/skills`, `.agents/skills`)
    /// and global `<data_dir>/skills`. Nearest source wins on duplicate names.
    pub fn discover(&self, workspace_path: Option<&Path>) -> Vec<SkillSummary> {
        self.discover_docs(workspace_path)
            .into_iter()
            .map(|(doc, enabled)| SkillSummary {
                name: doc.name,
                description: doc.description,
                source: doc.source,
                path: doc.path,
                enabled,
            })
            .collect()
    }

    /// Loads a single enabled skill document by name.
    pub fn load_skill(&self, workspace_path: Option<&Path>, name: &str) -> Option<SkillDocument> {
        let target = name.trim();
        self.discover_docs(workspace_path)
            .into_iter()
            .find(|(doc, enabled)| *enabled && doc.name == target)
            .map(|(doc, _)| doc)
    }

    fn discover_docs(&self, workspace_path: Option<&Path>) -> Vec<(SkillDocument, bool)> {
        let disabled = self.load_disabled();
        let mut seen: BTreeMap<String, SkillDocument> = BTreeMap::new();

        let mut roots: Vec<(String, PathBuf)> = Vec::new();
        if let Some(ws) = workspace_path.filter(|p| !p.as_os_str().is_empty()) {
            roots.push(("workspace:.riffwave".into(), ws.join(".riffwave").join("skills")));
            roots.push(("workspace:.claude".into(), ws.join(".claude").join("skills")));
            roots.push(("workspace:.agents".into(), ws.join(".agents").join("skills")));
        }
        roots.push(("global".into(), self.global_skills_dir.clone()));

        for (source, dir) in roots {
            if !dir.is_dir() {
                continue;
            }
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
            paths.sort();
            for entry_path in paths {
                let skill_file = if entry_path.is_dir() {
                    entry_path.join("SKILL.md")
                } else {
                    continue;
                };
                if !skill_file.is_file() {
                    continue;
                }
                let Ok(raw) = fs::read_to_string(&skill_file) else {
                    continue;
                };
                let folder_name = entry_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("skill")
                    .to_string();
                let (name, description, body) = parse_skill_markdown(&raw, &folder_name);
                // Nearest priority wins.
                seen.entry(name.clone()).or_insert(SkillDocument {
                    name,
                    description,
                    source: source.clone(),
                    path: skill_file.to_string_lossy().to_string(),
                    body,
                });
            }
        }

        seen.into_values()
            .map(|doc| {
                let enabled = !disabled.contains(&doc.name);
                (doc, enabled)
            })
            .collect()
    }

    /// Writes a new or updated `SKILL.md` file into either the workspace `.riffwave/skills`
    /// or the global `<data_dir>/skills` directory.
    pub fn save_skill(
        &self,
        workspace_path: Option<&Path>,
        scope: &str,
        name: &str,
        description: &str,
        body: &str,
    ) -> Result<SkillSummary> {
        let slug = sanitize_skill_name(name)?;
        let base_dir = if scope == "workspace" {
            let ws = workspace_path.filter(|p| !p.as_os_str().is_empty()).ok_or_else(|| {
                HarnessError::InvalidConfig("保存工作区级 Skill 需要先打开本地项目目录".into())
            })?;
            ws.join(".riffwave").join("skills")
        } else {
            self.global_skills_dir.clone()
        };

        let skill_dir = base_dir.join(&slug);
        fs::create_dir_all(&skill_dir)?;
        let skill_file = skill_dir.join("SKILL.md");
        let desc_clean = description.replace('\n', " ").trim().to_string();
        let content = format!(
            "---\nname: {slug}\ndescription: \"{}\"\n---\n\n{}\n",
            desc_clean.replace('"', "\\\""),
            body.trim()
        );
        fs::write(&skill_file, content.as_bytes())?;

        Ok(SkillSummary {
            name: slug,
            description: desc_clean,
            source: if scope == "workspace" {
                "workspace:.riffwave".to_string()
            } else {
                "global".to_string()
            },
            path: skill_file.to_string_lossy().to_string(),
            enabled: true,
        })
    }

    /// Builds a concise catalog block for injection into the agent's system prompt.
    pub fn format_catalog(&self, workspace_path: Option<&Path>) -> Option<String> {
        let skills: Vec<SkillSummary> = self
            .discover(workspace_path)
            .into_iter()
            .filter(|s| s.enabled)
            .collect();
        if skills.is_empty() {
            return None;
        }
        let mut lines = vec![
            "## Available Skills".to_string(),
            "Call the `skill` tool with `{ \"name\": \"<skill_name>\" }` whenever a task matches one of these reusable skills:".to_string(),
        ];
        for s in skills {
            lines.push(format!("- `{}`: {}", s.name, s.description));
        }
        Some(lines.join("\n"))
    }
}

fn sanitize_skill_name(raw: &str) -> Result<String> {
    let mut slug = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            slug.push(ch.to_ascii_lowercase());
        } else if ch.is_whitespace() && !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        return Err(HarnessError::InvalidConfig(
            "Skill 名称需包含英文字母或数字（如 code-reviewer）".into(),
        ));
    }
    Ok(slug)
}

/// Parses optional YAML frontmatter (`name`, `description`) and markdown body from a `SKILL.md`.
pub fn parse_skill_markdown(raw: &str, fallback_name: &str) -> (String, String, String) {
    let normalized = raw.replace("\r\n", "\n");
    if let Some(rest) = normalized.strip_prefix("---\n") {
        if let Some(end_idx) = rest.find("\n---") {
            let frontmatter = &rest[..end_idx];
            let body = rest[end_idx + 4..].trim_start_matches('\n').trim().to_string();
            let mut name = fallback_name.to_string();
            let mut description = String::new();
            for line in frontmatter.lines() {
                if let Some(v) = line.strip_prefix("name:") {
                    let trimmed = v.trim().trim_matches('"').trim_matches('\'');
                    if !trimmed.is_empty() {
                        name = trimmed.to_string();
                    }
                } else if let Some(v) = line.strip_prefix("description:") {
                    let trimmed = v.trim().trim_matches('"').trim_matches('\'');
                    if !trimmed.is_empty() {
                        description = trimmed.to_string();
                    }
                }
            }
            if description.is_empty() {
                description = body
                    .lines()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("Reusable agent skill")
                    .chars()
                    .take(120)
                    .collect();
            }
            return (name, description, body);
        }
    }
    let desc = normalized
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("Reusable agent skill")
        .trim_start_matches('#')
        .trim()
        .chars()
        .take(120)
        .collect();
    (fallback_name.to_string(), desc, normalized.trim().to_string())
}
