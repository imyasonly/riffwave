//! Pure-Rust SFTP client operations built on `russh` + `russh-sftp`.

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, FileType, OpenFlags};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::error::OpsError;
use crate::models::{HostProfile, RemoteDirEntry, RemoteEntryKind, TransferSummary};
use crate::ssh::SshSession;

const IO_CHUNK_SIZE: usize = 64 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

/// Opens an SFTP subsystem session over an authenticated [`SshSession`].
pub async fn open_sftp_session(ssh: &SshSession) -> Result<SftpSession, OpsError> {
    let channel = {
        let guard = ssh.handle.lock().await;
        guard
            .channel_open_session()
            .await
            .map_err(|e| OpsError::SshChannel(e.to_string()))?
    };

    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| OpsError::Sftp(format!("failed starting sftp subsystem: {e}")))?;

    SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| OpsError::Sftp(format!("SFTP handshake failed: {e}")))
}

/// Converts raw SFTP errors into clearer, user-friendly guidance.
pub fn friendly_sftp_error(err: &OpsError) -> String {
    let msg = err.to_string();
    let lower = msg.to_ascii_lowercase();
    if lower.contains("subsystem") || lower.contains("prohibited") {
        "SFTP 子系统不可用，请检查服务器是否启用了 Subsystem sftp 或当前账户是否有权限。".to_string()
    } else if lower.contains("permission denied") {
        format!("远程权限不足：{msg}")
    } else if lower.contains("no such file") {
        format!("远程路径不存在：{msg}")
    } else {
        msg
    }
}

/// Formats UNIX mode bits (e.g. `0o100644` / `0o040755`) into `drwxr-xr-x` form.
pub fn format_unix_permissions(kind: RemoteEntryKind, mode: Option<u32>) -> String {
    let prefix = match kind {
        RemoteEntryKind::Directory => 'd',
        RemoteEntryKind::File => '-',
        RemoteEntryKind::Symlink => 'l',
        RemoteEntryKind::Other => '?',
    };
    let Some(bits) = mode else {
        return format!("{prefix}---------");
    };
    let rwx = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    let mut out = String::with_capacity(10);
    out.push(prefix);
    for (mask, ch) in rwx {
        out.push(if (bits & mask) != 0 { ch } else { '-' });
    }
    out
}

/// Joins a remote POSIX base directory with a relative segment using `/`.
pub fn join_remote_posix_path(base: &str, child: &str) -> String {
    let base_trimmed = base.trim_end_matches('/');
    let child_trimmed = child.trim_start_matches('/');
    if base_trimmed.is_empty() {
        format!("/{child_trimmed}")
    } else if child_trimmed.is_empty() {
        base_trimmed.to_string()
    } else {
        format!("{base_trimmed}/{child_trimmed}")
    }
}

fn map_file_type(ft: FileType) -> RemoteEntryKind {
    match ft {
        FileType::Dir => RemoteEntryKind::Directory,
        FileType::File => RemoteEntryKind::File,
        FileType::Symlink => RemoteEntryKind::Symlink,
        FileType::Other => RemoteEntryKind::Other,
    }
}

/// Lists remote directory entries using an existing [`SftpSession`], directories first.
pub async fn list_remote_dir_via_session(
    sftp: &SftpSession,
    remote_path: &str,
) -> Result<Vec<RemoteDirEntry>, OpsError> {
    let target = if remote_path.trim().is_empty() {
        "."
    } else {
        remote_path.trim()
    };

    let read_dir = sftp
        .read_dir(target)
        .await
        .map_err(|e| OpsError::Sftp(format!("read_dir '{target}': {e}")))?;

    let mut entries = Vec::new();
    for entry in read_dir {
        let name = entry.file_name();
        let meta = entry.metadata();
        let kind = map_file_type(entry.file_type());
        let permissions = meta.permissions;
        let permissions_display = format_unix_permissions(kind, permissions);
        entries.push(RemoteDirEntry {
            name,
            path: entry.path(),
            kind,
            size_bytes: meta.size.unwrap_or(0),
            permissions,
            permissions_display,
            modified_unix: meta.mtime.map(u64::from),
        });
    }

    entries.sort_by(|a, b| {
        let a_dir = a.kind != RemoteEntryKind::Directory;
        let b_dir = b.kind != RemoteEntryKind::Directory;
        a_dir
            .cmp(&b_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    Ok(entries)
}

/// Lists remote directory contents over SFTP.
pub async fn list_remote_dir(
    host: &HostProfile,
    remote_path: &str,
) -> Result<Vec<RemoteDirEntry>, OpsError> {
    let ssh = SshSession::connect(host).await?;
    let sftp = open_sftp_session(&ssh).await?;
    let res = list_remote_dir_via_session(&sftp, remote_path).await;
    let _ = sftp.close().await;
    let _ = ssh.close().await;
    res
}

/// Creates a remote directory (recursively creating missing parents when `recursive` is true).
pub async fn mkdir_remote_via_session(
    sftp: &SftpSession,
    remote_path: &str,
    recursive: bool,
) -> Result<(), OpsError> {
    let trimmed = remote_path.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return Ok(());
    }

    if !recursive {
        if sftp
            .try_exists(trimmed)
            .await
            .map_err(|e| OpsError::Sftp(format!("stat '{trimmed}': {e}")))?
        {
            return Ok(());
        }
        return sftp
            .create_dir(trimmed)
            .await
            .map_err(|e| OpsError::Sftp(format!("mkdir '{trimmed}': {e}")));
    }

    let is_abs = trimmed.starts_with('/');
    let mut current = if is_abs {
        String::from("/")
    } else {
        String::new()
    };

    for segment in trimmed.split('/').filter(|s| !s.is_empty()) {
        if current.is_empty() || current == "/" {
            current.push_str(segment);
        } else {
            current.push('/');
            current.push_str(segment);
        }

        let exists = sftp
            .try_exists(&current)
            .await
            .map_err(|e| OpsError::Sftp(format!("stat '{current}': {e}")))?;
        if !exists {
            sftp.create_dir(&current)
                .await
                .map_err(|e| OpsError::Sftp(format!("mkdir '{current}': {e}")))?;
        }
    }

    Ok(())
}

/// Creates a remote directory over SFTP.
pub async fn mkdir_remote(
    host: &HostProfile,
    remote_path: &str,
    recursive: bool,
) -> Result<(), OpsError> {
    let ssh = SshSession::connect(host).await?;
    let sftp = open_sftp_session(&ssh).await?;
    let res = mkdir_remote_via_session(&sftp, remote_path, recursive).await;
    let _ = sftp.close().await;
    let _ = ssh.close().await;
    res
}

/// Creates an empty remote file (without truncating if it already exists).
pub async fn touch_remote_file_via_session(
    sftp: &SftpSession,
    remote_path: &str,
) -> Result<(), OpsError> {
    let trimmed = remote_path.trim();
    if trimmed.is_empty() {
        return Err(OpsError::InvalidConfig("remote path cannot be empty".to_string()));
    }
    let mut file = sftp
        .open_with_flags(trimmed, OpenFlags::CREATE | OpenFlags::WRITE)
        .await
        .map_err(|e| OpsError::Sftp(format!("touch '{trimmed}': {e}")))?;
    let _ = file.shutdown().await;
    Ok(())
}

/// Renames or moves a remote file or directory.
pub async fn rename_remote_path_via_session(
    sftp: &SftpSession,
    old_path: &str,
    new_path: &str,
) -> Result<(), OpsError> {
    let from = old_path.trim();
    let to = new_path.trim();
    if from.is_empty() || to.is_empty() {
        return Err(OpsError::InvalidConfig(
            "source and target remote paths cannot be empty".to_string(),
        ));
    }
    if is_dangerous_remote_path(from) || is_dangerous_remote_path(to) {
        return Err(OpsError::InvalidConfig(
            "refusing to rename root-equivalent or traversal path".to_string(),
        ));
    }
    sftp.rename(from, to)
        .await
        .map_err(|e| OpsError::Sftp(format!("rename '{from}' -> '{to}': {e}")))
}

/// Updates UNIX permission bits on a remote file or directory (e.g. `0o644` / `0o755`).
pub async fn chmod_remote_path_via_session(
    sftp: &SftpSession,
    remote_path: &str,
    mode: u32,
) -> Result<(), OpsError> {
    let trimmed = remote_path.trim();
    if trimmed.is_empty() {
        return Err(OpsError::InvalidConfig("remote path cannot be empty".to_string()));
    }
    let attrs = FileAttributes {
        size: None,
        uid: None,
        user: None,
        gid: None,
        group: None,
        permissions: Some(mode & 0o7777),
        atime: None,
        mtime: None,
    };
    sftp.set_metadata(trimmed, attrs)
        .await
        .map_err(|e| OpsError::Sftp(format!("chmod '{trimmed}': {e}")))
}

/// Reads raw bytes from a remote file over SFTP up to `max_bytes`.
///
/// When `allow_truncate` is true and the remote file exceeds `max_bytes`, returns the first
/// `max_bytes` along with `truncated = true` instead of failing.
pub async fn read_remote_bytes_via_session(
    sftp: &SftpSession,
    remote_path: &str,
    max_bytes: usize,
    allow_truncate: bool,
) -> Result<(Vec<u8>, u64, bool), OpsError> {
    let trimmed = remote_path.trim();
    let meta = sftp
        .metadata(trimmed)
        .await
        .map_err(|e| OpsError::Sftp(format!("stat '{trimmed}': {e}")))?;
    if meta.is_dir() {
        return Err(OpsError::InvalidConfig(format!(
            "'{trimmed}' is a directory, not a file"
        )));
    }
    let total_size = meta.size.unwrap_or(0);
    if !allow_truncate && (total_size as usize) > max_bytes {
        return Err(OpsError::InvalidConfig(format!(
            "file is {total_size} bytes, exceeding the {max_bytes}-byte preview limit"
        )));
    }

    let mut file = sftp
        .open(trimmed)
        .await
        .map_err(|e| OpsError::Sftp(format!("open '{trimmed}': {e}")))?;
    let cap = (total_size as usize).min(max_bytes).min(2 * 1024 * 1024);
    let mut data = Vec::with_capacity(cap);
    let mut chunk = vec![0u8; IO_CHUNK_SIZE];
    let mut truncated = false;
    loop {
        let remaining = max_bytes.saturating_sub(data.len());
        if remaining == 0 {
            if (total_size as usize) > data.len() {
                truncated = true;
            }
            break;
        }
        let to_read = remaining.min(chunk.len());
        let n = file
            .read(&mut chunk[..to_read])
            .await
            .map_err(|e| OpsError::Sftp(format!("read '{trimmed}': {e}")))?;
        if n == 0 {
            break;
        }
        data.extend_from_slice(&chunk[..n]);
    }
    let effective_total = total_size.max(data.len() as u64);
    if (data.len() as u64) < effective_total {
        truncated = true;
    }
    Ok((data, effective_total, truncated))
}

/// Reads a bounded UTF-8 text file over SFTP, rejecting binaries and oversized files cleanly.
pub async fn read_remote_text_via_session(
    sftp: &SftpSession,
    remote_path: &str,
    max_bytes: usize,
) -> Result<String, OpsError> {
    let trimmed = remote_path.trim();
    let meta = sftp
        .metadata(trimmed)
        .await
        .map_err(|e| OpsError::Sftp(format!("stat '{trimmed}': {e}")))?;
    if meta.is_dir() {
        return Err(OpsError::InvalidConfig(format!(
            "'{trimmed}' is a directory, not a text file"
        )));
    }
    let size = meta.size.unwrap_or(0) as usize;
    if size > max_bytes {
        return Err(OpsError::InvalidConfig(format!(
            "file is {size} bytes, exceeding the {max_bytes}-byte inline editor limit; download it instead"
        )));
    }

    let mut file = sftp
        .open(trimmed)
        .await
        .map_err(|e| OpsError::Sftp(format!("open '{trimmed}': {e}")))?;
    let mut data = Vec::with_capacity(size.min(1024 * 1024));
    let mut chunk = vec![0u8; IO_CHUNK_SIZE];
    loop {
        let n = file
            .read(&mut chunk)
            .await
            .map_err(|e| OpsError::Sftp(format!("read '{trimmed}': {e}")))?;
        if n == 0 {
            break;
        }
        if data.len() + n > max_bytes {
            return Err(OpsError::InvalidConfig(format!(
                "file exceeded {max_bytes}-byte inline editor limit"
            )));
        }
        data.extend_from_slice(&chunk[..n]);
    }

    let probe_len = data.len().min(8192);
    if data[..probe_len].contains(&0) {
        return Err(OpsError::InvalidConfig(
            "binary file detected; please download it instead of editing inline".to_string(),
        ));
    }
    String::from_utf8(data).map_err(|_| {
        OpsError::InvalidConfig(
            "file is not valid UTF-8 text; please download it to inspect locally".to_string(),
        )
    })
}

/// Writes UTF-8 text content to a remote file over SFTP using atomic stage-and-swap.
///
/// Writes to a sibling temporary file first, preserves original mode bits when the target
/// already exists, and swaps cleanly so a mid-write failure never truncates a live config file.
/// Falls back to direct write only when the parent directory rejects temp-file creation.
pub async fn write_remote_text_via_session(
    sftp: &SftpSession,
    remote_path: &str,
    content: &str,
) -> Result<u64, OpsError> {
    let trimmed = remote_path.trim();
    if trimmed.is_empty() {
        return Err(OpsError::InvalidConfig("remote path cannot be empty".to_string()));
    }
    let bytes = content.as_bytes();
    let existing_meta = sftp.metadata(trimmed).await.ok();
    let existing_mode = existing_meta.as_ref().and_then(|m| m.permissions);

    let (parent, base) = match trimmed.rsplit_once('/') {
        Some((p, b)) if !b.is_empty() => (if p.is_empty() { "/" } else { p }, b),
        _ => (".", trimmed),
    };
    let tmp_name = format!(".{base}.rwtmp.{}", uuid::Uuid::new_v4());
    let tmp_path = if parent == "/" {
        format!("/{tmp_name}")
    } else if parent == "." {
        tmp_name.clone()
    } else {
        format!("{parent}/{tmp_name}")
    };

    let stage_open = sftp
        .open_with_flags(
            &tmp_path,
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
        )
        .await;

    let mut stage = match stage_open {
        Ok(f) => f,
        Err(_) if existing_meta.is_some() => {
            // Read-only parent directory where the existing file itself is writable: direct fallback.
            let mut file = sftp
                .open_with_flags(
                    trimmed,
                    OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
                )
                .await
                .map_err(|e| OpsError::Sftp(format!("open '{trimmed}': {e}")))?;
            file.write_all(bytes)
                .await
                .map_err(|e| OpsError::Sftp(format!("write '{trimmed}': {e}")))?;
            file.flush()
                .await
                .map_err(|e| OpsError::Sftp(format!("flush '{trimmed}': {e}")))?;
            let _ = file.shutdown().await;
            return Ok(bytes.len() as u64);
        }
        Err(e) => {
            return Err(OpsError::Sftp(format!(
                "failed to stage temporary file '{tmp_path}': {e}"
            )));
        }
    };

    let write_res: Result<(), OpsError> = async {
        stage
            .write_all(bytes)
            .await
            .map_err(|e| OpsError::Sftp(format!("write '{tmp_path}': {e}")))?;
        stage
            .flush()
            .await
            .map_err(|e| OpsError::Sftp(format!("flush '{tmp_path}': {e}")))?;
        let _ = stage.shutdown().await;
        Ok(())
    }
    .await;

    if let Err(err) = write_res {
        let _ = sftp.remove_file(&tmp_path).await;
        return Err(err);
    }

    if let Some(mode) = existing_mode {
        let _ = chmod_remote_path_via_session(sftp, &tmp_path, mode).await;
    }

    // Attempt direct rename first (succeeds on new files and servers with POSIX rename).
    if sftp.rename(&tmp_path, trimmed).await.is_ok() {
        return Ok(bytes.len() as u64);
    }

    if existing_meta.is_some() {
        // Classic OpenSSH SFTP v3 refuses overwriting an existing file on rename.
        // Move old aside, swap temp into place, and roll back if swapping fails.
        let backup_name = format!(".{base}.rwold.{}", uuid::Uuid::new_v4());
        let old_path = if parent == "/" {
            format!("/{backup_name}")
        } else if parent == "." {
            backup_name
        } else {
            format!("{parent}/{backup_name}")
        };
        if sftp.rename(trimmed, &old_path).await.is_ok() {
            match sftp.rename(&tmp_path, trimmed).await {
                Ok(()) => {
                    let _ = sftp.remove_file(&old_path).await;
                    return Ok(bytes.len() as u64);
                }
                Err(swap_err) => {
                    let _ = sftp.rename(&old_path, trimmed).await;
                    let _ = sftp.remove_file(&tmp_path).await;
                    return Err(OpsError::Sftp(format!(
                        "atomic swap failed for '{trimmed}' (rolled back): {swap_err}"
                    )));
                }
            }
        }
    }

    let _ = sftp.remove_file(&tmp_path).await;
    Err(OpsError::Sftp(format!(
        "failed to move staged file '{tmp_path}' into '{trimmed}'"
    )))
}

/// Uploads a single local file with live throttled progress callbacks and cancellation support.
pub async fn upload_file_with_progress<F>(
    sftp: &SftpSession,
    local_path: &Path,
    remote_path: &str,
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> Result<TransferSummary, OpsError>
where
    F: FnMut(u64, u64, u64),
{
    let started = Instant::now();
    let total_bytes = tokio::fs::metadata(local_path).await?.len();
    let mut local = tokio::fs::File::open(local_path).await?;
    let mut remote = sftp
        .open_with_flags(
            remote_path,
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
        )
        .await
        .map_err(|e| OpsError::Sftp(format!("open remote '{remote_path}': {e}")))?;

    let mut buf = vec![0u8; IO_CHUNK_SIZE];
    let mut done: u64 = 0;
    let mut last_emit = Instant::now();
    on_progress(0, total_bytes, 0);

    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = remote.shutdown().await;
            drop(remote);
            let _ = sftp.remove_file(remote_path).await;
            return Err(OpsError::Sftp("transfer cancelled by user".to_string()));
        }
        let n = local.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        remote
            .write_all(&buf[..n])
            .await
            .map_err(|e| OpsError::Sftp(format!("write remote '{remote_path}': {e}")))?;
        done += n as u64;
        if last_emit.elapsed() >= PROGRESS_INTERVAL {
            let secs = started.elapsed().as_secs_f64().max(0.001);
            on_progress(done, total_bytes, (done as f64 / secs) as u64);
            last_emit = Instant::now();
        }
    }

    remote
        .flush()
        .await
        .map_err(|e| OpsError::Sftp(format!("flush remote '{remote_path}': {e}")))?;
    let _ = remote.shutdown().await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let speed = (done as f64 / (elapsed_ms.max(1) as f64 / 1000.0)) as u64;
    on_progress(done, total_bytes.max(done), speed);

    Ok(TransferSummary {
        local_path: local_path.to_string_lossy().into_owned(),
        remote_path: remote_path.to_string(),
        bytes_transferred: done,
        duration_ms: elapsed_ms,
    })
}

/// Uploads a single local file to `remote_path` using an existing [`SftpSession`].
pub async fn upload_file_via_session(
    sftp: &SftpSession,
    local_path: &Path,
    remote_path: &str,
) -> Result<TransferSummary, OpsError> {
    upload_file_with_progress(
        sftp,
        local_path,
        remote_path,
        Arc::new(AtomicBool::new(false)),
        |_, _, _| {},
    )
    .await
}

/// Uploads a local file to `remote_path` over SFTP.
pub async fn upload_file(
    host: &HostProfile,
    local_path: &Path,
    remote_path: &str,
) -> Result<TransferSummary, OpsError> {
    let ssh = SshSession::connect(host).await?;
    let sftp = open_sftp_session(&ssh).await?;
    let res = upload_file_via_session(&sftp, local_path, remote_path).await;
    let _ = sftp.close().await;
    let _ = ssh.close().await;
    res
}

/// Downloads a remote file with live throttled progress callbacks and cancellation support.
pub async fn download_file_with_progress<F>(
    sftp: &SftpSession,
    remote_path: &str,
    local_path: &Path,
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> Result<TransferSummary, OpsError>
where
    F: FnMut(u64, u64, u64),
{
    let started = Instant::now();
    if let Some(parent) = local_path.parent() {
        if !parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(parent).await?;
        }
    }

    let total_bytes = sftp
        .metadata(remote_path)
        .await
        .ok()
        .and_then(|m| m.size)
        .unwrap_or(0);

    let mut remote = sftp
        .open(remote_path)
        .await
        .map_err(|e| OpsError::Sftp(format!("open remote '{remote_path}': {e}")))?;
    let mut local = tokio::fs::File::create(local_path).await?;

    let mut buf = vec![0u8; IO_CHUNK_SIZE];
    let mut done: u64 = 0;
    let mut last_emit = Instant::now();
    on_progress(0, total_bytes, 0);

    loop {
        if cancel.load(Ordering::Relaxed) {
            drop(local);
            let _ = tokio::fs::remove_file(local_path).await;
            return Err(OpsError::Sftp("transfer cancelled by user".to_string()));
        }
        let n = remote
            .read(&mut buf)
            .await
            .map_err(|e| OpsError::Sftp(format!("read remote '{remote_path}': {e}")))?;
        if n == 0 {
            break;
        }
        local.write_all(&buf[..n]).await?;
        done += n as u64;
        if last_emit.elapsed() >= PROGRESS_INTERVAL {
            let secs = started.elapsed().as_secs_f64().max(0.001);
            on_progress(done, total_bytes.max(done), (done as f64 / secs) as u64);
            last_emit = Instant::now();
        }
    }

    local.flush().await?;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let speed = (done as f64 / (elapsed_ms.max(1) as f64 / 1000.0)) as u64;
    on_progress(done, total_bytes.max(done), speed);

    Ok(TransferSummary {
        local_path: local_path.to_string_lossy().into_owned(),
        remote_path: remote_path.to_string(),
        bytes_transferred: done,
        duration_ms: elapsed_ms,
    })
}

/// Downloads a remote file to `local_path` using an existing [`SftpSession`].
pub async fn download_file_via_session(
    sftp: &SftpSession,
    remote_path: &str,
    local_path: &Path,
) -> Result<TransferSummary, OpsError> {
    download_file_with_progress(
        sftp,
        remote_path,
        local_path,
        Arc::new(AtomicBool::new(false)),
        |_, _, _| {},
    )
    .await
}

/// Downloads a remote file to `local_path` over SFTP.
pub async fn download_file(
    host: &HostProfile,
    remote_path: &str,
    local_path: &Path,
) -> Result<TransferSummary, OpsError> {
    let ssh = SshSession::connect(host).await?;
    let sftp = open_sftp_session(&ssh).await?;
    let res = download_file_via_session(&sftp, remote_path, local_path).await;
    let _ = sftp.close().await;
    let _ = ssh.close().await;
    res
}

/// Validates that a remote POSIX path is neither empty, root-equivalent (`///`, `/.`),
/// nor contains `.`/`..` traversal segments.
pub(crate) fn is_dangerous_remote_path(remote_path: &str) -> bool {
    let trimmed = remote_path.trim();
    if trimmed.is_empty() || trimmed.trim_matches('/').is_empty() {
        return true;
    }
    let segments: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return true;
    }
    if segments.contains(&"..") {
        return true;
    }
    if segments.iter().all(|&seg| seg == ".") {
        return true;
    }
    false
}

/// Removes a remote file or directory (iteratively descending subdirectories if `recursive` is true).
pub async fn remove_remote_path_via_session(
    sftp: &SftpSession,
    remote_path: &str,
    recursive: bool,
) -> Result<(), OpsError> {
    let trimmed = remote_path.trim();
    if is_dangerous_remote_path(trimmed) {
        return Err(OpsError::InvalidConfig(format!(
            "refusing to delete empty, root-equivalent, or traversal remote path '{remote_path}'"
        )));
    }

    let meta = sftp
        .symlink_metadata(trimmed)
        .await
        .map_err(|e| OpsError::Sftp(format!("lstat '{trimmed}': {e}")))?;

    if !meta.is_dir() {
        return sftp
            .remove_file(trimmed)
            .await
            .map_err(|e| OpsError::Sftp(format!("remove file '{trimmed}': {e}")));
    }

    if !recursive {
        return sftp
            .remove_dir(trimmed)
            .await
            .map_err(|e| OpsError::Sftp(format!("remove dir '{trimmed}': {e}")));
    }

    let mut stack: Vec<(String, bool)> = vec![(trimmed.to_string(), false)];
    while let Some((dir_path, children_visited)) = stack.pop() {
        if children_visited {
            sftp.remove_dir(&dir_path)
                .await
                .map_err(|e| OpsError::Sftp(format!("rmdir '{dir_path}': {e}")))?;
            continue;
        }
        let entries = list_remote_dir_via_session(sftp, &dir_path).await?;
        stack.push((dir_path, true));
        for entry in entries {
            if entry.kind == RemoteEntryKind::Directory {
                stack.push((entry.path, false));
            } else {
                sftp.remove_file(&entry.path)
                    .await
                    .map_err(|e| OpsError::Sftp(format!("remove file '{}': {e}", entry.path)))?;
            }
        }
    }

    Ok(())
}

/// Removes a remote file or directory over SFTP.
pub async fn remove_remote_path(
    host: &HostProfile,
    remote_path: &str,
    recursive: bool,
) -> Result<(), OpsError> {
    if is_dangerous_remote_path(remote_path) {
        return Err(OpsError::InvalidConfig(format!(
            "refusing to delete empty, root-equivalent, or traversal remote path '{remote_path}'"
        )));
    }
    let ssh = SshSession::connect(host).await?;
    let sftp = open_sftp_session(&ssh).await?;
    let res = remove_remote_path_via_session(&sftp, remote_path, recursive).await;
    let _ = sftp.close().await;
    let _ = ssh.close().await;
    res
}

/// Recursively uploads a local file or directory tree into `remote_dir` via an open SFTP session.
pub async fn upload_directory_via_session(
    sftp: &SftpSession,
    local_root: &Path,
    remote_dir: &str,
) -> Result<(usize, u64), OpsError> {
    if !local_root.exists() {
        return Err(OpsError::InvalidConfig(format!(
            "local deploy path does not exist: {}",
            local_root.display()
        )));
    }

    mkdir_remote_via_session(sftp, remote_dir, true).await?;

    if local_root.is_file() {
        let file_name = local_root
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| {
                OpsError::InvalidConfig(format!(
                    "invalid local file name: {}",
                    local_root.display()
                ))
            })?;
        let remote_file = join_remote_posix_path(remote_dir, file_name);
        let summary = upload_file_via_session(sftp, local_root, &remote_file).await?;
        return Ok((1, summary.bytes_transferred));
    }

    let mut files_uploaded = 0usize;
    let mut bytes_uploaded = 0u64;
    let mut stack = vec![(local_root.to_path_buf(), remote_dir.to_string())];

    while let Some((cur_local, cur_remote)) = stack.pop() {
        mkdir_remote_via_session(sftp, &cur_remote, true).await?;
        let mut entries: Vec<_> = fs::read_dir(&cur_local)?
            .filter_map(Result::ok)
            .collect();
        entries.sort_by_key(|e| e.file_name());

        for entry in entries {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let target_remote = join_remote_posix_path(&cur_remote, &name);
            let ft = entry.file_type()?;
            if ft.is_dir() {
                stack.push((path, target_remote));
            } else if ft.is_file() {
                let summary = upload_file_via_session(sftp, &path, &target_remote).await?;
                files_uploaded += 1;
                bytes_uploaded += summary.bytes_transferred;
            }
        }
    }

    Ok((files_uploaded, bytes_uploaded))
}
