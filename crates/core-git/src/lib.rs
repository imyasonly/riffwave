//! Pro-grade Git engine targeting Rebased / GitButler workflows.
//!
//! Uses fast read paths (`gix`) paired with system `git` write execution for
//! 100% compatibility with SSH agents, GPG signing, LFS, and hooks.

/// Namespace for non-intrusive AI safety snapshots (`refs/riffwave/checkpoints/*`).
pub const SHADOW_CHECKPOINT_PREFIX: &str = "refs/riffwave/checkpoints/";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShadowCheckpoint {
    pub ref_name: String,
    pub created_unix: u64,
    pub label: String,
    pub tree_oid: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Changelist {
    pub id: String,
    pub title: String,
    pub files: Vec<String>,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RebaseAction {
    Pick,
    Reword,
    Squash,
    Fixup,
    Drop,
}

pub fn checkpoint_ref_name(timestamp_unix: u64, slug: &str) -> String {
    let clean: String = slug
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    format!("{SHADOW_CHECKPOINT_PREFIX}{timestamp_unix}-{clean}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_isolated_shadow_ref() {
        let r = checkpoint_ref_name(1_797_800_000, "Before AI Refactor");
        assert!(r.starts_with(SHADOW_CHECKPOINT_PREFIX));
        assert!(r.ends_with("before-ai-refactor"));
    }
}
