//! RiffWave Ops Model Context Protocol (MCP) server module.
//!
//! Provides a unified tool/resource/prompt engine shared by:
//! - stdio transport (`riffwave-ops-mcp --stdio`)
//! - authenticated Streamable HTTP transport (embedded in Tauri or standalone `--http-config`)
//! - the Desktop MCP Control Center playground

pub mod command_context;
pub mod http;
pub mod oauth;
pub mod protocol;
pub mod stdio;
pub mod tools;

#[cfg(test)]
mod e2e_tests;

pub use http::{
    run_standalone_http_config, start_mcp_http_server, McpHttpStartOptions, McpServerHandle,
    McpServerRuntimeStats, StandaloneHttpConfig,
};
pub use oauth::{AuthError, BearerAuth, OAuthVerifier, Principal};
pub use protocol::{dispatch_jsonrpc, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS};
pub use stdio::run_stdio;
pub use tools::{
    tool_definitions, validate_tool_arguments, McpCallEvent, McpCallObserver, McpEngine,
    McpFrontend, McpStoreSource, McpToolCatalogItem, HOST_ID_KEYS,
};
