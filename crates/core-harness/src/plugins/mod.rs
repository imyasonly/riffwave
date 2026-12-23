//! Extensible MCP connectors, `SKILL.md` skills registry, and custom tool plugins.

pub mod connectors;
pub mod mcp;
pub mod skills;

pub use connectors::{plugin_tool_name, CustomToolPlugin, PluginExecutionKind, PluginStore};
pub use mcp::{mcp_qualified_name, McpManager, McpServerConfig, McpServerStatus, McpToolInfo, McpTransport};
pub use skills::{parse_skill_markdown, SkillDocument, SkillRegistry, SkillSummary};
