//! Bridge helpers converting remote server error logs and failed deployments into
//! [`core_bridge::DiagnosticContext`] payloads for AI triage.

use core_bridge::{DiagnosticContext, OpsLogErrorContext};

use crate::models::{DeployRunReport, HostProfile, StepStatus};

const MAX_LOG_EXCERPT_CHARS: usize = 6000;

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}\n... [truncated]")
    } else {
        prefix
    }
}

/// Converts a highlighted red-line server log excerpt into a [`DiagnosticContext::OpsLogError`]
/// ready to send directly into `core-harness` / AI Studio.
pub fn log_error_to_diagnostic(
    host: &HostProfile,
    service: &str,
    excerpt: &str,
) -> DiagnosticContext {
    log_error_to_diagnostic_by_label(&host.label, service, excerpt)
}

/// Label-only variant for Tauri IPC callers that already hold `host_label`.
pub fn log_error_to_diagnostic_by_label(
    host_label: &str,
    service: &str,
    excerpt: &str,
) -> DiagnosticContext {
    let clean_host = if host_label.trim().is_empty() {
        "unknown-server".to_string()
    } else {
        host_label.trim().to_string()
    };
    let clean_service = if service.trim().is_empty() {
        "system".to_string()
    } else {
        service.trim().to_string()
    };
    let clean_excerpt = if excerpt.trim().is_empty() {
        "(empty log excerpt)".to_string()
    } else {
        truncate_chars(excerpt.trim(), MAX_LOG_EXCERPT_CHARS)
    };

    DiagnosticContext::OpsLogError(OpsLogErrorContext {
        host_label: clean_host,
        service_name: clean_service,
        log_excerpt: clean_excerpt,
    })
}

/// Converts a failed [`DeployRunReport`] into a [`DiagnosticContext::OpsLogError`].
///
/// Returns `None` if the deployment succeeded.
pub fn deploy_failure_to_diagnostic(
    host: &HostProfile,
    report: &DeployRunReport,
) -> Option<DiagnosticContext> {
    if report.succeeded {
        return None;
    }

    let failed_step = report
        .steps
        .iter()
        .find(|s| s.status == StepStatus::Failed);

    let excerpt = match failed_step {
        Some(step) => {
            let mut parts = vec![format!(
                "Deploy recipe '{}' failed at step {} ({}): {}",
                report.recipe_name,
                step.order,
                step.title,
                step.message.as_deref().unwrap_or("failed")
            )];
            if !step.stderr.trim().is_empty() {
                parts.push(format!("STDERR:\n{}", step.stderr.trim()));
            }
            if !step.stdout.trim().is_empty() {
                parts.push(format!("STDOUT:\n{}", step.stdout.trim()));
            }
            parts.join("\n\n")
        }
        None => format!("Deploy recipe '{}' failed", report.recipe_name),
    };

    Some(log_error_to_diagnostic(
        host,
        &format!("deploy:{}", report.recipe_name),
        &excerpt,
    ))
}
