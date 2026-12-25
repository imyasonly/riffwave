//! RiffWave DB Model Context Protocol (MCP) server module.
//!
//! Shared by:
//! - stdio transport (`riffwave-db-mcp --stdio`)
//! - authenticated Streamable HTTP transport (embedded in Tauri on `127.0.0.1:28766/mcp` or standalone)
//! - the Desktop DB MCP Control Center playground

pub mod http;
pub mod oauth;
pub mod protocol;
pub mod stdio;
pub mod tools;

pub use http::{
    run_standalone_http_config, start_mcp_http_server, DbMcpHttpStartOptions, DbMcpServerHandle,
    DbMcpServerRuntimeStats, StandaloneHttpConfig,
};
pub use oauth::{AuthError, BearerAuth, OAuthVerifier, Principal};
pub use protocol::{dispatch_jsonrpc, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS};
pub use stdio::run_stdio;
pub use tools::{
    tool_definitions, DbMcpCallEvent, DbMcpCallObserver, DbMcpEngine, DbMcpFrontend,
    DbMcpStoreSource, DbMcpToolCatalogItem,
};
