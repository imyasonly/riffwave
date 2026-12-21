//! Pro-grade, Git-friendly API debugging engine (REST, GraphQL, SSE, WebSocket).

use core_bridge::{DiagnosticContext, HttpFailureContext};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestSpec {
    pub name: String,
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponseSnapshot {
    pub status_code: u16,
    pub duration_ms: u64,
    pub body_preview: String,
}

pub fn into_diagnostic(req: &RequestSpec, res: &ResponseSnapshot) -> Option<DiagnosticContext> {
    if res.status_code < 400 {
        return None;
    }
    Some(DiagnosticContext::HttpFailure(HttpFailureContext {
        method: req.method.clone(),
        url: req.url.clone(),
        status_code: res.status_code,
        response_excerpt: res.body_preview.clone(),
    }))
}
