//! Bridge helper turning database query failures into `core-bridge` AI diagnostics.

use core_bridge::{DbQueryErrorContext, DiagnosticContext};

/// Wraps a failed query/command into a structured [`DiagnosticContext::DbQueryError`].
pub fn query_error_to_diagnostic(
    connection_name: &str,
    engine: &str,
    database: Option<&str>,
    query: &str,
    error_message: &str,
    schema_hint: Option<&str>,
) -> DiagnosticContext {
    DiagnosticContext::DbQueryError(DbQueryErrorContext {
        connection_name: connection_name.to_string(),
        engine: engine.to_string(),
        database: database.map(str::to_string).filter(|s| !s.trim().is_empty()),
        query: query.to_string(),
        error_message: error_message.to_string(),
        schema_hint: schema_hint
            .map(str::to_string)
            .filter(|s| !s.trim().is_empty()),
    })
}
