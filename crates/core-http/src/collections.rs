//! Git-friendly `.riffwave/api/*.toml` collection and environment persistence.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::HttpError;
use crate::models::{ApiCollection, EnvironmentProfile, RequestSpec};

const ENVIRONMENTS_FILE_NAME: &str = "environments.toml";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CollectionDocument {
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    requests: Vec<RequestSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EnvironmentsDocument {
    #[serde(default)]
    environments: Vec<EnvironmentProfile>,
}

/// Returns the `.riffwave/api` directory path under `workspace_root`.
pub fn api_dir(workspace_root: &Path) -> PathBuf {
    workspace_root.join(".riffwave").join("api")
}

/// Sanitizes a collection name into a safe cross-platform filename stem (no traversal).
pub fn sanitize_collection_slug(name: &str) -> Result<String, HttpError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(HttpError::InvalidPath(
            "collection name cannot be empty".to_string(),
        ));
    }
    if trimmed.contains("..") || trimmed.contains('/') || trimmed.contains('\\') {
        return Err(HttpError::InvalidPath(format!(
            "collection name '{name}' contains forbidden path characters"
        )));
    }
    let slug: String = trimmed
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch.to_ascii_lowercase()
            } else if ch.is_whitespace() || ch == '.' {
                '-'
            } else {
                '_'
            }
        })
        .collect();
    let slug = slug.trim_matches(|c| c == '-' || c == '_').to_string();
    if slug.is_empty() || slug == "environments" {
        return Err(HttpError::InvalidPath(format!(
            "collection name '{name}' is reserved or invalid"
        )));
    }
    Ok(slug)
}

pub(crate) fn write_file_atomic(path: &Path, content: &[u8]) -> Result<(), HttpError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("riffwave");
    let tmp_path = path.with_file_name(format!(".{file_name}.{}.tmp", Uuid::new_v4()));
    fs::write(&tmp_path, content)?;
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }
    Ok(())
}

/// Loads all `.riffwave/api/*.toml` request collections from `workspace_root`.
///
/// Returns an empty vector if `.riffwave/api` does not exist yet.
pub fn load_collections(workspace_root: &Path) -> Result<Vec<ApiCollection>, HttpError> {
    let dir = api_dir(workspace_root);
    if !dir.exists() {
        return Ok(Vec::new());
    }

    let mut toml_files: Vec<PathBuf> = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if !ext.eq_ignore_ascii_case("toml") {
            continue;
        }
        if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case(ENVIRONMENTS_FILE_NAME))
        {
            continue;
        }
        toml_files.push(path);
    }
    toml_files.sort();

    let mut collections = Vec::with_capacity(toml_files.len());
    for path in toml_files {
        let text = fs::read_to_string(&path)?;
        let mut doc: CollectionDocument = toml::from_str(&text)?;
        if doc.name.trim().is_empty() {
            doc.name = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("default")
                .to_string();
        }
        for req in &mut doc.requests {
            if req.collection.trim().is_empty() {
                req.collection = doc.name.clone();
            }
        }
        collections.push(ApiCollection {
            name: doc.name,
            file_path: path.to_string_lossy().into_owned(),
            description: doc.description,
            requests: doc.requests,
        });
    }

    Ok(collections)
}

/// Saves (inserts or updates by `id`) a [`RequestSpec`] into `.riffwave/api/<collection>.toml`.
pub fn save_request_spec(workspace_root: &Path, spec: &RequestSpec) -> Result<PathBuf, HttpError> {
    if spec.name.trim().is_empty() {
        return Err(HttpError::InvalidPath(
            "request name cannot be empty".to_string(),
        ));
    }

    let collection_name = if spec.collection.trim().is_empty() {
        "default".to_string()
    } else {
        spec.collection.trim().to_string()
    };
    let slug = sanitize_collection_slug(&collection_name)?;
    let target_path = api_dir(workspace_root).join(format!("{slug}.toml"));

    let mut doc = if target_path.exists() {
        let existing = fs::read_to_string(&target_path)?;
        toml::from_str::<CollectionDocument>(&existing)?
    } else {
        CollectionDocument {
            name: collection_name.clone(),
            description: None,
            requests: Vec::new(),
        }
    };

    let mut normalized = spec.clone();
    normalized.collection = doc.name.clone();
    if normalized.id.trim().is_empty() {
        normalized.id = Uuid::new_v4().to_string();
    }

    if let Some(existing) = doc.requests.iter_mut().find(|r| r.id == normalized.id) {
        *existing = normalized;
    } else {
        doc.requests.push(normalized);
    }

    let serialized = toml::to_string_pretty(&doc)?;
    write_file_atomic(&target_path, serialized.as_bytes())?;
    Ok(target_path)
}

/// Deletes a [`RequestSpec`] from `.riffwave/api/<collection>.toml` by `id` (or exact `name`).
///
/// Returns `Ok(true)` if a matching request was deleted, or `Ok(false)` if not found.
pub fn delete_request_spec(
    workspace_root: &Path,
    collection: &str,
    request_id: &str,
) -> Result<bool, HttpError> {
    let slug = sanitize_collection_slug(collection)?;
    let target_path = api_dir(workspace_root).join(format!("{slug}.toml"));
    if !target_path.exists() {
        return Ok(false);
    }

    let existing = fs::read_to_string(&target_path)?;
    let mut doc: CollectionDocument = toml::from_str(&existing)?;
    let before = doc.requests.len();
    doc.requests
        .retain(|r| r.id != request_id && r.name != request_id);

    if doc.requests.len() == before {
        return Ok(false);
    }

    let serialized = toml::to_string_pretty(&doc)?;
    write_file_atomic(&target_path, serialized.as_bytes())?;
    Ok(true)
}

/// Loads `.riffwave/api/environments.toml`, or returns [`EnvironmentProfile::default_profiles()`]
/// if the file does not exist yet.
pub fn load_environments(workspace_root: &Path) -> Result<Vec<EnvironmentProfile>, HttpError> {
    let path = api_dir(workspace_root).join(ENVIRONMENTS_FILE_NAME);
    if !path.exists() {
        return Ok(EnvironmentProfile::default_profiles());
    }
    let text = fs::read_to_string(&path)?;
    let doc: EnvironmentsDocument = toml::from_str(&text)?;
    Ok(doc.environments)
}

/// Persists environment profiles to `.riffwave/api/environments.toml`.
pub fn save_environments(
    workspace_root: &Path,
    profiles: &[EnvironmentProfile],
) -> Result<PathBuf, HttpError> {
    let path = api_dir(workspace_root).join(ENVIRONMENTS_FILE_NAME);
    let doc = EnvironmentsDocument {
        environments: profiles.to_vec(),
    };
    let serialized = toml::to_string_pretty(&doc)?;
    write_file_atomic(&path, serialized.as_bytes())?;
    Ok(path)
}
