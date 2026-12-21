//! Bounded request history ring buffer with optional JSON persistence.

use std::collections::VecDeque;
use std::fs;
use std::path::Path;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::collections::write_file_atomic;
use crate::error::HttpError;
use crate::models::{HistoryEntry, RequestSpec, ResponseSnapshot};

pub const DEFAULT_HISTORY_CAPACITY: usize = 200;

/// In-memory bounded ring buffer storing recent HTTP executions (newest-first listing).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestHistory {
    capacity: usize,
    entries: VecDeque<HistoryEntry>,
}

impl Default for RequestHistory {
    fn default() -> Self {
        Self::new(DEFAULT_HISTORY_CAPACITY)
    }
}

impl RequestHistory {
    /// Creates an empty history ring buffer retaining up to `capacity` entries (minimum 1).
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self {
            capacity: cap,
            entries: VecDeque::with_capacity(cap.min(256)),
        }
    }

    /// Returns the configured maximum number of entries.
    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// Returns the current number of stored entries.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns `true` when no history entries are stored.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Pushes a pre-built [`HistoryEntry`], evicting the oldest entry if full.
    pub fn push(&mut self, entry: HistoryEntry) -> HistoryEntry {
        while self.entries.len() >= self.capacity {
            self.entries.pop_front();
        }
        self.entries.push_back(entry.clone());
        entry
    }

    /// Convenience helper that constructs and records a [`HistoryEntry`].
    pub fn record(
        &mut self,
        request: RequestSpec,
        response: ResponseSnapshot,
        environment: Option<String>,
    ) -> HistoryEntry {
        let resolved_url = if !response.final_url.is_empty() {
            response.final_url.clone()
        } else {
            request.url.clone()
        };
        let entry = HistoryEntry {
            id: Uuid::new_v4().to_string(),
            timestamp: Utc::now(),
            environment,
            request,
            resolved_url,
            response,
        };
        self.push(entry)
    }

    /// Lists entries in newest-first order.
    pub fn list(&self) -> Vec<HistoryEntry> {
        self.entries.iter().rev().cloned().collect()
    }

    /// Looks up a history entry by ID.
    pub fn get(&self, id: &str) -> Option<&HistoryEntry> {
        self.entries.iter().find(|e| e.id == id)
    }

    /// Removes all entries from the ring buffer.
    pub fn clear(&mut self) {
        self.entries.clear();
    }

    /// Persists the history ring buffer to a JSON file atomically.
    pub fn save_to_file(&self, path: &Path) -> Result<(), HttpError> {
        let payload = serde_json::to_vec_pretty(self)?;
        write_file_atomic(path, &payload)
    }

    /// Loads history from a JSON file, or returns an empty buffer if the file does not exist.
    pub fn load_from_file(path: &Path, capacity: usize) -> Result<Self, HttpError> {
        let cap = capacity.max(1);
        if !path.exists() {
            return Ok(Self::new(cap));
        }
        let bytes = fs::read(path)?;
        let mut history: Self = serde_json::from_slice(&bytes)?;
        history.capacity = cap;
        while history.entries.len() > history.capacity {
            history.entries.pop_front();
        }
        Ok(history)
    }
}
