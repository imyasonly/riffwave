//! One-Click Deploy Recipe validation, execution planning, and runner.

use std::path::PathBuf;
use std::time::Instant;

use chrono::Utc;
use tokio::process::Command;

use crate::error::OpsError;
use crate::models::{
    DeployPlan, DeployRecipe, DeployRunReport, DeployStepKind, DeployStepPlan, DeployStepResult,
    HostProfile, StepStatus,
};
use crate::sftp::{
    is_dangerous_remote_path, mkdir_remote_via_session, open_sftp_session,
    upload_directory_via_session,
};
use crate::ssh::SshSession;

/// Validates a [`DeployRecipe`] against its target [`HostProfile`].
pub fn validate_recipe(recipe: &DeployRecipe, host: &HostProfile) -> Result<(), OpsError> {
    if recipe.name.trim().is_empty() {
        return Err(OpsError::InvalidConfig(
            "deploy recipe name cannot be empty".to_string(),
        ));
    }
    if recipe.host_id != host.id {
        return Err(OpsError::InvalidConfig(format!(
            "recipe '{}' targets host_id '{}', but host profile has id '{}'",
            recipe.name, recipe.host_id, host.id
        )));
    }
    if recipe.local_dist_dir.trim().is_empty() {
        return Err(OpsError::InvalidConfig(
            "local_dist_dir cannot be empty".to_string(),
        ));
    }
    let remote = recipe.remote_target_dir.trim();
    if !remote.starts_with('/') || is_dangerous_remote_path(remote) {
        return Err(OpsError::InvalidConfig(format!(
            "remote_target_dir '{}' must be a safe non-root absolute POSIX path without '..' segments (e.g. /srv/app)",
            recipe.remote_target_dir
        )));
    }
    Ok(())
}

/// Builds a deterministic, inspectable [`DeployPlan`] before touching local/remote systems.
pub fn build_deploy_plan(
    recipe: &DeployRecipe,
    host: &HostProfile,
) -> Result<DeployPlan, OpsError> {
    validate_recipe(recipe, host)?;

    let mut steps = Vec::new();
    let mut order = 1usize;

    if let Some(build_cmd) = recipe
        .local_build_cmd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        steps.push(DeployStepPlan {
            order,
            kind: DeployStepKind::LocalBuild,
            title: "Run local build".to_string(),
            detail: build_cmd.to_string(),
        });
        order += 1;
    }

    if let Some(pre_cmd) = recipe
        .pre_deploy_cmd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        steps.push(DeployStepPlan {
            order,
            kind: DeployStepKind::PreDeployHook,
            title: "Run remote pre-deploy hook".to_string(),
            detail: pre_cmd.to_string(),
        });
        order += 1;
    }

    steps.push(DeployStepPlan {
        order,
        kind: DeployStepKind::PrepareRemoteDir,
        title: "Ensure remote target directory".to_string(),
        detail: recipe.remote_target_dir.trim().to_string(),
    });
    order += 1;

    steps.push(DeployStepPlan {
        order,
        kind: DeployStepKind::SftpSync,
        title: "Upload artifacts via SFTP".to_string(),
        detail: format!(
            "{} -> {}@{}:{}",
            recipe.local_dist_dir.trim(),
            host.username,
            host.address,
            recipe.remote_target_dir.trim()
        ),
    });
    order += 1;

    if let Some(reload_cmd) = recipe
        .remote_reload_cmd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        steps.push(DeployStepPlan {
            order,
            kind: DeployStepKind::RemoteReload,
            title: "Reload remote service".to_string(),
            detail: reload_cmd.to_string(),
        });
        order += 1;
    }

    if let Some(health_cmd) = recipe
        .health_check_cmd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        steps.push(DeployStepPlan {
            order,
            kind: DeployStepKind::HealthCheck,
            title: "Run remote health check".to_string(),
            detail: health_cmd.to_string(),
        });
    }

    Ok(DeployPlan {
        recipe_id: recipe.id.clone(),
        recipe_name: recipe.name.clone(),
        host_id: host.id.clone(),
        host_label: host.label.clone(),
        steps,
    })
}

/// Runs a local shell command cross-platform (`cmd /C` with `CREATE_NO_WINDOW` on Windows, `sh -c` on Unix).
pub async fn run_local_command(
    command: &str,
    workdir: Option<&PathBuf>,
) -> Result<(i32, String, String, u64), OpsError> {
    let started = Instant::now();
    #[cfg(windows)]
    let mut cmd = {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = Command::new("cmd");
        c.args(["/C", command]);
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };

    if let Some(dir) = workdir {
        cmd.current_dir(dir);
    }

    let output = cmd.output().await?;
    let duration_ms = started.elapsed().as_millis() as u64;
    let code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok((code, stdout, stderr, duration_ms))
}

fn resolve_local_dist_path(recipe: &DeployRecipe) -> PathBuf {
    let dist = PathBuf::from(recipe.local_dist_dir.trim());
    if dist.is_absolute() {
        return dist;
    }
    if let Some(workdir) = recipe
        .local_workdir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        PathBuf::from(workdir).join(dist)
    } else {
        dist
    }
}

/// Executes a one-click [`DeployRecipe`] end-to-end against `host`.
///
/// Step failures (such as a non-zero local build or remote reload exit status)
/// are captured cleanly inside [`DeployRunReport`] with `succeeded = false` and
/// remaining steps marked `Skipped`, so the UI can render step logs and hand off
/// failures directly to AI via [`crate::deploy_failure_to_diagnostic`].
pub async fn execute_deploy_recipe(
    recipe: &DeployRecipe,
    host: &HostProfile,
) -> Result<DeployRunReport, OpsError> {
    let plan = build_deploy_plan(recipe, host)?;
    let started_at = Utc::now();
    let total_timer = Instant::now();

    let mut results: Vec<DeployStepResult> = Vec::with_capacity(plan.steps.len());
    let mut files_uploaded = 0usize;
    let mut bytes_uploaded = 0u64;
    let mut failed = false;

    let workdir = recipe
        .local_workdir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let mut ssh_session: Option<SshSession> = None;

    for step in &plan.steps {
        if failed {
            results.push(DeployStepResult {
                order: step.order,
                kind: step.kind,
                title: step.title.clone(),
                status: StepStatus::Skipped,
                duration_ms: 0,
                stdout: String::new(),
                stderr: String::new(),
                message: Some("Skipped due to earlier step failure".to_string()),
            });
            continue;
        }

        match step.kind {
            DeployStepKind::LocalBuild => {
                match run_local_command(&step.detail, workdir.as_ref()).await {
                    Ok((code, stdout, stderr, duration_ms)) => {
                        let ok = code == 0;
                        if !ok {
                            failed = true;
                        }
                        results.push(DeployStepResult {
                            order: step.order,
                            kind: step.kind,
                            title: step.title.clone(),
                            status: if ok {
                                StepStatus::Succeeded
                            } else {
                                StepStatus::Failed
                            },
                            duration_ms,
                            stdout,
                            stderr,
                            message: Some(format!("Exited with code {code}")),
                        });
                    }
                    Err(err) => {
                        failed = true;
                        results.push(DeployStepResult {
                            order: step.order,
                            kind: step.kind,
                            title: step.title.clone(),
                            status: StepStatus::Failed,
                            duration_ms: 0,
                            stdout: String::new(),
                            stderr: err.to_string(),
                            message: Some("Failed to spawn local build command".to_string()),
                        });
                    }
                }
            }
            DeployStepKind::PreDeployHook
            | DeployStepKind::RemoteReload
            | DeployStepKind::HealthCheck => {
                if ssh_session.is_none() {
                    match SshSession::connect(host).await {
                        Ok(s) => ssh_session = Some(s),
                        Err(err) => {
                            failed = true;
                            results.push(DeployStepResult {
                                order: step.order,
                                kind: step.kind,
                                title: step.title.clone(),
                                status: StepStatus::Failed,
                                duration_ms: 0,
                                stdout: String::new(),
                                stderr: err.to_string(),
                                message: Some("SSH connection failed".to_string()),
                            });
                            continue;
                        }
                    }
                }
                let Some(session) = ssh_session.as_ref() else {
                    continue;
                };
                match session.exec(&step.detail, Some(120)).await {
                    Ok(out) => {
                        let ok = out.exit_code == 0;
                        if !ok {
                            failed = true;
                        }
                        results.push(DeployStepResult {
                            order: step.order,
                            kind: step.kind,
                            title: step.title.clone(),
                            status: if ok {
                                StepStatus::Succeeded
                            } else {
                                StepStatus::Failed
                            },
                            duration_ms: out.duration_ms,
                            stdout: out.stdout,
                            stderr: out.stderr,
                            message: Some(format!("Remote exit code {}", out.exit_code)),
                        });
                    }
                    Err(err) => {
                        failed = true;
                        results.push(DeployStepResult {
                            order: step.order,
                            kind: step.kind,
                            title: step.title.clone(),
                            status: StepStatus::Failed,
                            duration_ms: 0,
                            stdout: String::new(),
                            stderr: err.to_string(),
                            message: Some("Remote command failed".to_string()),
                        });
                    }
                }
            }
            DeployStepKind::PrepareRemoteDir => {
                let step_timer = Instant::now();
                if ssh_session.is_none() {
                    match SshSession::connect(host).await {
                        Ok(s) => ssh_session = Some(s),
                        Err(err) => {
                            failed = true;
                            results.push(DeployStepResult {
                                order: step.order,
                                kind: step.kind,
                                title: step.title.clone(),
                                status: StepStatus::Failed,
                                duration_ms: step_timer.elapsed().as_millis() as u64,
                                stdout: String::new(),
                                stderr: err.to_string(),
                                message: Some("SSH connection failed".to_string()),
                            });
                            continue;
                        }
                    }
                }
                let Some(session) = ssh_session.as_ref() else {
                    continue;
                };
                let outcome = async {
                    let sftp = open_sftp_session(session).await?;
                    let res = mkdir_remote_via_session(&sftp, recipe.remote_target_dir.trim(), true).await;
                    let _ = sftp.close().await;
                    res
                }
                .await;
                let elapsed = step_timer.elapsed().as_millis() as u64;
                match outcome {
                    Ok(()) => results.push(DeployStepResult {
                        order: step.order,
                        kind: step.kind,
                        title: step.title.clone(),
                        status: StepStatus::Succeeded,
                        duration_ms: elapsed,
                        stdout: String::new(),
                        stderr: String::new(),
                        message: Some(format!("Verified {}", recipe.remote_target_dir.trim())),
                    }),
                    Err(err) => {
                        failed = true;
                        results.push(DeployStepResult {
                            order: step.order,
                            kind: step.kind,
                            title: step.title.clone(),
                            status: StepStatus::Failed,
                            duration_ms: elapsed,
                            stdout: String::new(),
                            stderr: err.to_string(),
                            message: Some("Failed preparing remote directory".to_string()),
                        });
                    }
                }
            }
            DeployStepKind::SftpSync => {
                let step_timer = Instant::now();
                let local_dist = resolve_local_dist_path(recipe);
                if !local_dist.exists() {
                    failed = true;
                    results.push(DeployStepResult {
                        order: step.order,
                        kind: step.kind,
                        title: step.title.clone(),
                        status: StepStatus::Failed,
                        duration_ms: step_timer.elapsed().as_millis() as u64,
                        stdout: String::new(),
                        stderr: format!(
                            "local artifact path does not exist: {}",
                            local_dist.display()
                        ),
                        message: Some("Missing local dist path".to_string()),
                    });
                    continue;
                }

                if ssh_session.is_none() {
                    match SshSession::connect(host).await {
                        Ok(s) => ssh_session = Some(s),
                        Err(err) => {
                            failed = true;
                            results.push(DeployStepResult {
                                order: step.order,
                                kind: step.kind,
                                title: step.title.clone(),
                                status: StepStatus::Failed,
                                duration_ms: step_timer.elapsed().as_millis() as u64,
                                stdout: String::new(),
                                stderr: err.to_string(),
                                message: Some("SSH connection failed".to_string()),
                            });
                            continue;
                        }
                    }
                }
                let Some(session) = ssh_session.as_ref() else {
                    continue;
                };
                let outcome = async {
                    let sftp = open_sftp_session(session).await?;
                    let res = upload_directory_via_session(
                        &sftp,
                        &local_dist,
                        recipe.remote_target_dir.trim(),
                    )
                    .await;
                    let _ = sftp.close().await;
                    res
                }
                .await;
                let elapsed = step_timer.elapsed().as_millis() as u64;
                match outcome {
                    Ok((count, bytes)) => {
                        files_uploaded = count;
                        bytes_uploaded = bytes;
                        results.push(DeployStepResult {
                            order: step.order,
                            kind: step.kind,
                            title: step.title.clone(),
                            status: StepStatus::Succeeded,
                            duration_ms: elapsed,
                            stdout: format!("Uploaded {count} file(s), {bytes} bytes"),
                            stderr: String::new(),
                            message: Some(format!("{count} file(s) synced")),
                        });
                    }
                    Err(err) => {
                        failed = true;
                        results.push(DeployStepResult {
                            order: step.order,
                            kind: step.kind,
                            title: step.title.clone(),
                            status: StepStatus::Failed,
                            duration_ms: elapsed,
                            stdout: String::new(),
                            stderr: err.to_string(),
                            message: Some("SFTP upload failed".to_string()),
                        });
                    }
                }
            }
        }
    }

    if let Some(session) = ssh_session {
        let _ = session.close().await;
    }

    Ok(DeployRunReport {
        recipe_id: recipe.id.clone(),
        recipe_name: recipe.name.clone(),
        host_id: host.id.clone(),
        succeeded: !failed,
        total_duration_ms: total_timer.elapsed().as_millis() as u64,
        files_uploaded,
        bytes_uploaded,
        steps: results,
        started_at,
        finished_at: Utc::now(),
    })
}
