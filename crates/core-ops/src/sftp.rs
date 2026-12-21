//! Pure-Rust SFTP client operations built on `russh` + `russh-sftp`.

use std::fs;
use std::path::Path;
use std::time::Instant;

use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileType, OpenFlags};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::error::OpsError;
use crate::models::{HostProfile, RemoteDirEntry, RemoteEntryKind, TransferSummary};
use crate::ssh::SshSession;

const IO_CHUNK_SIZE: usize = 64 * 1024;

/// Opens an SFTP subsystem session over an authenticated [`SshSession`].
pub async fn open_sftp_session(ssh: &SshSession) -> Result<SftpSession, OpsError> {
    let channel = ssh
        .handle
        .channel_open_session()
        .await
        .map_err(|e| OpsError::SshChannel(e.to_string()))?;

    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| OpsError::Sftp(format!("failed starting sftp subsystem: {e}")))?;

    SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| OpsError::Sftp(format!("SFTP handshake failed: {e}")))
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

/// Uploads a single local file to `remote_path` using an existing [`SftpSession`].
pub async fn upload_file_via_session(
    sftp: &SftpSession,
    local_path: &Path,
    remote_path: &str,
) -> Result<TransferSummary, OpsError> {
    let started = Instant::now();
    let mut local = tokio::fs::File::open(local_path).await?;
    let mut remote = sftp
        .open_with_flags(
            remote_path,
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
        )
        .await
        .map_err(|e| OpsError::Sftp(format!("open remote '{remote_path}': {e}")))?;

    let mut buf = vec![0u8; IO_CHUNK_SIZE];
    let mut total: u64 = 0;

    loop {
        let n = local.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        remote
            .write_all(&buf[..n])
            .await
            .map_err(|e| OpsError::Sftp(format!("write remote '{remote_path}': {e}")))?;
        total += n as u64;
    }

    remote
        .flush()
        .await
        .map_err(|e| OpsError::Sftp(format!("flush remote '{remote_path}': {e}")))?;
    let _ = remote.shutdown().await;

    Ok(TransferSummary {
        local_path: local_path.to_string_lossy().into_owned(),
        remote_path: remote_path.to_string(),
        bytes_transferred: total,
        duration_ms: started.elapsed().as_millis() as u64,
    })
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

/// Downloads a remote file to `local_path` using an existing [`SftpSession`].
pub async fn download_file_via_session(
    sftp: &SftpSession,
    remote_path: &str,
    local_path: &Path,
) -> Result<TransferSummary, OpsError> {
    let started = Instant::now();
    if let Some(parent) = local_path.parent() {
        if !parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(parent).await?;
        }
    }

    let mut remote = sftp
        .open(remote_path)
        .await
        .map_err(|e| OpsError::Sftp(format!("open remote '{remote_path}': {e}")))?;
    let mut local = tokio::fs::File::create(local_path).await?;

    let mut buf = vec![0u8; IO_CHUNK_SIZE];
    let mut total: u64 = 0;

    loop {
        let n = remote
            .read(&mut buf)
            .await
            .map_err(|e| OpsError::Sftp(format!("read remote '{remote_path}': {e}")))?;
        if n == 0 {
            break;
        }
        local.write_all(&buf[..n]).await?;
        total += n as u64;
    }

    local.flush().await?;

    Ok(TransferSummary {
        local_path: local_path.to_string_lossy().into_owned(),
        remote_path: remote_path.to_string(),
        bytes_transferred: total,
        duration_ms: started.elapsed().as_millis() as u64,
    })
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

    // Iterative post-order traversal avoids boxed async recursion while keeping safe Rust.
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
///
/// Returns `(files_uploaded, total_bytes_uploaded)`.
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
