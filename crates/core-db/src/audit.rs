//! SHA-256 hash-chained operation audit log for database actions with secret redaction.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::OnceLock;

use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::DbError;

pub const AUDIT_GENESIS_HASH: &str =
    "0000000000000000000000000000000000000000000000000000000000000000";
const MAX_SUMMARY_CHARS: usize = 4096;
const MAX_DETAIL_CHARS: usize = 1024;
const REDACT_MASK: &str = "******";

/// Persisted tamper-evident database audit record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbAuditEntry {
    pub v: u32,
    pub seq: u64,
    pub ts: String,
    pub action: String,
    #[serde(default)]
    pub connection_id: Option<String>,
    #[serde(default)]
    pub connection_name: Option<String>,
    #[serde(default)]
    pub engine: Option<String>,
    pub summary: String,
    pub ok: bool,
    #[serde(default)]
    pub detail: Option<String>,
    pub duration_ms: u64,
    pub prev: String,
    pub hash: String,
}

#[derive(Debug, Clone)]
pub struct NewDbAuditRecord<'a> {
    pub action: &'a str,
    pub connection_id: Option<&'a str>,
    pub connection_name: Option<&'a str>,
    pub engine: Option<&'a str>,
    pub summary: &'a str,
    pub ok: bool,
    pub detail: Option<&'a str>,
    pub duration_ms: u64,
    pub known_secrets: &'a [&'a str],
}

#[derive(Debug, Clone, Default)]
pub struct DbAuditQueryFilter {
    pub connection_id: Option<String>,
    pub action: Option<String>,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbAuditQueryResult {
    pub entries: Vec<DbAuditEntry>,
    pub chain_valid: bool,
    pub total_records: u64,
    #[serde(default)]
    pub broken_at_seq: Option<u64>,
}

fn redaction_rules() -> &'static [(Regex, &'static str)] {
    static RULES: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            (
                Regex::new(
                    r#"(?i)(\b[A-Za-z0-9_.-]*(?:passw(?:or)?d|passwd|pwd|token|secret|api[_-]?key|access[_-]?key)[A-Za-z0-9_.-]*)(\s*[=:]\s*|\s+)("[^"]*"|'[^']*'|\S+)"#,
                )
                .expect("credential regex"),
                "${1}${2}******",
            ),
            (
                Regex::new(r"(?i)\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]+").expect("auth regex"),
                "${1}${2}******",
            ),
            (
                Regex::new(r"(://[^/\s:@]+:)[^@\s/]+@").expect("url credential regex"),
                "${1}******@",
            ),
        ]
    })
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text.to_string(),
    }
}

pub fn redact_audit_text(text: &str, known_secrets: &[&str]) -> String {
    let mut out = text.to_string();
    for secret in known_secrets.iter().filter(|s| s.chars().count() >= 4) {
        out = out.replace(secret, REDACT_MASK);
    }
    for (rule, replacement) in redaction_rules() {
        out = rule.replace_all(&out, *replacement).into_owned();
    }
    truncate_chars(&out, MAX_SUMMARY_CHARS)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UnhashedPayload<'a> {
    v: u32,
    seq: u64,
    ts: &'a str,
    action: &'a str,
    connection_id: &'a Option<String>,
    connection_name: &'a Option<String>,
    engine: &'a Option<String>,
    summary: &'a str,
    ok: bool,
    detail: &'a Option<String>,
    duration_ms: u64,
    prev: &'a str,
}

fn compute_entry_hash(entry: &DbAuditEntry) -> String {
    let payload = UnhashedPayload {
        v: entry.v,
        seq: entry.seq,
        ts: &entry.ts,
        action: &entry.action,
        connection_id: &entry.connection_id,
        connection_name: &entry.connection_name,
        engine: &entry.engine,
        summary: &entry.summary,
        ok: entry.ok,
        detail: &entry.detail,
        duration_ms: entry.duration_ms,
        prev: &entry.prev,
    };
    let canonical = serde_json::to_string(&payload).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(entry.prev.as_bytes());
    hasher.update(b"\n");
    hasher.update(canonical.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn read_last_line(file: &mut File) -> Result<Option<String>, DbError> {
    let len = file.seek(SeekFrom::End(0))?;
    if len == 0 {
        return Ok(None);
    }
    let mut window: u64 = 8 * 1024;
    loop {
        let start = len.saturating_sub(window);
        file.seek(SeekFrom::Start(start))?;
        let mut tail = Vec::new();
        file.read_to_end(&mut tail)?;
        let text = String::from_utf8_lossy(&tail);
        let trimmed = text.trim_end_matches(['\r', '\n']);
        if let Some(pos) = trimmed.rfind('\n') {
            return Ok(Some(trimmed[pos + 1..].to_string()));
        }
        if start == 0 {
            return Ok((!trimmed.is_empty()).then(|| trimmed.to_string()));
        }
        window = window.saturating_mul(4);
    }
}

pub fn append_audit_record(
    path: &Path,
    record: NewDbAuditRecord<'_>,
) -> Result<DbAuditEntry, DbError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let mut file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(path)?;
    file.lock()?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }

    let write_res = (|| -> Result<DbAuditEntry, DbError> {
        let (prev, seq) = match read_last_line(&mut file)? {
            Some(line) => match serde_json::from_str::<DbAuditEntry>(&line) {
                Ok(last) => (last.hash, last.seq.saturating_add(1)),
                Err(_) => (AUDIT_GENESIS_HASH.to_string(), 1),
            },
            None => (AUDIT_GENESIS_HASH.to_string(), 1),
        };

        let summary = redact_audit_text(record.summary, record.known_secrets);
        let detail = record
            .detail
            .map(|d| truncate_chars(&redact_audit_text(d, record.known_secrets), MAX_DETAIL_CHARS));

        let mut entry = DbAuditEntry {
            v: 1,
            seq,
            ts: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            action: record.action.to_string(),
            connection_id: record.connection_id.map(str::to_string),
            connection_name: record.connection_name.map(str::to_string),
            engine: record.engine.map(str::to_string),
            summary,
            ok: record.ok,
            detail,
            duration_ms: record.duration_ms,
            prev,
            hash: String::new(),
        };
        entry.hash = compute_entry_hash(&entry);

        let mut line = serde_json::to_string(&entry)?;
        line.push('\n');
        file.write_all(line.as_bytes())?;
        file.flush()?;
        Ok(entry)
    })();
    let _ = file.unlock();
    write_res
}

pub fn query_audit_log(
    path: &Path,
    filter: &DbAuditQueryFilter,
) -> Result<DbAuditQueryResult, DbError> {
    if !path.exists() {
        return Ok(DbAuditQueryResult {
            entries: Vec::new(),
            chain_valid: true,
            total_records: 0,
            broken_at_seq: None,
        });
    }

    let file = File::open(path)?;
    file.lock_shared()?;
    let result = (|| -> Result<DbAuditQueryResult, DbError> {
        let reader = BufReader::new(&file);
        let mut prev = AUDIT_GENESIS_HASH.to_string();
        let mut total_records = 0u64;
        let mut broken_at_seq: Option<u64> = None;
        let mut matched = Vec::new();

        for line_res in reader.lines() {
            let line = line_res?;
            if line.trim().is_empty() {
                continue;
            }
            total_records += 1;
            let Ok(entry) = serde_json::from_str::<DbAuditEntry>(&line) else {
                if broken_at_seq.is_none() {
                    broken_at_seq = Some(total_records);
                }
                continue;
            };

            let expected_hash = compute_entry_hash(&entry);
            let linked = entry.prev == prev;
            let intact = entry.hash == expected_hash;
            if broken_at_seq.is_none() && (!linked || !intact) {
                broken_at_seq = Some(entry.seq);
            }
            prev = entry.hash.clone();

            let conn_ok = filter
                .connection_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .is_none_or(|cid| entry.connection_id.as_deref() == Some(cid));
            let action_ok = filter
                .action
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .is_none_or(|act| entry.action.eq_ignore_ascii_case(act));

            if conn_ok && action_ok {
                matched.push(entry);
            }
        }

        matched.reverse();
        let limit = if filter.limit == 0 {
            100
        } else {
            filter.limit.min(500)
        };
        matched.truncate(limit);

        Ok(DbAuditQueryResult {
            entries: matched,
            chain_valid: broken_at_seq.is_none(),
            total_records,
            broken_at_seq,
        })
    })();
    let _ = file.unlock();
    result
}
