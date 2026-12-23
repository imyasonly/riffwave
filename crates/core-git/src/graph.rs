use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::runner::{normalize_git_path, validate_git_arg, GitRepo};

/// Classification of a Git decoration/reference attached to a commit node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommitRefKind {
    Head,
    LocalBranch,
    RemoteBranch,
    Tag,
}

/// Branch, tag, or HEAD decoration pointing at a commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitRef {
    pub name: String,
    pub full_ref: String,
    pub kind: CommitRefKind,
    pub is_head: bool,
}

/// Directed edge from a commit node down to one of its parent commits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphEdge {
    pub parent_oid: String,
    pub from_lane: usize,
    pub to_lane: usize,
    pub parent_row: Option<usize>,
    pub parent_lane: Option<usize>,
    pub color_index: usize,
    pub is_merge_edge: bool,
}

/// Vertical pass-through rail active alongside a commit row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphPassingLane {
    pub lane: usize,
    pub color_index: usize,
}

/// Rail converging from above into the current commit node (branch fork/merge point).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphIncomingEdge {
    pub from_lane: usize,
    pub to_lane: usize,
    pub color_index: usize,
}

/// Single commit row with computed multi-branch DAG rail layout.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitNode {
    pub oid: String,
    pub short_oid: String,
    pub parent_oids: Vec<String>,
    pub refs: Vec<CommitRef>,
    pub author_name: String,
    pub author_email: String,
    pub committer_name: String,
    pub committer_email: String,
    pub timestamp_unix: i64,
    pub subject: String,
    pub body: String,
    pub lane: usize,
    pub color_index: usize,
    pub incoming_lanes: Vec<GraphIncomingEdge>,
    pub passing_lanes: Vec<GraphPassingLane>,
    pub parent_edges: Vec<GraphEdge>,
}

/// Pagination and filter options for [`GitRepo::commit_graph`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitGraphQuery {
    #[serde(default = "default_graph_limit")]
    pub limit: usize,
    #[serde(default)]
    pub skip: usize,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default = "default_true")]
    pub all_refs: bool,
    #[serde(default)]
    pub since: Option<String>,
    #[serde(default)]
    pub until: Option<String>,
    #[serde(default)]
    pub first_parent: bool,
    #[serde(default)]
    pub no_merges: bool,
    #[serde(default)]
    pub regex_search: bool,
    #[serde(default)]
    pub case_sensitive: bool,
}

fn default_graph_limit() -> usize {
    100
}

fn default_true() -> bool {
    true
}

impl Default for CommitGraphQuery {
    fn default() -> Self {
        Self {
            limit: default_graph_limit(),
            skip: 0,
            search: None,
            author: None,
            path: None,
            branch: None,
            all_refs: true,
            since: None,
            until: None,
            first_parent: false,
            no_merges: false,
            regex_search: false,
            case_sensitive: false,
        }
    }
}

/// Computed commit DAG page ready for SVG graph rendering in the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitGraph {
    pub commits: Vec<CommitNode>,
    pub max_lanes: usize,
    pub has_more: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct RawCommit {
    pub oid: String,
    pub short_oid: String,
    pub parent_oids: Vec<String>,
    pub refs: Vec<CommitRef>,
    pub author_name: String,
    pub author_email: String,
    pub committer_name: String,
    pub committer_email: String,
    pub timestamp_unix: i64,
    pub subject: String,
    pub body: String,
}

#[derive(Debug, Clone)]
struct LaneSlot {
    expected_oid: String,
    color_index: usize,
}

impl GitRepo {
    /// Reads commit history with refs/decorations, pagination, search/filter,
    /// and multi-branch DAG rail layout (excluding `refs/riffwave/*` shadow checkpoints).
    pub fn commit_graph(&self, query: &CommitGraphQuery) -> Result<CommitGraph> {
        let limit = query.limit.max(1);
        let ref_map = self.collect_commit_refs()?;

        // Handle unborn repo with no commits cleanly.
        if !self.has_head() && ref_map.is_empty() {
            return Ok(CommitGraph {
                commits: Vec::new(),
                max_lanes: 0,
                has_more: false,
            });
        }

        let fetch_limit = limit.saturating_add(1);
        let limit_arg = format!("-n{fetch_limit}");
        let skip_arg = format!("--skip={}", query.skip);
        let format_arg = "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%at%x1f%s%x1f%b%x1e";

        let mut args: Vec<String> = vec![
            "log".into(),
            "--topo-order".into(),
            limit_arg,
            skip_arg,
            format_arg.into(),
        ];

        if let Some(branch) = query.branch.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let valid_branch = validate_git_arg("branch/ref", branch)?;
            args.push(valid_branch.to_string());
        } else if query.all_refs {
            // Walk local branches, tags, remotes, and HEAD (deliberately NOT `--all`)
            // so `refs/riffwave/checkpoints/*` shadow snapshots never pollute commit history.
            args.push("--branches".into());
            args.push("--tags".into());
            args.push("--remotes".into());
            if self.has_head() {
                args.push("HEAD".into());
            }
        } else if self.has_head() {
            args.push("HEAD".into());
        } else {
            return Ok(CommitGraph {
                commits: Vec::new(),
                max_lanes: 0,
                has_more: false,
            });
        }

        if query.first_parent {
            args.push("--first-parent".into());
        }
        if query.no_merges {
            args.push("--no-merges".into());
        }
        if let Some(since) = query.since.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let valid = validate_git_arg("since date", since)?;
            args.push(format!("--since={valid}"));
        }
        if let Some(until) = query.until.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let valid = validate_git_arg("until date", until)?;
            args.push(format!("--until={valid}"));
        }

        if let Some(author) = query.author.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if !query.case_sensitive {
                args.push("--regexp-ignore-case".into());
            }
            args.push(format!("--author={author}"));
        }

        let mut exact_oid_filter: Option<String> = None;
        if let Some(search) = query.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            // Check if the search term resolves directly to a commit OID (e.g. short SHA lookup).
            if !query.regex_search && looks_like_hex_oid(search) {
                let verify_arg = format!("{search}^{{commit}}");
                if let Ok(out) = self.run_git_raw(&["rev-parse", "--verify", "--quiet", &verify_arg], None, &[]) {
                    if out.exit_code == 0 {
                        let resolved = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        if !resolved.is_empty() {
                            let allowed_by_branch = match query
                                .branch
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                Some(branch) => self
                                    .run_git_raw(
                                        &["merge-base", "--is-ancestor", &resolved, branch],
                                        None,
                                        &[],
                                    )
                                    .map(|o| o.exit_code == 0)
                                    .unwrap_or(false),
                                None => true,
                            };
                            if allowed_by_branch {
                                exact_oid_filter = Some(resolved);
                            }
                        }
                    }
                }
            }
            if exact_oid_filter.is_none() {
                if !query.case_sensitive {
                    args.push("--regexp-ignore-case".into());
                }
                if query.regex_search {
                    args.push("--extended-regexp".into());
                } else {
                    args.push("--fixed-strings".into());
                }
                args.push(format!("--grep={search}"));
            }
        }

        if let Some(oid) = exact_oid_filter {
            if query.skip > 0 {
                return Ok(CommitGraph {
                    commits: Vec::new(),
                    max_lanes: 0,
                    has_more: false,
                });
            }
            // Replace log range with the exact matched commit while preserving author/path filters.
            args = vec!["log".into(), "-n1".into(), format_arg.into()];
            if let Some(author) = query.author.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                args.push("--regexp-ignore-case".into());
                args.push(format!("--author={author}"));
            }
            args.push(oid);
        }

        if let Some(path) = query.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let norm = normalize_git_path(path)?;
            args.push("--".into());
            args.push(norm);
        }

        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let raw_out = self.run_git_raw(&arg_refs, None, &[])?;
        if raw_out.exit_code != 0 {
            // Empty history (e.g. unborn branch) returns exit code 128; return empty graph if unborn.
            if !self.has_head() {
                return Ok(CommitGraph {
                    commits: Vec::new(),
                    max_lanes: 0,
                    has_more: false,
                });
            }
            return Err(crate::error::GitError::CommandFailed {
                command: format!("git {}", arg_refs.join(" ")),
                code: raw_out.exit_code,
                stderr: raw_out.stderr.trim().to_string(),
            });
        }

        let text = String::from_utf8_lossy(&raw_out.stdout);
        let mut raw_commits = parse_git_log_records(&text, &ref_map);
        let has_more = raw_commits.len() > limit;
        if has_more {
            raw_commits.truncate(limit);
        }

        let mut graph = compute_graph_layout(raw_commits);
        graph.has_more = has_more;
        Ok(graph)
    }

    fn collect_commit_refs(&self) -> Result<HashMap<String, Vec<CommitRef>>> {
        let mut map: HashMap<String, Vec<CommitRef>> = HashMap::new();

        // Determine HEAD commit OID and symbolic branch (if attached).
        let head_oid = self
            .run_git_raw(&["rev-parse", "--verify", "--quiet", "HEAD"], None, &[])?
            .stdout;
        let head_oid = String::from_utf8_lossy(&head_oid).trim().to_string();
        let head_symref = self
            .run_git_raw(&["symbolic-ref", "--quiet", "HEAD"], None, &[])?
            .stdout;
        let head_symref = String::from_utf8_lossy(&head_symref).trim().to_string();

        if !head_oid.is_empty() && head_symref.is_empty() {
            // Detached HEAD gets its own explicit HEAD badge.
            map.entry(head_oid.clone()).or_default().push(CommitRef {
                name: "HEAD".to_string(),
                full_ref: "HEAD".to_string(),
                kind: CommitRefKind::Head,
                is_head: true,
            });
        }

        let format = "%(refname)%1f%(refname:short)%1f%(objectname)%1f%(*objectname)%1f%(symref)%1e";
        let format_arg = format!("--format={format}");
        let raw = self.run_git_text(&[
            "for-each-ref",
            &format_arg,
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ])?;

        for record in raw.split('\x1e') {
            let trimmed = record.trim_start_matches(['\r', '\n']);
            if trimmed.is_empty() {
                continue;
            }
            let fields: Vec<&str> = trimmed.split('\x1f').collect();
            if fields.len() < 5 {
                continue;
            }

            let full_ref = fields[0].to_string();
            let short_name = fields[1].to_string();
            let obj_oid = fields[2].trim();
            let peeled_oid = fields[3].trim();
            let symref = fields[4].trim();

            if !symref.is_empty() && full_ref.starts_with("refs/remotes/") {
                continue;
            }

            let target_oid = if !peeled_oid.is_empty() {
                peeled_oid.to_string()
            } else {
                obj_oid.to_string()
            };

            let kind = if full_ref.starts_with("refs/heads/") {
                CommitRefKind::LocalBranch
            } else if full_ref.starts_with("refs/remotes/") {
                CommitRefKind::RemoteBranch
            } else if full_ref.starts_with("refs/tags/") {
                CommitRefKind::Tag
            } else {
                continue;
            };

            let is_head = !head_symref.is_empty() && head_symref == full_ref;
            map.entry(target_oid).or_default().push(CommitRef {
                name: short_name,
                full_ref,
                kind,
                is_head,
            });
        }

        // Keep HEAD-attached branch first in each commit's badge list.
        for refs in map.values_mut() {
            refs.sort_by_key(|r| (!r.is_head, ref_sort_order(r.kind), r.name.clone()));
        }

        Ok(map)
    }
}

fn ref_sort_order(kind: CommitRefKind) -> u8 {
    match kind {
        CommitRefKind::Head => 0,
        CommitRefKind::LocalBranch => 1,
        CommitRefKind::RemoteBranch => 2,
        CommitRefKind::Tag => 3,
    }
}

fn looks_like_hex_oid(s: &str) -> bool {
    (4..=40).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit())
}

fn parse_git_log_records(
    text: &str,
    ref_map: &HashMap<String, Vec<CommitRef>>,
) -> Vec<RawCommit> {
    let mut commits = Vec::new();
    for record in text.split('\x1e') {
        let trimmed = record.trim_start_matches(['\r', '\n']);
        if trimmed.is_empty() {
            continue;
        }
        let fields: Vec<&str> = trimmed.split('\x1f').collect();
        if fields.len() < 10 {
            continue;
        }
        let oid = fields[0].trim().to_string();
        if oid.is_empty() {
            continue;
        }
        let short_oid = fields[1].trim().to_string();
        let parent_oids = fields[2]
            .split_whitespace()
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        let author_name = fields[3].to_string();
        let author_email = fields[4].to_string();
        let committer_name = fields[5].to_string();
        let committer_email = fields[6].to_string();
        let timestamp_unix = fields[7].trim().parse::<i64>().unwrap_or(0);
        let subject = fields[8].trim_end_matches(['\r', '\n']).to_string();
        let body = fields[9].trim_end_matches(['\r', '\n']).to_string();
        let refs = ref_map.get(&oid).cloned().unwrap_or_default();

        commits.push(RawCommit {
            oid,
            short_oid,
            parent_oids,
            refs,
            author_name,
            author_email,
            committer_name,
            committer_email,
            timestamp_unix,
            subject,
            body,
        });
    }
    commits
}

/// Computes crisp multi-branch rail/lane coordinates and parent edges for a topologically ordered commit list.
pub(crate) fn compute_graph_layout(raw_commits: Vec<RawCommit>) -> CommitGraph {
    let mut lanes: Vec<Option<LaneSlot>> = Vec::new();
    let mut next_color: usize = 0;
    let mut max_lanes: usize = 0;
    let mut nodes: Vec<CommitNode> = Vec::with_capacity(raw_commits.len());

    for raw in raw_commits {
        // 1. Find all lanes currently expecting this commit.
        let matching_indices: Vec<usize> = lanes
            .iter()
            .enumerate()
            .filter_map(|(idx, slot)| {
                slot.as_ref()
                    .filter(|s| s.expected_oid == raw.oid)
                    .map(|_| idx)
            })
            .collect();

        let (lane, color_index, incoming_lanes) = if let Some(&primary) = matching_indices.first() {
            let primary_color = lanes[primary]
                .as_ref()
                .map(|s| s.color_index)
                .unwrap_or(0);
            let mut incoming = Vec::with_capacity(matching_indices.len());
            for &idx in &matching_indices {
                if let Some(slot) = lanes[idx].take() {
                    incoming.push(GraphIncomingEdge {
                        from_lane: idx,
                        to_lane: primary,
                        color_index: slot.color_index,
                    });
                }
            }
            (primary, primary_color, incoming)
        } else {
            let slot_idx = allocate_lane(&mut lanes);
            let color = next_color;
            next_color += 1;
            (slot_idx, color, Vec::new())
        };

        // 2. Capture active pass-through rails before assigning parents.
        let passing_lanes: Vec<GraphPassingLane> = lanes
            .iter()
            .enumerate()
            .filter_map(|(idx, slot)| {
                if idx == lane {
                    return None;
                }
                slot.as_ref().map(|s| GraphPassingLane {
                    lane: idx,
                    color_index: s.color_index,
                })
            })
            .collect();

        // 3. Assign parents to lanes and emit outgoing parent_edges.
        let mut parent_edges = Vec::with_capacity(raw.parent_oids.len());
        for (p_idx, parent_oid) in raw.parent_oids.iter().enumerate() {
            if p_idx == 0 {
                // First parent continues straight down the commit's own rail to keep main/feature spines vertical.
                if lane >= lanes.len() {
                    lanes.resize(lane + 1, None);
                }
                lanes[lane] = Some(LaneSlot {
                    expected_oid: parent_oid.clone(),
                    color_index,
                });
                parent_edges.push(GraphEdge {
                    parent_oid: parent_oid.clone(),
                    from_lane: lane,
                    to_lane: lane,
                    parent_row: None,
                    parent_lane: None,
                    color_index,
                    is_merge_edge: false,
                });
            } else {
                // Secondary (merge) parent: connect into an existing lane expecting this parent if present,
                // otherwise allocate a fresh lane and rail color.
                let existing = lanes.iter().enumerate().find_map(|(idx, slot)| {
                    slot.as_ref()
                        .filter(|s| s.expected_oid == *parent_oid)
                        .map(|s| (idx, s.color_index))
                });

                let (target_lane, edge_color) = if let Some((existing_lane, existing_color)) = existing {
                    (existing_lane, existing_color)
                } else {
                    let fresh_lane = allocate_lane(&mut lanes);
                    let fresh_color = next_color;
                    next_color += 1;
                    lanes[fresh_lane] = Some(LaneSlot {
                        expected_oid: parent_oid.clone(),
                        color_index: fresh_color,
                    });
                    (fresh_lane, fresh_color)
                };

                parent_edges.push(GraphEdge {
                    parent_oid: parent_oid.clone(),
                    from_lane: lane,
                    to_lane: target_lane,
                    parent_row: None,
                    parent_lane: None,
                    color_index: edge_color,
                    is_merge_edge: true,
                });
            }
        }

        // Trim trailing vacant lanes so max_lanes stays compact.
        while matches!(lanes.last(), Some(None)) {
            lanes.pop();
        }

        let row_width = [
            lane + 1,
            lanes.len(),
            passing_lanes.iter().map(|p| p.lane + 1).max().unwrap_or(0),
            incoming_lanes
                .iter()
                .map(|e| e.from_lane.max(e.to_lane) + 1)
                .max()
                .unwrap_or(0),
            parent_edges
                .iter()
                .map(|e| e.from_lane.max(e.to_lane) + 1)
                .max()
                .unwrap_or(0),
        ]
        .into_iter()
        .max()
        .unwrap_or(1);

        if row_width > max_lanes {
            max_lanes = row_width;
        }

        nodes.push(CommitNode {
            oid: raw.oid,
            short_oid: raw.short_oid,
            parent_oids: raw.parent_oids,
            refs: raw.refs,
            author_name: raw.author_name,
            author_email: raw.author_email,
            committer_name: raw.committer_name,
            committer_email: raw.committer_email,
            timestamp_unix: raw.timestamp_unix,
            subject: raw.subject,
            body: raw.body,
            lane,
            color_index,
            incoming_lanes,
            passing_lanes,
            parent_edges,
        });
    }

    // Second pass: resolve `parent_row` and `parent_lane` for in-page parent commits.
    let index_by_oid: HashMap<String, (usize, usize)> = nodes
        .iter()
        .enumerate()
        .map(|(row, node)| (node.oid.clone(), (row, node.lane)))
        .collect();

    for node in &mut nodes {
        for edge in &mut node.parent_edges {
            if let Some(&(p_row, p_lane)) = index_by_oid.get(&edge.parent_oid) {
                edge.parent_row = Some(p_row);
                edge.parent_lane = Some(p_lane);
            }
        }
    }

    CommitGraph {
        commits: nodes,
        max_lanes,
        has_more: false,
    }
}

fn allocate_lane(lanes: &mut Vec<Option<LaneSlot>>) -> usize {
    if let Some(pos) = lanes.iter().position(Option::is_none) {
        pos
    } else {
        lanes.push(None);
        lanes.len() - 1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_commit(oid: &str, parents: &[&str]) -> RawCommit {
        RawCommit {
            oid: oid.to_string(),
            short_oid: oid.chars().take(7).collect(),
            parent_oids: parents.iter().map(|s| (*s).to_string()).collect(),
            refs: Vec::new(),
            author_name: "Dev".into(),
            author_email: "dev@example.com".into(),
            committer_name: "Dev".into(),
            committer_email: "dev@example.com".into(),
            timestamp_unix: 1_700_000_000,
            subject: format!("commit {oid}"),
            body: String::new(),
        }
    }

    #[test]
    fn computes_diamond_merge_lanes_cleanly() {
        // D merges B (main) and C (feat); both fork from A.
        let commits = vec![
            mk_commit("D", &["B", "C"]),
            mk_commit("C", &["A"]),
            mk_commit("B", &["A"]),
            mk_commit("A", &[]),
        ];

        let graph = compute_graph_layout(commits);
        assert_eq!(graph.max_lanes, 2);
        assert_eq!(graph.commits[0].lane, 0); // D on lane 0
        assert_eq!(graph.commits[1].lane, 1); // C on lane 1
        assert_eq!(graph.commits[2].lane, 0); // B on lane 0
        assert_eq!(graph.commits[3].lane, 0); // A converges cleanly to lane 0

        // D has straight edge to B (lane 0) and merge edge to C (lane 1)
        assert_eq!(graph.commits[0].parent_edges.len(), 2);
        assert_eq!(graph.commits[0].parent_edges[0].to_lane, 0);
        assert!(!graph.commits[0].parent_edges[0].is_merge_edge);
        assert_eq!(graph.commits[0].parent_edges[0].parent_row, Some(2));
        assert_eq!(graph.commits[0].parent_edges[1].to_lane, 1);
        assert!(graph.commits[0].parent_edges[1].is_merge_edge);
        assert_eq!(graph.commits[0].parent_edges[1].parent_row, Some(1));

        // A receives incoming edges from lane 0 (B) and lane 1 (C)
        assert_eq!(graph.commits[3].incoming_lanes.len(), 2);
        assert_eq!(graph.commits[3].incoming_lanes[0].from_lane, 0);
        assert_eq!(graph.commits[3].incoming_lanes[1].from_lane, 1);
        assert_eq!(graph.commits[3].incoming_lanes[1].to_lane, 0);
    }

    #[test]
    fn reuses_freed_lanes_for_sequential_feature_branches() {
        // Two sequential feature branches merged into main: max_lanes stays 2.
        let commits = vec![
            mk_commit("M2", &["M1", "F2"]),
            mk_commit("F2", &["M1"]),
            mk_commit("M1", &["B0", "F1"]),
            mk_commit("F1", &["B0"]),
            mk_commit("B0", &[]),
        ];
        let graph = compute_graph_layout(commits);
        assert_eq!(graph.max_lanes, 2);
        assert_eq!(graph.commits[0].lane, 0);
        assert_eq!(graph.commits[1].lane, 1);
        assert_eq!(graph.commits[2].lane, 0);
        assert_eq!(graph.commits[3].lane, 1);
        assert_eq!(graph.commits[4].lane, 0);
    }
}
