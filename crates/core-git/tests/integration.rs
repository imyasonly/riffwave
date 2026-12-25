use std::fs;
use std::path::Path;
use std::process::Command;

use core_bridge::{DiagnosticContext, PromptLocale};
use core_git::{
    conflict_to_diagnostic, discover_repo, CommitGraphQuery, CommitRefKind, ConflictKind,
    DiffLineKind, FileChangeKind, GitRepo, MergeOutcomeStatus, RebaseAction, RebaseOutcomeStatus,
    RepoOperationState, SHADOW_CHECKPOINT_PREFIX,
};
use tempfile::TempDir;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn setup_repo() -> (TempDir, GitRepo) {
    let dir = TempDir::new().expect("create temp dir");
    let repo = GitRepo::init(dir.path(), Some("main")).expect("init repo");
    git(repo.root(), &["config", "user.name", "RiffWave Tester"]);
    git(repo.root(), &["config", "user.email", "tester@riffwave.top"]);
    git(repo.root(), &["config", "commit.gpgsign", "false"]);
    git(repo.root(), &["config", "core.autocrlf", "false"]);
    (dir, repo)
}

fn write_file(root: &Path, rel: &str, content: &str) {
    let full = root.join(rel);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(full, content).expect("write file");
}

#[test]
fn discovery_status_branches_and_upstream_ahead_behind() {
    let non_git = TempDir::new().expect("non-git temp dir");
    assert!(discover_repo(non_git.path()).is_err());

    // Set up a bare remote + two working clones to test real upstream ahead/behind.
    let remote_dir = TempDir::new().expect("bare remote dir");
    git(remote_dir.path(), &["init", "--bare", "-b", "main"]);

    let (_local_tmp, repo) = setup_repo();

    // Unborn repository check.
    let unborn = repo.status().expect("unborn status");
    assert!(unborn.is_unborn);
    assert!(unborn.head_oid.is_none());
    assert_eq!(unborn.head_branch.as_deref(), Some("main"));
    let empty_graph = repo
        .commit_graph(&CommitGraphQuery::default())
        .expect("unborn graph");
    assert!(empty_graph.commits.is_empty());

    // Initial commit & push to origin.
    write_file(repo.root(), "src/app.rs", "fn main() {}\n");
    write_file(repo.root(), "old_name.txt", "rename me\n");
    repo.stage_all().expect("stage all");
    let c1 = repo.commit("chore: initial commit").expect("initial commit");
    assert!(!c1.oid.is_empty());

    // Discover from nested file path & subdirectory.
    let nested_file = repo.root().join("src").join("app.rs");
    let discovered = discover_repo(&nested_file).expect("discover from file");
    assert_eq!(discovered.root(), repo.root());

    let remote_url = remote_dir.path().to_string_lossy().replace('\\', "/");
    git(repo.root(), &["remote", "add", "origin", &remote_url]);
    repo.push(Some("origin"), Some("main"), false, true)
        .expect("push initial commit");

    // Second clone pushes a new commit so `repo` falls behind by 1.
    let peer_dir = TempDir::new().expect("peer clone dir");
    git(
        peer_dir.path(),
        &["clone", &remote_url, "."],
    );
    git(peer_dir.path(), &["config", "user.name", "Peer Dev"]);
    git(peer_dir.path(), &["config", "user.email", "peer@riffwave.top"]);
    git(peer_dir.path(), &["config", "commit.gpgsign", "false"]);
    write_file(peer_dir.path(), "peer.txt", "from peer\n");
    git(peer_dir.path(), &["add", "peer.txt"]);
    git(peer_dir.path(), &["commit", "-m", "feat: peer commit"]);
    git(peer_dir.path(), &["push", "origin", "main"]);

    // Local repo creates 1 local commit ahead of origin/main and fetches.
    write_file(repo.root(), "local.txt", "local work\n");
    repo.stage_file("local.txt").expect("stage local");
    repo.commit("feat: local commit").expect("local commit");
    repo.fetch(Some("origin"), true).expect("fetch origin");

    // Stage + unstaged modification (`MM`), rename, and Unicode untracked file with spaces.
    write_file(repo.root(), "src/app.rs", "fn main() { println!(\"v2\"); }\n");
    repo.stage_file("src/app.rs").expect("stage app.rs");
    write_file(repo.root(), "src/app.rs", "fn main() { println!(\"v3\"); }\n");
    git(repo.root(), &["mv", "old_name.txt", "new_name.txt"]);
    write_file(repo.root(), "docs/中文 笔记.md", "# 笔记\n");

    let st = repo.status().expect("rich status");
    assert!(!st.is_unborn);
    assert!(!st.is_detached);
    assert_eq!(st.head_branch.as_deref(), Some("main"));
    assert_eq!(st.upstream.as_deref(), Some("origin/main"));
    assert_eq!(st.ahead, 1);
    assert_eq!(st.behind, 1);
    assert_eq!(st.state, RepoOperationState::Clean);

    assert!(st.staged.iter().any(|f| f.path == "src/app.rs" && f.status == FileChangeKind::Modified));
    assert!(st.staged.iter().any(|f| {
        f.path == "new_name.txt"
            && f.original_path.as_deref() == Some("old_name.txt")
            && f.status == FileChangeKind::Renamed
    }));
    assert!(st.unstaged.iter().any(|f| f.path == "src/app.rs" && f.status == FileChangeKind::Modified));
    assert!(st.untracked.iter().any(|f| f.path == "docs/中文 笔记.md"));

    // Verify local & remote branch listing.
    let branches = repo.list_branches().expect("list branches");
    let local_main = branches
        .iter()
        .find(|b| !b.is_remote && b.name == "main")
        .expect("local main branch");
    assert!(local_main.is_current);
    assert_eq!(local_main.ahead, 1);
    assert_eq!(local_main.behind, 1);
    assert!(branches.iter().any(|b| b.is_remote && b.name == "origin/main"));

    // Verify detached HEAD status.
    repo.stage_all().expect("stage remaining");
    repo.commit("chore: clean before detach").expect("clean commit");
    repo.checkout_branch(&c1.oid).expect("detach HEAD");
    let detached = repo.status().expect("detached status");
    assert!(detached.is_detached);
    assert!(detached.head_branch.is_none());
    assert_eq!(detached.head_oid.as_deref(), Some(c1.oid.as_str()));

    // Verify serde roundtrip of RepoStatus & BranchInfo.
    let json = serde_json::to_string(&st).expect("serialize status");
    let roundtrip: core_git::RepoStatus = serde_json::from_str(&json).expect("deserialize status");
    assert_eq!(roundtrip, st);
}

#[test]
fn commit_graph_lanes_refs_pagination_and_search() {
    let (_tmp, repo) = setup_repo();

    write_file(repo.root(), "base.txt", "base\n");
    repo.stage_all().expect("stage");
    let root_commit = repo.commit("chore: root commit").expect("root commit");
    git(repo.root(), &["tag", "-a", "v1.0.0", "-m", "Release 1.0"]);

    // Feature branch diverges from root.
    repo.create_branch("feat/graph", None, true)
        .expect("create feat/graph");
    write_file(repo.root(), "feat.txt", "feature work\n");
    repo.stage_all().expect("stage feat");
    let feat_commit = repo
        .commit("feat(graph): add [rail] layout")
        .expect("feat commit");

    // Advance main independently.
    repo.checkout_branch("main").expect("checkout main");
    write_file(repo.root(), "main.txt", "main work\n");
    repo.stage_all().expect("stage main");
    let main_commit = repo.commit("fix: main pipeline").expect("main commit");

    // Non-fast-forward merge creates a true diamond DAG.
    git(
        repo.root(),
        &["merge", "--no-ff", "feat/graph", "-m", "merge: feat/graph into main"],
    );

    let graph = repo
        .commit_graph(&CommitGraphQuery::default())
        .expect("commit graph");
    assert_eq!(graph.commits.len(), 4);
    assert_eq!(graph.max_lanes, 2);
    assert!(!graph.has_more);

    // Top commit is the merge commit on lane 0 with 2 parent edges.
    let merge_node = &graph.commits[0];
    assert_eq!(merge_node.lane, 0);
    assert_eq!(merge_node.parent_edges.len(), 2);
    assert!(!merge_node.parent_edges[0].is_merge_edge);
    assert!(merge_node.parent_edges[1].is_merge_edge);
    assert!(merge_node.parent_edges[0].parent_row.is_some());
    assert!(merge_node.parent_edges[1].parent_row.is_some());
    assert!(merge_node
        .refs
        .iter()
        .any(|r| r.kind == CommitRefKind::LocalBranch && r.name == "main" && r.is_head));

    // Feature commit has local branch decoration `feat/graph` on a distinct lane from main.
    let feat_node = graph
        .commits
        .iter()
        .find(|c| c.oid == feat_commit.oid)
        .expect("feat node");
    let main_node = graph
        .commits
        .iter()
        .find(|c| c.oid == main_commit.oid)
        .expect("main node");
    assert_ne!(feat_node.lane, main_node.lane);
    assert!(feat_node
        .refs
        .iter()
        .any(|r| r.kind == CommitRefKind::LocalBranch && r.name == "feat/graph"));

    // Annotated tag `v1.0.0` dereferences cleanly onto the root commit.
    let root_node = graph
        .commits
        .iter()
        .find(|c| c.oid == root_commit.oid)
        .expect("root node");
    assert!(root_node
        .refs
        .iter()
        .any(|r| r.kind == CommitRefKind::Tag && r.name == "v1.0.0"));

    // Pagination check.
    let page1 = repo
        .commit_graph(&CommitGraphQuery {
            limit: 2,
            skip: 0,
            ..Default::default()
        })
        .expect("page 1");
    assert_eq!(page1.commits.len(), 2);
    assert!(page1.has_more);

    let page2 = repo
        .commit_graph(&CommitGraphQuery {
            limit: 2,
            skip: 2,
            ..Default::default()
        })
        .expect("page 2");
    assert_eq!(page2.commits.len(), 2);
    assert!(!page2.has_more);
    assert_ne!(page1.commits[0].oid, page2.commits[0].oid);

    // Search with regex metacharacters (`[rail]`) works safely via `--fixed-strings`.
    let by_msg = repo
        .commit_graph(&CommitGraphQuery {
            search: Some("[rail]".into()),
            ..Default::default()
        })
        .expect("search message");
    assert_eq!(by_msg.commits.len(), 1);
    assert_eq!(by_msg.commits[0].oid, feat_commit.oid);

    // Search by short SHA.
    let by_sha = repo
        .commit_graph(&CommitGraphQuery {
            search: Some(main_commit.short_oid.clone()),
            ..Default::default()
        })
        .expect("search short oid");
    assert_eq!(by_sha.commits.len(), 1);
    assert_eq!(by_sha.commits[0].oid, main_commit.oid);

    // Search by file path.
    let by_path = repo
        .commit_graph(&CommitGraphQuery {
            path: Some("feat.txt".into()),
            ..Default::default()
        })
        .expect("search path");
    assert_eq!(by_path.commits.len(), 1);
    assert_eq!(by_path.commits[0].oid, feat_commit.oid);
}

#[test]
fn structured_diff_hunk_and_line_staging_and_discard() {
    let (_tmp, repo) = setup_repo();

    // Build a 25-line file with CRLF endings to verify Windows byte-exact patch application.
    let original: String = (1..=25).map(|i| format!("line {i}\r\n")).collect();
    write_file(repo.root(), "demo.txt", &original);
    repo.stage_all().expect("stage demo");
    let root = repo.commit("init demo").expect("commit demo");

    // Root commit diff works cleanly via `--root`.
    let root_diffs = repo.diff_commit(&root.oid).expect("diff root commit");
    assert_eq!(root_diffs.len(), 1);
    assert_eq!(root_diffs[0].additions, 25);

    // Modify lines near top (hunk 0) and bottom (hunk 1).
    let mut lines: Vec<String> = (1..=25).map(|i| format!("line {i}")).collect();
    lines[1] = "line 2 edited".to_string();
    lines.insert(2, "line 2 extra A".to_string());
    lines.insert(3, "line 2 extra B".to_string());
    lines[24] = "line 23 edited".to_string();
    let modified = format!("{}\r\n", lines.join("\r\n"));
    write_file(repo.root(), "demo.txt", &modified);

    let diffs = repo
        .diff_working_tree(Some("demo.txt"))
        .expect("diff working tree");
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0].hunks.len(), 2);
    assert_eq!(diffs[0].hunks[0].index, 0);
    assert_eq!(diffs[0].hunks[1].index, 1);

    // Stage ONLY hunk 0.
    repo.stage_hunk("demo.txt", 0).expect("stage hunk 0");
    let staged = repo.diff_staged(Some("demo.txt")).expect("diff staged");
    assert_eq!(staged.len(), 1);
    assert_eq!(staged[0].hunks.len(), 1);
    assert!(staged[0].hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Added && l.content == "line 2 extra A"));

    let remaining = repo
        .diff_working_tree(Some("demo.txt"))
        .expect("remaining diff");
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].hunks.len(), 1);
    assert!(remaining[0].hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Added && l.content == "line 23 edited"));

    // Unstage hunk 0 -> back to 2 unstaged hunks and 0 staged diffs.
    repo.unstage_hunk("demo.txt", 0).expect("unstage hunk 0");
    assert!(repo.diff_staged(Some("demo.txt")).expect("staged empty").is_empty());
    assert_eq!(
        repo.diff_working_tree(Some("demo.txt"))
            .expect("unstaged 2 hunks")[0]
            .hunks
            .len(),
        2
    );

    // Line-level staging: stage ONLY `line 2 extra A` from hunk 0.
    let wt_hunk0 = &repo
        .diff_working_tree(Some("demo.txt"))
        .expect("wt diff")[0]
        .hunks[0];
    let idx_extra_a = wt_hunk0
        .lines
        .iter()
        .position(|l| l.kind == DiffLineKind::Added && l.content == "line 2 extra A")
        .expect("find extra A");
    repo.stage_lines("demo.txt", 0, &[idx_extra_a])
        .expect("stage single line");

    let staged_line = repo.diff_staged(Some("demo.txt")).expect("staged line");
    assert_eq!(staged_line[0].additions, 1);
    assert_eq!(staged_line[0].deletions, 0);
    assert!(staged_line[0].hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Added && l.content == "line 2 extra A"));

    // Line-level unstaging: unstage that exact line back out.
    let staged_idx_a = staged_line[0].hunks[0]
        .lines
        .iter()
        .position(|l| l.kind == DiffLineKind::Added && l.content == "line 2 extra A")
        .expect("find staged extra A");
    repo.unstage_lines("demo.txt", 0, &[staged_idx_a])
        .expect("unstage single line");
    assert!(repo.diff_staged(Some("demo.txt")).expect("staged clear").is_empty());

    // Untracked file synthetic diff + discard_file on tracked & untracked files.
    write_file(repo.root(), "scratch.txt", "hello\nworld\n");
    let untracked_diff = repo
        .diff_file("scratch.txt", false)
        .expect("diff untracked")
        .expect("some untracked diff");
    assert_eq!(untracked_diff.status, FileChangeKind::Untracked);
    assert_eq!(untracked_diff.additions, 2);

    repo.discard_file("scratch.txt")
        .expect("discard untracked");
    assert!(!repo.root().join("scratch.txt").exists());

    repo.discard_file("demo.txt").expect("discard tracked");
    assert!(repo
        .diff_working_tree(Some("demo.txt"))
        .expect("clean after discard")
        .is_empty());
}

#[test]
fn three_way_conflict_extraction_resolution_and_diagnostic_handoff() {
    let (_tmp, repo) = setup_repo();

    write_file(
        repo.root(),
        "config.toml",
        "host = \"127.0.0.1\"\nport = 3000\nworkers = 4\n",
    );
    repo.stage_all().expect("stage base");
    repo.commit("chore: base config").expect("commit base");

    repo.create_branch("feature/perf", None, true)
        .expect("create feature/perf");
    write_file(
        repo.root(),
        "config.toml",
        "host = \"127.0.0.1\"\nport = 9090\nworkers = 16\n",
    );
    repo.stage_all().expect("stage theirs");
    repo.commit("feat: high-throughput port 9090")
        .expect("commit theirs");

    repo.checkout_branch("main").expect("back to main");
    write_file(
        repo.root(),
        "config.toml",
        "host = \"127.0.0.1\"\nport = 8080\nworkers = 8\n",
    );
    repo.stage_all().expect("stage ours");
    repo.commit("feat: standard port 8080").expect("commit ours");

    let merge_res = repo.merge_branch("feature/perf").expect("merge branch");
    assert_eq!(merge_res.status, MergeOutcomeStatus::Conflicted);
    assert_eq!(merge_res.conflicted_files, vec!["config.toml".to_string()]);

    let st = repo.status().expect("merging status");
    assert_eq!(st.state, RepoOperationState::Merging);
    assert_eq!(st.conflicted.len(), 1);

    let conflict = repo
        .get_conflict_file("config.toml")
        .expect("extract 3-way conflict");
    assert_eq!(conflict.kind, ConflictKind::BothModified);
    assert!(conflict.base.as_deref().unwrap().contains("port = 3000"));
    assert!(conflict.ours.as_deref().unwrap().contains("port = 8080"));
    assert!(conflict.theirs.as_deref().unwrap().contains("port = 9090"));
    assert_eq!(conflict.hunks.len(), 1);
    assert!(conflict.hunks[0].ours_content.contains("port = 8080"));
    assert!(conflict.hunks[0].theirs_content.contains("port = 9090"));
    // Enriched via `git merge-file --diff3` even when default merge markers omitted base!
    assert!(conflict.hunks[0]
        .base_content
        .as_deref()
        .unwrap()
        .contains("port = 3000"));

    // Bridge to `core_bridge::DiagnosticContext` for AI merge assistance.
    let diag = conflict_to_diagnostic(&conflict);
    match &diag {
        DiagnosticContext::GitConflict(ctx) => {
            assert_eq!(ctx.file_path, "config.toml");
            assert!(ctx.base_snippet.as_deref().unwrap().contains("port = 3000"));
            assert!(ctx.ours_snippet.contains("port = 8080"));
            assert!(ctx.theirs_snippet.contains("port = 9090"));
        }
        other => panic!("expected GitConflict, got {other:?}"),
    }
    let zh_prompt = diag.to_agent_prompt_localized(PromptLocale::ZhCn);
    assert!(zh_prompt.contains("config.toml"));
    assert!(zh_prompt.contains("共同祖先"));

    // Resolve with custom merged output and finish merge commit.
    let resolved = "host = \"127.0.0.1\"\nport = 8080\nworkers = 16\n";
    let preview = conflict.working_tree.as_deref().unwrap();
    assert!(repo.resolve_reviewed_conflict("config.toml", "stale", resolved).is_err());
    assert_eq!(fs::read_to_string(repo.root().join("config.toml")).unwrap(), preview);
    repo.resolve_reviewed_conflict("config.toml", preview, resolved)
        .expect("resolve conflict");
    assert!(repo.list_conflicted_paths().expect("no conflicts").is_empty());
    let merged_commit = repo
        .commit("merge: resolve config.toml keeping port 8080 + 16 workers")
        .expect("commit merge");
    assert!(!merged_commit.oid.is_empty());
    assert_eq!(
        fs::read_to_string(repo.root().join("config.toml")).expect("read resolved"),
        resolved
    );
}

#[test]
fn pro_workflows_amend_branches_and_stashes() {
    let (_tmp, repo) = setup_repo();

    write_file(repo.root(), "README.md", "# RiffWave\n");
    repo.stage_all().expect("stage readme");
    let c1 = repo
        .commit("feat: multiline\n\nwith \"quotes\" and 'single'")
        .expect("commit multiline");

    let amended = repo
        .amend_commit(Some("feat: amended subject"))
        .expect("amend with message");
    assert_ne!(amended.oid, c1.oid);
    assert_eq!(amended.subject, "feat: amended subject");

    // Branch lifecycle: create -> rename -> checkout -> delete.
    let b = repo
        .create_branch("topic/a", None, false)
        .expect("create branch");
    assert_eq!(b.name, "topic/a");
    repo.rename_branch("topic/a", "topic/b")
        .expect("rename branch");
    repo.checkout_branch("topic/b").expect("checkout topic/b");
    repo.checkout_branch("main").expect("back to main");
    repo.delete_branch("topic/b", false).expect("delete branch");
    assert!(!repo
        .list_branches()
        .expect("branches")
        .iter()
        .any(|br| br.name == "topic/b"));

    // Stash lifecycle including untracked file.
    write_file(repo.root(), "README.md", "# RiffWave WIP\n");
    write_file(repo.root(), "wip_untracked.txt", "temp note\n");
    repo.push_stash(Some("save work before switch"), true)
        .expect("stash push");

    let stashes = repo.list_stashes().expect("list stashes");
    assert_eq!(stashes.len(), 1);
    assert_eq!(stashes[0].index, 0);
    assert_eq!(stashes[0].branch.as_deref(), Some("main"));
    assert!(stashes[0].message.contains("save work before switch"));
    assert!(!repo.root().join("wip_untracked.txt").exists());

    repo.pop_stash(0).expect("stash pop");
    assert!(repo.list_stashes().expect("empty stashes").is_empty());
    assert!(repo.root().join("wip_untracked.txt").exists());

    // Push + drop stash.
    repo.push_stash(Some("drop me"), true).expect("push 2");
    assert_eq!(repo.list_stashes().expect("1 stash").len(), 1);
    repo.drop_stash(0).expect("drop stash");
    assert!(repo.list_stashes().expect("0 stashes").is_empty());
}

#[test]
fn interactive_rebase_pick_reword_squash_fixup_drop_and_conflict_recovery() {
    let (_tmp, repo) = setup_repo();

    write_file(repo.root(), "base.txt", "base\n");
    repo.stage_all().expect("stage base");
    let base = repo.commit("chore: base").expect("base commit");

    for i in 1..=5 {
        write_file(repo.root(), &format!("f{i}.txt"), &format!("content {i}\n"));
        repo.stage_all().expect("stage");
        repo.commit(&format!("commit {i}")).expect("commit");
    }

    let mut plan = repo
        .plan_interactive_rebase(Some(&base.oid))
        .expect("plan rebase");
    assert_eq!(plan.len(), 5);
    assert_eq!(plan[0].subject, "commit 1");
    assert_eq!(plan[4].subject, "commit 5");

    // Plan:
    // - commit 1: Reword (standalone reword)
    // - commit 2: Pick
    // - commit 3: Squash into commit 2 with custom combined message
    // - commit 4: Fixup into commit 2+3
    // - commit 5: Drop
    plan[0].action = RebaseAction::Reword;
    plan[0].new_message = Some("commit 1 reworded".into());
    plan[1].action = RebaseAction::Pick;
    plan[2].action = RebaseAction::Squash;
    plan[2].new_message = Some("commits 2+3+4 combined".into());
    plan[3].action = RebaseAction::Fixup;
    plan[4].action = RebaseAction::Drop;

    let outcome = repo
        .execute_interactive_rebase(Some(&base.oid), &plan)
        .expect("execute interactive rebase");
    assert_eq!(outcome.status, RebaseOutcomeStatus::Completed);
    assert!(outcome.conflicted_files.is_empty());

    let after = repo
        .plan_interactive_rebase(Some(&base.oid))
        .expect("post-rebase commits");
    assert_eq!(after.len(), 2);
    assert_eq!(after[0].subject, "commit 1 reworded");
    assert_eq!(after[1].subject, "commits 2+3+4 combined");

    // Verify files: f1..f4 exist, f5 was dropped!
    assert!(repo.root().join("f1.txt").exists());
    assert!(repo.root().join("f2.txt").exists());
    assert!(repo.root().join("f3.txt").exists());
    assert!(repo.root().join("f4.txt").exists());
    assert!(!repo.root().join("f5.txt").exists());

    // Now test interactive rebase conflict pause + resolve + continue!
    let conflict_base = repo
        .commit_graph(&CommitGraphQuery {
            limit: 1,
            ..Default::default()
        })
        .expect("head")
        .commits[0]
        .oid
        .clone();

    write_file(repo.root(), "shared.txt", "step A\n");
    repo.stage_all().expect("stage A");
    repo.commit("step A").expect("commit A");

    write_file(repo.root(), "shared.txt", "step B\n");
    repo.stage_all().expect("stage B");
    repo.commit("step B").expect("commit B");

    // Swap order of A and B so applying B before A triggers a real rebase conflict.
    let mut swap_plan = repo
        .plan_interactive_rebase(Some(&conflict_base))
        .expect("swap plan");
    swap_plan.swap(0, 1);

    let paused = repo
        .execute_interactive_rebase(Some(&conflict_base), &swap_plan)
        .expect("paused rebase");
    assert_eq!(paused.status, RebaseOutcomeStatus::StoppedOnConflict);
    assert_eq!(paused.conflicted_files, vec!["shared.txt".to_string()]);
    assert_eq!(
        repo.status().expect("rebasing status").state,
        RepoOperationState::Rebasing
    );

    // Abort restores clean state cleanly.
    repo.rebase_abort().expect("abort rebase");
    assert_eq!(
        repo.status().expect("clean after abort").state,
        RepoOperationState::Clean
    );
}

#[test]
fn changelist_persistence_sync_and_selective_commit() {
    let (_tmp, repo) = setup_repo();

    write_file(repo.root(), "init.txt", "init\n");
    repo.stage_all().expect("stage init");
    repo.commit("init").expect("commit init");

    write_file(repo.root(), "auth.rs", "pub fn login() {}\n");
    write_file(repo.root(), "ui.rs", "pub fn render() {}\n");
    write_file(repo.root(), "metrics.rs", "pub fn record() {}\n");

    let synced = repo.sync_changelists().expect("sync changelists");
    assert_eq!(synced.len(), 1);
    assert!(synced[0].is_default);
    assert_eq!(synced[0].files.len(), 3);

    let auth_cl = repo
        .create_changelist("Auth Refactor")
        .expect("create changelist");
    let renamed = repo
        .rename_changelist(&auth_cl.id, "Auth Module")
        .expect("rename changelist");
    assert_eq!(renamed.title, "Auth Module");

    repo.move_file_to_changelist("auth.rs", &auth_cl.id)
        .expect("move auth.rs");

    // Re-open repo from scratch to verify persistence in `.git/riffwave-changelists.json`.
    let reopened = discover_repo(repo.root()).expect("reopen repo");
    assert!(reopened.changelists_path().exists());
    let loaded = reopened.load_changelists().expect("load persisted");
    assert_eq!(loaded.len(), 2);
    let auth_loaded = loaded.iter().find(|c| c.id == auth_cl.id).expect("auth cl");
    assert_eq!(auth_loaded.files, vec!["auth.rs".to_string()]);

    // Selective commit of ONLY `auth.rs` leaves `ui.rs` and `metrics.rs` untouched.
    let commit = reopened
        .commit_changelist(&auth_cl.id, "feat(auth): add login")
        .expect("commit changelist");
    assert_eq!(commit.subject, "feat(auth): add login");

    let st = reopened.status().expect("status after selective commit");
    assert!(st.staged.is_empty());
    assert!(st.untracked.iter().any(|f| f.path == "ui.rs"));
    assert!(st.untracked.iter().any(|f| f.path == "metrics.rs"));
    assert!(!st.untracked.iter().any(|f| f.path == "auth.rs"));

    // Move `ui.rs` into auth_cl, then delete auth_cl -> `ui.rs` migrates back to default!
    reopened
        .move_file_to_changelist("ui.rs", &auth_cl.id)
        .expect("move ui.rs");
    let after_del = reopened
        .delete_changelist(&auth_cl.id)
        .expect("delete custom changelist");
    assert_eq!(after_del.len(), 1);
    assert!(after_del[0].is_default);
    assert!(after_del[0].files.contains(&"ui.rs".to_string()));

    // Deleting the default changelist is rejected.
    assert!(reopened.delete_changelist("default").is_err());
}

#[test]
fn shadow_checkpoints_zero_pollution_diff_and_lossless_restore() {
    let (_tmp, repo) = setup_repo();

    write_file(repo.root(), ".gitignore", "ignored.log\nbuild_cache/\n");
    write_file(repo.root(), "src/main.rs", "fn main() { println!(\"v1\"); }\n");
    write_file(repo.root(), "keep.txt", "keep me safe\n");
    write_file(repo.root(), "staged.txt", "original staged\n");
    repo.stage_all().expect("stage base");
    let base_commit = repo.commit("chore: baseline").expect("commit baseline");

    // Prepare realistic dirty developer state:
    // 1. Staged modification in real `.git/index`
    write_file(repo.root(), "staged.txt", "carefully staged change\n");
    repo.stage_file("staged.txt").expect("stage staged.txt");
    // 2. Unstaged modification
    write_file(repo.root(), "src/main.rs", "fn main() { println!(\"v1_wip\"); }\n");
    // 3. Untracked source note
    write_file(repo.root(), "notes.md", "before AI refactor\n");
    // 4. Ignored build cache & local log
    write_file(repo.root(), "ignored.log", "secret local runtime log\n");
    write_file(repo.root(), "build_cache/out.bin", "cached artifact\n");

    let head_before = git(repo.root(), &["rev-parse", "HEAD"]);
    let index_before = fs::read(repo.git_dir().join("index")).expect("read real index");
    let status_before = repo.status().expect("status before checkpoint");

    // Create Shadow Checkpoint!
    let cp = repo
        .create_checkpoint("Before AI Refactor")
        .expect("create shadow checkpoint");
    assert!(cp.ref_name.starts_with(SHADOW_CHECKPOINT_PREFIX));
    assert_eq!(cp.label, "Before AI Refactor");
    assert_eq!(cp.base_head_oid.as_deref(), Some(base_commit.oid.as_str()));

    // Verify ZERO pollution of HEAD, real `.git/index`, working tree status, and commit graph!
    assert_eq!(git(repo.root(), &["rev-parse", "HEAD"]), head_before);
    assert_eq!(
        fs::read(repo.git_dir().join("index")).expect("read real index after"),
        index_before,
        "real .git/index must never be modified by shadow checkpoints"
    );
    assert_eq!(repo.status().expect("status after checkpoint"), status_before);

    let graph = repo
        .commit_graph(&CommitGraphQuery::default())
        .expect("graph excludes shadow checkpoints");
    assert_eq!(graph.commits.len(), 1);
    assert!(!graph.commits.iter().any(|c| c.oid == cp.commit_oid));

    let listed = repo.list_checkpoints().expect("list checkpoints");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].ref_name, cp.ref_name);
    assert_eq!(listed[0].tree_oid, cp.tree_oid);

    // Simulate an AI agent making sweeping destructive edits + adding untracked files.
    write_file(repo.root(), "src/main.rs", "BROKEN SYNTAX {{{{\n");
    fs::remove_file(repo.root().join("keep.txt")).expect("delete keep.txt");
    fs::remove_file(repo.root().join("notes.md")).expect("delete notes.md");
    write_file(repo.root(), "ai_junk/hallucinated.rs", "fn nope() {}\n");
    write_file(repo.root(), "ignored.log", "updated ignored log\n");

    // Diff checkpoint vs working tree sees every single change (including untracked AI junk!).
    let cp_diff = repo
        .diff_checkpoint(&cp.ref_name)
        .expect("diff checkpoint vs working tree");
    let diff_paths: Vec<&str> = cp_diff.iter().map(|d| d.path.as_str()).collect();
    assert!(diff_paths.contains(&"src/main.rs"));
    assert!(diff_paths.contains(&"keep.txt"));
    assert!(diff_paths.contains(&"notes.md"));
    assert!(diff_paths.contains(&"ai_junk/hallucinated.rs"));

    // One-click lossless restore!
    let restored = repo
        .restore_checkpoint(&cp.ref_name)
        .expect("restore shadow checkpoint");
    assert!(restored.restored_files >= 4);
    assert_eq!(restored.removed_files, 1);

    // Verify exact file restoration, cleanup of AI junk, preservation of ignored files & HEAD & index!
    assert_eq!(
        fs::read_to_string(repo.root().join("src/main.rs")).expect("read main.rs"),
        "fn main() { println!(\"v1_wip\"); }\n"
    );
    assert_eq!(
        fs::read_to_string(repo.root().join("keep.txt")).expect("read keep.txt"),
        "keep me safe\n"
    );
    assert_eq!(
        fs::read_to_string(repo.root().join("notes.md")).expect("read notes.md"),
        "before AI refactor\n"
    );
    assert!(!repo.root().join("ai_junk/hallucinated.rs").exists());
    assert!(!repo.root().join("ai_junk").exists());
    assert_eq!(
        fs::read_to_string(repo.root().join("ignored.log")).expect("read ignored.log"),
        "updated ignored log\n"
    );
    assert!(repo.root().join("build_cache/out.bin").exists());
    assert_eq!(git(repo.root(), &["rev-parse", "HEAD"]), head_before);
    assert_eq!(
        fs::read(repo.git_dir().join("index")).expect("real index untouched after restore"),
        index_before
    );
    assert!(repo
        .diff_checkpoint(&cp.ref_name)
        .expect("diff empty after restore")
        .is_empty());

    // Cleanup checkpoint ref.
    repo.delete_checkpoint(&cp.ref_name)
        .expect("delete checkpoint");
    assert!(repo.list_checkpoints().expect("checkpoints empty").is_empty());
}

#[test]
fn edge_cases_partial_unstage_new_file_rebase_continue_mid_conflict_checkpoint_and_staged_isolation() {
    let (_tmp, repo) = setup_repo();

    // 1. Shadow checkpoint works cleanly even on an unborn repo (0 commits).
    write_file(repo.root(), "draft.txt", "unborn draft\n");
    let unborn_cp = repo
        .create_checkpoint("Unborn Repo Snapshot")
        .expect("unborn checkpoint");
    assert!(unborn_cp.base_head_oid.is_none());
    write_file(repo.root(), "draft.txt", "ruined\n");
    repo.restore_checkpoint(&unborn_cp.ref_name)
        .expect("restore unborn checkpoint");
    assert_eq!(
        fs::read_to_string(repo.root().join("draft.txt")).expect("read draft"),
        "unborn draft\n"
    );

    // Commit baseline.
    repo.stage_all().expect("stage baseline");
    let base = repo.commit("chore: baseline").expect("commit baseline");

    // 2. Partial line unstaging on a newly staged file (`new file mode 100644`).
    write_file(repo.root(), "brand_new.txt", "alpha\nbeta\ngamma\n");
    repo.stage_file("brand_new.txt").expect("stage new file");
    repo.unstage_lines("brand_new.txt", 0, &[1])
        .expect("unstage single line from newly staged file");
    let staged_new = repo
        .diff_staged(Some("brand_new.txt"))
        .expect("staged diff of partial new file");
    assert_eq!(staged_new.len(), 1);
    assert_eq!(staged_new[0].additions, 2);
    let unstaged_new = repo
        .diff_working_tree(Some("brand_new.txt"))
        .expect("unstaged diff of partial new file");
    assert_eq!(unstaged_new.len(), 1);
    assert!(unstaged_new[0].hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Added && l.content == "beta"));
    repo.unstage_file("brand_new.txt").expect("unstage new file");
    repo.discard_file("brand_new.txt").expect("discard new file");

    // 3. `commit_changelist` preserves unrelated files already staged in `.git/index`.
    write_file(repo.root(), "unrelated_staged.txt", "keep staged\n");
    repo.stage_file("unrelated_staged.txt")
        .expect("stage unrelated");
    write_file(repo.root(), "feature_only.txt", "commit via cl\n");
    let cl = repo.create_changelist("Feature Only").expect("create cl");
    repo.move_file_to_changelist("feature_only.txt", &cl.id)
        .expect("assign file");
    repo.commit_changelist(&cl.id, "feat: isolated changelist commit")
        .expect("commit changelist");
    let st_after_cl = repo.status().expect("status after cl commit");
    assert!(st_after_cl
        .staged
        .iter()
        .any(|f| f.path == "unrelated_staged.txt"));
    repo.unstage_file("unrelated_staged.txt")
        .expect("unstage unrelated");
    repo.discard_file("unrelated_staged.txt")
        .expect("discard unrelated");

    // 4. Short-SHA search respects pagination (`skip: 1` returns empty).
    let skipped_sha = repo
        .commit_graph(&CommitGraphQuery {
            search: Some(base.short_oid.clone()),
            skip: 1,
            ..Default::default()
        })
        .expect("skipped sha query");
    assert!(skipped_sha.commits.is_empty());

    // 5. Rebase conflict -> mid-conflict Shadow Checkpoint -> resolve -> `rebase_continue` completes!
    let rbase = repo
        .commit_graph(&CommitGraphQuery {
            limit: 1,
            ..Default::default()
        })
        .expect("head")
        .commits[0]
        .oid
        .clone();
    write_file(repo.root(), "seq.txt", "one\n");
    repo.stage_all().expect("stage one");
    repo.commit("step one").expect("commit one");
    write_file(repo.root(), "seq.txt", "two\n");
    repo.stage_all().expect("stage two");
    repo.commit("step two").expect("commit two");

    let mut plan = repo
        .plan_interactive_rebase(Some(&rbase))
        .expect("plan swap");
    plan.swap(0, 1);
    let paused = repo
        .execute_interactive_rebase(Some(&rbase), &plan)
        .expect("pause on conflict");
    assert_eq!(paused.status, RebaseOutcomeStatus::StoppedOnConflict);

    // Shadow checkpoint succeeds cleanly even mid-conflict!
    let mid_cp = repo
        .create_checkpoint("Mid Rebase Conflict")
        .expect("mid-conflict checkpoint");
    assert!(mid_cp.ref_name.starts_with(SHADOW_CHECKPOINT_PREFIX));

    // Resolve using `resolve_conflict_theirs` and continue rebase to completion.
    repo.resolve_conflict_theirs("seq.txt")
        .expect("resolve theirs");
    let cont1 = repo.rebase_continue().expect("rebase continue 1");
    if cont1.status == RebaseOutcomeStatus::StoppedOnConflict {
        repo.resolve_conflict_ours("seq.txt")
            .expect("resolve ours on step 2");
        let cont2 = repo.rebase_continue().expect("rebase continue 2");
        assert_eq!(cont2.status, RebaseOutcomeStatus::Completed);
    } else {
        assert_eq!(cont1.status, RebaseOutcomeStatus::Completed);
    }
    assert_eq!(
        repo.status().expect("clean after rebase_continue").state,
        RepoOperationState::Clean
    );
}

#[test]
fn interactive_rebase_squash_drop_squash_and_option_injection_guard() {
    let (_tmp, repo) = setup_repo();

    write_file(repo.root(), "root.txt", "root\n");
    repo.stage_all().expect("stage root");
    let base = repo.commit("chore: root").expect("commit root");

    for (name, file) in [
        ("commit A", "a.txt"),
        ("commit B", "b.txt"),
        ("commit C", "c.txt"),
        ("commit D", "d.txt"),
    ] {
        write_file(repo.root(), file, &format!("{name}\n"));
        repo.stage_all().expect("stage");
        repo.commit(name).expect("commit");
    }

    // Real-git verification of `pick A -> squash B (msg1) -> drop C -> squash D (msg2)`:
    // Git's sequencer (`is_final_fixup`) skips `drop C`, batching B and D into a single
    // `GIT_EDITOR` invocation so the resulting commit receives `msg2` with a/b/d kept and c dropped.
    let mut plan = repo
        .plan_interactive_rebase(Some(&base.oid))
        .expect("plan 4 commits");
    assert_eq!(plan.len(), 4);
    plan[0].action = RebaseAction::Pick;
    plan[1].action = RebaseAction::Squash;
    plan[1].new_message = Some("first squash A+B".into());
    plan[2].action = RebaseAction::Drop;
    plan[3].action = RebaseAction::Squash;
    plan[3].new_message = Some("second squash A+B+D".into());

    let res = repo
        .execute_interactive_rebase(Some(&base.oid), &plan)
        .expect("execute squash-drop-squash rebase");
    assert_eq!(res.status, RebaseOutcomeStatus::Completed);

    let after = repo
        .plan_interactive_rebase(Some(&base.oid))
        .expect("commits after squash-drop-squash");
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].subject, "second squash A+B+D");
    assert!(repo.root().join("a.txt").exists());
    assert!(repo.root().join("b.txt").exists());
    assert!(!repo.root().join("c.txt").exists());
    assert!(repo.root().join("d.txt").exists());

    // Also verify `pick -> squash (msg1) -> drop -> pick -> squash (msg2)` runs TWO editor calls cleanly!
    let base2 = after[0].oid.clone();
    for (name, file) in [
        ("p1", "p1.txt"),
        ("p2", "p2.txt"),
        ("p3", "p3.txt"),
        ("p4", "p4.txt"),
        ("p5", "p5.txt"),
    ] {
        write_file(repo.root(), file, &format!("{name}\n"));
        repo.stage_all().expect("stage");
        repo.commit(name).expect("commit");
    }
    let mut plan2 = repo
        .plan_interactive_rebase(Some(&base2))
        .expect("plan 5 commits");
    plan2[0].action = RebaseAction::Pick;
    plan2[1].action = RebaseAction::Squash;
    plan2[1].new_message = Some("group one p1+p2".into());
    plan2[2].action = RebaseAction::Drop;
    plan2[3].action = RebaseAction::Pick;
    plan2[4].action = RebaseAction::Squash;
    plan2[4].new_message = Some("group two p4+p5".into());
    let res2 = repo
        .execute_interactive_rebase(Some(&base2), &plan2)
        .expect("execute two-group squash-drop-pick-squash rebase");
    assert_eq!(res2.status, RebaseOutcomeStatus::Completed);
    let after2 = repo
        .plan_interactive_rebase(Some(&base2))
        .expect("commits after two-group rebase");
    assert_eq!(after2.len(), 2);
    assert_eq!(after2[0].subject, "group one p1+p2");
    assert_eq!(after2[1].subject, "group two p4+p5");
    assert!(!repo.root().join("p3.txt").exists());

    // Option-injection rejection across all ref/branch/remote/oid IPC methods.
    assert!(repo.create_branch("--orphan", None, false).is_err());
    assert!(repo.create_branch("ok-branch", Some("--all"), false).is_err());
    assert!(repo.checkout_branch("--detach").is_err());
    assert!(repo.delete_branch("--all", false).is_err());
    assert!(repo.rename_branch("-m", "new").is_err());
    assert!(repo.merge_branch("--allow-unrelated-histories").is_err());
    assert!(repo.fetch(Some("--upload-pack=calc"), false).is_err());
    assert!(repo.pull(Some("--upload-pack=calc"), None, false).is_err());
    assert!(repo.pull(Some("origin"), Some("--all"), false).is_err());
    assert!(repo.push(Some("--receive-pack=calc"), None, false, false).is_err());
    assert!(repo.push(Some("origin"), Some("--delete"), false, false).is_err());
    assert!(repo.diff_commit("--all").is_err());
    assert!(repo
        .commit_graph(&CommitGraphQuery {
            branch: Some("--all".into()),
            ..Default::default()
        })
        .is_err());
    assert!(repo.plan_interactive_rebase(Some("--exec=calc")).is_err());
    assert!(repo
        .execute_interactive_rebase(Some("--exec=calc"), &after)
        .is_err());
}

#[test]
fn rebased_parity_commit_inspect_cherry_pick_revert_reset_tags_stash_blame_history_reflog() {
    let (_tmp, repo) = setup_repo();

    write_file(repo.root(), "app.rs", "fn v1() {}\nfn keep() {}\n");
    repo.stage_all().expect("stage c1");
    let c1 = repo.commit("feat: initial app").expect("commit c1");

    // Head commit message helper
    assert_eq!(
        repo.head_commit_message().expect("head msg").as_deref(),
        Some("feat: initial app")
    );

    // Commit files & single-file diff on root commit
    let c1_files = repo.commit_files(&c1.oid).expect("c1 files");
    assert_eq!(c1_files.len(), 1);
    assert_eq!(c1_files[0].path, "app.rs");
    assert_eq!(c1_files[0].additions, 2);
    let c1_diff = repo
        .commit_file_diff(&c1.oid, "app.rs")
        .expect("c1 diff")
        .expect("has diff");
    assert_eq!(c1_diff.additions, 2);

    // Create annotated & lightweight tags
    let t1 = repo
        .create_tag("v0.1.0", Some(&c1.oid), Some("Initial release"))
        .expect("create annotated tag");
    assert!(t1.is_annotated);
    let t2 = repo
        .create_tag("v0.1.0-light", None, None)
        .expect("create light tag");
    assert!(!t2.is_annotated);
    assert_eq!(repo.list_tags().expect("list tags").len(), 2);
    repo.delete_tag("v0.1.0-light").expect("delete tag");
    assert_eq!(repo.list_tags().expect("list tags 2").len(), 1);

    // Feature branch for cherry-pick & compare
    repo.create_branch("feat/extra", None, true)
        .expect("create feat/extra");
    write_file(repo.root(), "extra.rs", "pub fn extra() -> i32 { 42 }\n");
    repo.stage_all().expect("stage extra");
    let c_extra = repo.commit("feat: add extra module").expect("commit extra");

    // Back to main, compare refs, cherry-pick, revert
    repo.checkout_branch("main").expect("back to main");
    let cmp_files = repo
        .compare_refs_files("main", Some("feat/extra"))
        .expect("compare main..feat/extra");
    assert_eq!(cmp_files.len(), 1);
    assert_eq!(cmp_files[0].path, "extra.rs");

    let cp_out = repo.cherry_pick(&c_extra.oid).expect("cherry-pick extra");
    assert_eq!(cp_out.status, core_git::OperationOutcomeStatus::Completed);
    assert!(repo.root().join("extra.rs").exists());

    let rev_out = repo
        .revert_commit(cp_out.head_oid.as_deref().unwrap())
        .expect("revert cherry-pick");
    assert_eq!(rev_out.status, core_git::OperationOutcomeStatus::Completed);
    assert!(!repo.root().join("extra.rs").exists());

    // File history & blame on app.rs
    write_file(repo.root(), "app.rs", "fn v2() {}\nfn keep() {}\n");
    repo.stage_all().expect("stage v2");
    let c2 = repo.commit("refactor: update v1 to v2").expect("commit c2");

    let hist = repo.file_history("app.rs", 20).expect("file history");
    assert_eq!(hist.len(), 2);
    assert_eq!(hist[0].oid, c2.oid);
    assert_eq!(hist[1].oid, c1.oid);

    let blame = repo.blame_file("app.rs", None).expect("blame app.rs");
    assert_eq!(blame.len(), 2);
    assert_eq!(blame[0].oid, c2.oid);
    assert_eq!(blame[0].content, "fn v2() {}");
    assert_eq!(blame[1].oid, c1.oid);
    assert_eq!(blame[1].content, "fn keep() {}");

    // Discard single hunk in working tree
    write_file(repo.root(), "app.rs", "fn v2_dirty() {}\nfn keep() {}\n");
    repo.discard_hunk("app.rs", 0).expect("discard hunk 0");
    assert_eq!(
        fs::read_to_string(repo.root().join("app.rs")).expect("read after discard hunk"),
        "fn v2() {}\nfn keep() {}\n"
    );

    // Stash preview & branch from stash
    write_file(repo.root(), "app.rs", "fn v3_stashed() {}\nfn keep() {}\n");
    repo.push_stash(Some("wip v3"), true).expect("push stash");
    let sfiles = repo.stash_files(0).expect("stash files");
    assert_eq!(sfiles.len(), 1);
    assert_eq!(sfiles[0].path, "app.rs");
    let sdiff = repo
        .stash_file_diff(0, "app.rs")
        .expect("stash file diff")
        .expect("has stash diff");
    assert_eq!(sdiff.additions, 1);
    repo.branch_from_stash(0, "from-stash")
        .expect("branch from stash");
    assert_eq!(
        repo.status().expect("status").head_branch.as_deref(),
        Some("from-stash")
    );
    repo.discard_file("app.rs").expect("discard stashed change");
    repo.checkout_branch("main").expect("back to main");

    // Reflog & Soft Reset
    let reflog = repo.list_reflog(20).expect("list reflog");
    assert!(!reflog.is_empty());
    repo.reset_to(&c1.oid, core_git::ResetMode::Soft)
        .expect("soft reset to c1");
    assert_eq!(
        repo.status().expect("status after soft reset").head_oid.as_deref(),
        Some(c1.oid.as_str())
    );

    // Option injection guards on new methods
    assert!(repo.create_tag("--delete", None, None).is_err());
    assert!(repo.cherry_pick("--abort").is_err());
    assert!(repo.revert_commit("--no-commit").is_err());
    assert!(repo.reset_to("--hard", core_git::ResetMode::Mixed).is_err());
    assert!(repo.rebase_onto_branch("--exec=calc").is_err());
}

#[test]
fn enterprise_rebased_worktrees_history_surgery_remotes_patches_config_and_filters() {
    // 1. `init_repository`
    let tmp = TempDir::new().expect("tempdir");
    let repo = core_git::init_repository(tmp.path(), Some("main")).expect("git init");
    git(repo.root(), &["config", "user.name", "RiffWave Tester"]);
    git(repo.root(), &["config", "user.email", "tester@riffwave.dev"]);
    git(repo.root(), &["config", "commit.gpgsign", "false"]);

    // 2. Repo config snapshot & safe allowlist update
    let cfg = repo.get_repo_config().expect("get config");
    assert_eq!(cfg.user_name.as_deref(), Some("RiffWave Tester"));
    let cfg2 = repo
        .set_repo_config("pull.rebase", "true")
        .expect("set pull.rebase");
    assert_eq!(cfg2.pull_rebase.as_deref(), Some("true"));
    assert!(repo.set_repo_config("core.sshCommand", "evil").is_err());

    // 3. Commits + Uncommit + Reword (HEAD & ancestor) + Squash + Drop + Fixup
    write_file(repo.root(), "base.txt", "line1\nline2\n");
    repo.stage_all().expect("stage base");
    let c0 = repo.commit("chore: root commit").expect("c0");

    write_file(repo.root(), "a.txt", "alpha\n");
    repo.stage_all().expect("stage a");
    let c1 = repo.commit("feat: add a").expect("c1");

    write_file(repo.root(), "b.txt", "beta\n");
    repo.stage_all().expect("stage b");
    let c2 = repo.commit("feat: add b").expect("c2");

    write_file(repo.root(), "c.txt", "gamma\n");
    repo.stage_all().expect("stage c");
    let _c3 = repo.commit("feat: add c").expect("c3");

    // Uncommit HEAD (`c3`) -> returns message and keeps `c.txt` staged!
    let undone_msg = repo.uncommit_head().expect("uncommit head");
    assert_eq!(undone_msg, "feat: add c");
    assert!(repo.status().expect("st").staged.iter().any(|f| f.path == "c.txt"));
    let c3 = repo.commit("feat: add c restored").expect("recommit c3");

    // Reword an ancestor commit (`c1`) cleanly!
    let rw = repo
        .reword_commit(&c1.oid, "feat: add alpha (reworded)")
        .expect("reword ancestor");
    assert_eq!(rw.status, RebaseOutcomeStatus::Completed);
    let g_after_rw = repo.commit_graph(&CommitGraphQuery::default()).expect("graph");
    assert!(g_after_rw
        .commits
        .iter()
        .any(|n| n.subject == "feat: add alpha (reworded)"));

    // Squash the top 2 commits (`c2'` and `c3'`)
    let top2 = vec![
        g_after_rw.commits[0].oid.clone(),
        g_after_rw.commits[1].oid.clone(),
    ];
    let sq = repo
        .squash_commits(&top2, "feat: combined beta + gamma")
        .expect("squash 2 commits");
    assert_eq!(sq.status, RebaseOutcomeStatus::Completed);
    let g_after_sq = repo.commit_graph(&CommitGraphQuery::default()).expect("graph sq");
    assert_eq!(g_after_sq.commits[0].subject, "feat: combined beta + gamma");
    assert_eq!(g_after_sq.commits.len(), 3); // root + alpha + combined

    // Fixup commit targeting root
    write_file(repo.root(), "base.txt", "line1\nline2\nline3\n");
    repo.stage_all().expect("stage fixup");
    let fx = repo.commit_fixup(&c0.oid, false).expect("fixup commit");
    assert!(fx.subject.starts_with("fixup!"));

    // Drop the fixup commit directly from log
    let dr = repo.drop_commits(&[fx.oid]).expect("drop fixup");
    assert_eq!(dr.status, RebaseOutcomeStatus::Completed);
    assert_eq!(
        repo.commit_graph(&CommitGraphQuery::default())
            .expect("graph drop")
            .commits
            .len(),
        3
    );

    // 4. Patch export, check & apply
    let patch_text = repo
        .export_commit_patch(&g_after_sq.commits[0].oid)
        .expect("export patch");
    assert!(patch_text.contains("b.txt") || patch_text.contains("c.txt"));
    write_file(repo.root(), "base.txt", "line1\nline2\npatched\n");
    let work_patch = repo.export_working_patch(false).expect("export working patch");
    repo.discard_file("base.txt").expect("discard base");
    let check_res = repo.apply_patch(&work_patch, true, false).expect("check patch");
    assert!(check_res.ok);
    let apply_res = repo.apply_patch(&work_patch, false, false).expect("apply patch");
    assert!(apply_res.ok);
    assert!(fs::read_to_string(repo.root().join("base.txt"))
        .unwrap()
        .contains("patched"));

    // 5. Selective file stash & clear stashes
    write_file(repo.root(), "a.txt", "alpha modified\n");
    repo.stash_push_paths(&["base.txt".into()], Some("only base"), false)
        .expect("stash only base.txt");
    assert!(fs::read_to_string(repo.root().join("a.txt"))
        .unwrap()
        .contains("alpha modified"));
    assert_eq!(repo.list_stashes().expect("1 stash").len(), 1);
    repo.clear_stashes().expect("clear stashes");
    assert!(repo.list_stashes().expect("0 stashes").is_empty());
    repo.discard_file("a.txt").expect("discard a");

    // 6. Diff options (`ignore_whitespace`, `context_lines`)
    write_file(repo.root(), "base.txt", "line1   \nline2\n");
    let diff_ws = repo
        .diff_file_with_options("base.txt", false, true, 5)
        .expect("diff -w");
    assert!(diff_ws.is_none());
    repo.discard_file("base.txt").expect("discard ws");

    // 7. Ignore rules (`.gitignore` & `.git/info/exclude`)
    repo.add_ignore_rule("*.tmp", false).expect("add gitignore");
    repo.add_ignore_rule("local.secret", true)
        .expect("add info/exclude");
    assert!(fs::read_to_string(repo.root().join(".gitignore"))
        .unwrap()
        .contains("*.tmp"));
    assert!(fs::read_to_string(repo.git_dir().join("info/exclude"))
        .unwrap()
        .contains("local.secret"));
    repo.discard_file(".gitignore").expect("cleanup gitignore");

    // 8. Remotes CRUD & Merged Branches Cleanup
    repo.add_remote("upstream", "https://example.com/a.git")
        .expect("add remote");
    repo.set_remote_url("upstream", "https://example.com/b.git")
        .expect("set url");
    repo.rename_remote("upstream", "origin")
        .expect("rename remote");
    assert_eq!(repo.list_remotes().expect("remotes").len(), 1);
    repo.remove_remote("origin").expect("remove remote");
    assert!(repo.list_remotes().expect("remotes empty").is_empty());

    repo.create_branch("feat/done", None, false)
        .expect("create merged branch");
    let merged = repo.list_merged_local_branches().expect("merged list");
    assert!(merged.contains(&"feat/done".to_string()));
    repo.delete_branch("feat/done", false).expect("delete merged");

    // 9. Worktrees lifecycle: add -> list -> lock -> unlock -> remove -> prune
    let wt_parent = TempDir::new().expect("wt parent");
    let wt_path = wt_parent.path().join("wt-feature");
    let wt_path_str = wt_path.to_string_lossy().to_string();
    let created_wt = repo
        .add_worktree(&wt_path_str, Some("wt/branch"), None, false)
        .expect("add worktree");
    assert_eq!(created_wt.branch.as_deref(), Some("wt/branch"));
    assert_eq!(repo.list_worktrees().expect("list wt").len(), 2);

    repo.lock_worktree(&wt_path_str, Some("active task"))
        .expect("lock wt");
    assert!(repo
        .list_worktrees()
        .expect("list locked")
        .iter()
        .any(|w| w.is_locked));
    repo.unlock_worktree(&wt_path_str).expect("unlock wt");
    repo.remove_worktree(&wt_path_str, true).expect("remove wt");
    let _ = repo.prune_worktrees().expect("prune wt");
    assert_eq!(repo.list_worktrees().expect("1 wt left").len(), 1);

    // 10. Graph advanced query flags (`no_merges`, `first_parent`, `regex_search`)
    let regex_g = repo
        .commit_graph(&CommitGraphQuery {
            search: Some("^feat:.*combined".into()),
            regex_search: true,
            no_merges: true,
            first_parent: true,
            ..Default::default()
        })
        .expect("regex graph");
    assert_eq!(regex_g.commits.len(), 1);
    let _ = (c2, c3);
}

#[test]
fn discard_lines_with_options_full_file_reverts_only_targeted_block() {
    let (_tmp, repo) = setup_repo();

    let original = (1..=30)
        .map(|i| format!("line {i}"))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    write_file(repo.root(), "demo.txt", &original);
    repo.stage_all().expect("stage original");
    repo.commit("chore: base").expect("commit base");

    let modified = (1..=30)
        .map(|i| match i {
            4 => "line 4 CHANGED A".to_string(),
            22 => "line 22 CHANGED B".to_string(),
            _ => format!("line {i}"),
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    write_file(repo.root(), "demo.txt", &modified);

    // Full-file diff (`-U5000`) merges both edits into hunk 0 with two distinct blocks.
    let full_diff = repo
        .diff_file_with_options("demo.txt", false, false, 5000)
        .expect("full diff")
        .expect("some diff");
    assert_eq!(full_diff.hunks.len(), 1);

    let block_b_indices: Vec<usize> = full_diff.hunks[0]
        .lines
        .iter()
        .enumerate()
        .filter(|(_, l)| {
            l.kind != DiffLineKind::Context
                && (l.content == "line 22" || l.content == "line 22 CHANGED B")
        })
        .map(|(idx, _)| idx)
        .collect();
    assert_eq!(block_b_indices.len(), 2);

    // Replace/revert ONLY block B (Winc `»` button) while keeping block A intact!
    repo.discard_lines_with_options("demo.txt", 0, &block_b_indices, false, 5000)
        .expect("discard only block B");

    let after = fs::read_to_string(repo.root().join("demo.txt")).expect("read after");
    assert!(after.contains("line 4 CHANGED A\n"), "block A must remain");
    assert!(after.contains("line 22\n"), "block B must be reverted");
    assert!(!after.contains("line 22 CHANGED B"), "block B edit must be gone");
}





#[test]
fn checkpoint_review_undo_preserves_staging_and_rejects_stale_views() {
    let (_tmp, repo) = setup_repo();
    let path = "src/价格 单.txt";
    let original = (1..=30).map(|i| format!("item {i}\n")).collect::<String>();
    write_file(repo.root(), path, &original);
    repo.stage_all().unwrap();
    repo.commit("init").unwrap();
    let staged = original.replace("item 14", "staged");
    write_file(repo.root(), path, &staged);
    repo.stage_all().unwrap();
    let cp = repo.create_checkpoint("审阅起点").unwrap();
    let changed = staged.replace("item 2\n", "first\n").replace("item 28", "last");
    write_file(repo.root(), path, &changed);
    write_file(repo.root(), "new.txt", "new");
    let (version, files) = repo.review_checkpoint(&cp.ref_name).unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(files.iter().find(|f| f.path == path).unwrap().hunks.len(), 2);
    write_file(repo.root(), "new.txt", "later");
    assert!(repo.undo_checkpoint_review(&cp.ref_name, &version, Some((path, 0))).is_err());
    assert!(repo.undo_checkpoint_review(&cp.ref_name, &version, None).is_err());
    assert_eq!(fs::read_to_string(repo.root().join(path)).unwrap(), changed);
    let (version, _) = repo.review_checkpoint(&cp.ref_name).unwrap();
    let backup = repo.undo_checkpoint_review(&cp.ref_name, &version, Some((path, 0))).unwrap();
    assert_eq!(fs::read_to_string(repo.root().join(path)).unwrap(), staged.replace("item 28", "last"));
    assert_eq!(repo.show_file_at_ref(Some(&backup), path).unwrap().unwrap(), changed);
    let (version, _) = repo.review_checkpoint(&cp.ref_name).unwrap();
    repo.undo_checkpoint_review(&cp.ref_name, &version, None).unwrap();
    assert!(!repo.root().join("new.txt").exists());
    assert_eq!(repo.show_file_at_ref(None, path).unwrap().unwrap(), staged);
    assert_eq!(fs::read_to_string(repo.root().join(path)).unwrap(), staged);
}

#[test]
fn review_paths_with_brackets_never_select_neighbouring_files() {
    let (_dir, repo) = setup_repo();
    let selected = "routes/[id].ts";
    let neighbour = "routes/i.ts";
    for path in [selected, neighbour] {
        write_file(repo.root(), path, "old\n");
    }
    repo.stage_all().unwrap();
    repo.commit("init").unwrap();
    write_file(repo.root(), selected, "selected\n");
    write_file(repo.root(), neighbour, "other\n");
    assert_eq!(repo.diff_file(selected, false).unwrap().unwrap().path, selected);
    repo.stage_hunk(selected, 0).unwrap();
    assert_eq!(git(repo.root(), &["diff", "--cached", "--name-only"]).trim(), selected);
    repo.unstage_file(selected).unwrap();
    repo.stage_file(selected).unwrap();
    assert_eq!(git(repo.root(), &["diff", "--cached", "--name-only"]).trim(), selected);
}

#[test]
fn adjacent_replacements_keep_their_position_in_partial_patches() {
    let (_dir, repo) = setup_repo();
    let path = "account.ts";
    let original = "begin\nprice = 150\ntax = 10\nend\n";
    let changed = "begin\nprice = 180\ntax = 15\nend\n";
    write_file(repo.root(), path, original);
    repo.stage_file(path).unwrap();
    repo.commit("base").unwrap();

    for (pair, partial, remaining) in [
        ([1, 3], "begin\nprice = 180\ntax = 10\nend\n", "begin\nprice = 150\ntax = 15\nend\n"),
        ([2, 4], "begin\nprice = 150\ntax = 15\nend\n", "begin\nprice = 180\ntax = 10\nend\n"),
    ] {
        write_file(repo.root(), path, changed);
        repo.stage_lines(path, 0, &pair).unwrap();
        assert_eq!(repo.show_file_at_ref(None, path).unwrap().unwrap(), partial);
        assert_eq!(fs::read_to_string(repo.root().join(path)).unwrap(), changed);

        repo.stage_file(path).unwrap();
        repo.unstage_lines(path, 0, &pair).unwrap();
        assert_eq!(repo.show_file_at_ref(None, path).unwrap().unwrap(), remaining);
        assert_eq!(fs::read_to_string(repo.root().join(path)).unwrap(), changed);

        repo.unstage_file(path).unwrap();
        repo.discard_lines_with_options(path, 0, &pair, false, 3).unwrap();
        assert_eq!(fs::read_to_string(repo.root().join(path)).unwrap(), remaining);
        assert_eq!(repo.show_file_at_ref(None, path).unwrap().unwrap(), original);
    }
}

#[test]
fn partial_replacement_keeps_crlf_and_missing_final_newline() {
    let (_dir, repo) = setup_repo();
    let path = "settings.txt";
    write_file(repo.root(), path, "a=1\r\nb=2");
    repo.stage_file(path).unwrap();
    repo.commit("base").unwrap();
    write_file(repo.root(), path, "a=3\r\nb=4");
    let file = repo.diff_file(path, false).unwrap().unwrap();
    let pair: Vec<_> = file.hunks[0].lines.iter().enumerate()
        .filter_map(|(index, line)| line.content.starts_with("a=").then_some(index))
        .collect();
    assert_eq!(pair.len(), 2);
    repo.stage_lines(path, 0, &pair).unwrap();
    assert_eq!(repo.show_file_at_ref(None, path).unwrap().unwrap(), "a=3\r\nb=2");
    repo.stage_file(path).unwrap();
    repo.unstage_lines(path, 0, &pair).unwrap();
    assert_eq!(repo.show_file_at_ref(None, path).unwrap().unwrap(), "a=1\r\nb=4");
}

#[test]
fn stage_selection_uses_literal_paths_without_touching_other_files() {
    let (_tmp, repo) = setup_repo();
    for path in ["a[1].txt", "a1.txt", "文件 名.txt", "existing.txt"] {
        write_file(repo.root(), path, "change\n");
    }
    repo.stage_file("existing.txt").unwrap();
    repo.stage_files(&["a[1].txt", "文件 名.txt"]).unwrap();
    let commit = repo.commit("selected").unwrap();
    let changed = repo.diff_commit(&commit.oid).unwrap();
    assert_eq!(changed.len(), 3);
    assert!(repo.root().join("a1.txt").exists());
    assert!(changed.iter().all(|file| file.path != "a1.txt"));
}
