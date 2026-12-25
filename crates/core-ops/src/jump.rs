//! Multi-hop SSH jump / bastion chain validation.
//!
//! Resolves the ordered bastion chain (outermost hop first) before any network
//! dial happens. Invalid, cyclic, missing, or overly deep chains always fail
//! cleanly and never fall back silently to a direct connection.

use std::collections::HashSet;

use crate::error::OpsError;
use crate::models::HostProfile;

pub const MAX_JUMP_HOPS: usize = 16;

/// Resolves `target.jump_host_ids` (ordered outermost bastion first) into
/// concrete [`HostProfile`] entries from `all_hosts`.
pub fn resolve_jump_chain(
    all_hosts: &[HostProfile],
    target: &HostProfile,
) -> Result<Vec<HostProfile>, OpsError> {
    if target.jump_host_ids.is_empty() {
        return Ok(Vec::new());
    }
    if target.jump_host_ids.len() > MAX_JUMP_HOPS {
        return Err(OpsError::InvalidConfig(format!(
            "SSH jump chain exceeds maximum of {MAX_JUMP_HOPS} hops"
        )));
    }

    let mut visited = HashSet::new();
    visited.insert(target.id.as_str());

    let mut chain = Vec::with_capacity(target.jump_host_ids.len());
    for raw_id in &target.jump_host_ids {
        let id = raw_id.trim();
        if id.is_empty() {
            return Err(OpsError::InvalidConfig(
                "SSH jump chain contains an empty hop ID".to_string(),
            ));
        }
        if !visited.insert(id) {
            return Err(OpsError::InvalidConfig(format!(
                "SSH jump chain contains a cycle at host '{id}'"
            )));
        }
        let hop = all_hosts
            .iter()
            .find(|h| h.id == id)
            .ok_or_else(|| {
                OpsError::InvalidConfig(format!("SSH jump host not found: '{id}'"))
            })?;
        chain.push(hop.clone());
    }

    Ok(chain)
}
