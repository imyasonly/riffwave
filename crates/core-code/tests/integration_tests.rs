use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::Instant;

use core_code::{
    build_file_tree, compute_text_diff, compute_text_diff_with_options, create_dir, create_file,
    delete_path, detect_language, extract_file_symbols, find_symbol_definitions,
    find_symbol_usages, format_code, git_file_head, list_directory, list_workspace_files,
    read_file_text, read_line_window, rename_path, replace_in_workspace, search_workspace,
    to_side_by_side_hunks, write_file_atomic, CodeError, DiffGranularity, DiffLineKind,
    DiffOptions, FileEntry, FileTreeNode, FileTreeResult, LineIndex, LineIndexCache, LineWindow,
    ReplaceOptions, SearchOptions, SearchResult, SymbolKind, TextDiffResult, TreeOptions,
};
use tempfile::TempDir;

fn write_raw(root: &Path, rel: &str, bytes: &[u8]) {
    let full = root.join(rel);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(&full, bytes).expect("write fixture file");
}

#[test]
fn file_tree_and_lazy_listing_respect_gitignore_depth_and_sorting() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();

    write_raw(
        root,
        ".gitignore",
        b"*.log\n!important.log\ndist/\nsecret_dir/\n",
    );
    write_raw(root, "Cargo.toml", b"[package]\nname = \"demo\"\n");
    write_raw(root, "README.md", b"# Demo\n");
    write_raw(root, "debug.log", b"ignored log\n");
    write_raw(root, "important.log", b"whitelisted log\n");
    write_raw(root, ".env", b"MODE=dev\n");
    write_raw(root, ".git/HEAD", b"ref: refs/heads/main\n");
    write_raw(root, "dist/bundle.js", b"console.log(1);\n");
    write_raw(root, "secret_dir/token.txt", b"do not show\n");
    write_raw(root, "src/main.rs", b"fn main() {}\n");
    write_raw(root, "src/nested/deep/file.ts", b"export const x = 1;\n");
    write_raw(root, "src/nested/app.log", b"nested ignored log\n");
    write_raw(root, "assets/logo.svg", b"<svg></svg>\n");

    // 1. Default build_file_tree respects .gitignore, hides .git, keeps dotfiles (.env, .gitignore)
    let tree = build_file_tree(root, &TreeOptions::default()).expect("build tree");
    assert!(!tree.truncated);

    let root_names: Vec<&str> = tree.nodes.iter().map(|n| n.name.as_str()).collect();
    // Directories come first (sorted case-insensitively), then files.
    assert_eq!(
        root_names,
        vec![
            "assets",
            "src",
            ".env",
            ".gitignore",
            "Cargo.toml",
            "important.log",
            "README.md"
        ]
    );
    assert!(!root_names.contains(&"debug.log"));
    assert!(!root_names.contains(&"dist"));
    assert!(!root_names.contains(&"secret_dir"));
    assert!(!root_names.contains(&".git"));

    let src_node = tree.nodes.iter().find(|n| n.name == "src").expect("src");
    assert!(src_node.is_dir);
    assert!(src_node.has_children);
    assert_eq!(src_node.language, None);
    let main_rs = src_node
        .children
        .iter()
        .find(|n| n.name == "main.rs")
        .expect("main.rs");
    assert_eq!(main_rs.path, "src/main.rs");
    assert_eq!(main_rs.language.as_deref(), Some("rust"));
    assert_eq!(main_rs.size_bytes, 13);

    // 2. Depth limit stops recursion and preserves `has_children` for lazy expansion
    let shallow = build_file_tree(
        root,
        &TreeOptions {
            max_depth: Some(1),
            ..TreeOptions::default()
        },
    )
    .expect("shallow tree");
    let shallow_src = shallow.nodes.iter().find(|n| n.name == "src").expect("src");
    assert!(shallow_src.children.is_empty());
    assert!(shallow_src.has_children);

    // 3. Lazy child listing on nested directory respects parent `.gitignore` (both `/` and `\` on Windows)
    let nested_entries = list_directory(root, Some(Path::new("src/nested")), &TreeOptions::default())
        .expect("list nested");
    let nested_names: Vec<&str> = nested_entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(nested_names, vec!["deep"]);
    assert!(!nested_names.contains(&"app.log"));

    #[cfg(windows)]
    {
        let win_entries =
            list_directory(root, Some(Path::new(r"src\nested")), &TreeOptions::default())
                .expect("list nested with backslash");
        assert_eq!(win_entries, nested_entries);
    }

    // 3b. `include_hidden: false` excludes dotfiles such as `.env` and `.gitignore`
    let no_hidden = list_directory(
        root,
        None,
        &TreeOptions {
            include_hidden: false,
            ..TreeOptions::default()
        },
    )
    .expect("list without hidden");
    assert!(no_hidden.iter().all(|e| !e.is_hidden));
    assert!(!no_hidden.iter().any(|e| e.name == ".env"));

    // 4. `include_ignored: true` surfaces ignored entries and flags `is_ignored = true`
    let with_ignored = build_file_tree(
        root,
        &TreeOptions {
            include_ignored: true,
            ..TreeOptions::default()
        },
    )
    .expect("tree with ignored");
    let debug_log = with_ignored
        .nodes
        .iter()
        .find(|n| n.name == "debug.log")
        .expect("debug.log present when include_ignored=true");
    assert!(debug_log.is_ignored);

    let dist = with_ignored
        .nodes
        .iter()
        .find(|n| n.name == "dist")
        .expect("dist present when include_ignored=true");
    assert!(dist.is_ignored);

    let important_log = with_ignored
        .nodes
        .iter()
        .find(|n| n.name == "important.log")
        .expect("important.log present");
    assert!(!important_log.is_ignored);

    // 5. `max_entries` cap truncates cleanly
    let capped = build_file_tree(
        root,
        &TreeOptions {
            max_entries: Some(3),
            ..TreeOptions::default()
        },
    )
    .expect("capped tree");
    assert!(capped.truncated);
    assert_eq!(capped.total_entries, 3);
}

#[test]
fn path_traversal_guard_blocks_escape_across_all_operations() {
    let outer = TempDir::new().expect("outer tempdir");
    let workspace = outer.path().join("workspace");
    fs::create_dir_all(workspace.join("src")).expect("create workspace");
    write_raw(outer.path(), "outside_secret.txt", b"TOP_SECRET");
    write_raw(&workspace, "src/ok.rs", b"pub fn ok() {}\n");

    let outside_abs = outer.path().join("outside_secret.txt");
    let nonexistent_outside = outer.path().join("definitely_missing.txt");

    // Traversal via relative `..`
    assert!(matches!(
        read_line_window(&workspace, Path::new("../outside_secret.txt"), 1, 10),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));
    assert!(matches!(
        read_file_text(&workspace, Path::new("src/../../outside_secret.txt"), None),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));
    // Non-existent path outside workspace must STILL return PathOutsideWorkspace (no existence leak)
    assert!(matches!(
        read_file_text(&workspace, &nonexistent_outside, None),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));
    // Absolute path outside workspace
    assert!(matches!(
        read_file_text(&workspace, &outside_abs, None),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));
    // Listing directory outside workspace
    assert!(matches!(
        list_directory(&workspace, Some(Path::new("..")), &TreeOptions::default()),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));
    // Atomic write escaping workspace (both relative and absolute)
    assert!(matches!(
        write_file_atomic(&workspace, Path::new("../pwned.txt"), "nope"),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));
    assert!(matches!(
        write_file_atomic(&workspace, &outer.path().join("pwned_abs.txt"), "nope"),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));
    assert!(!outer.path().join("pwned.txt").exists());
    assert!(!outer.path().join("pwned_abs.txt").exists());

    // Search scope_path escaping workspace
    let bad_search = SearchOptions {
        query: "TOP_SECRET".to_string(),
        scope_path: Some("..".to_string()),
        ..SearchOptions::default()
    };
    assert!(matches!(
        search_workspace(&workspace, &bad_search),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));

    // NUL byte injection rejected
    assert!(matches!(
        read_file_text(&workspace, Path::new("src/ok.rs\0.txt"), None),
        Err(CodeError::InvalidPath { .. })
    ));

    // Legitimate normalized in-workspace path succeeds
    let ok = read_file_text(&workspace, Path::new("src/../src/ok.rs"), None)
        .expect("in-workspace traversal allowed");
    assert_eq!(ok.path, "src/ok.rs");
    assert_eq!(ok.content, "pub fn ok() {}\n");
}

#[test]
fn large_multi_mb_log_windowed_read_correctness_and_performance() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();
    let log_path = root.join("logs/server.log");
    fs::create_dir_all(log_path.parent().expect("parent")).expect("mkdir");

    // Generate a ~9 MB synthetic log file with 120,000 lines (> 130x 64KB chunks).
    const TOTAL_LINES: usize = 120_000;
    {
        let file = File::create(&log_path).expect("create large log");
        let mut writer = BufWriter::with_capacity(256 * 1024, file);
        for line_no in 1..=TOTAL_LINES {
            writeln!(
                writer,
                "2026-12-21T08:54:03Z [INFO] worker=code-engine req_id={line_no:07} status=200 msg=processed_event_payload_{line_no}"
            )
            .expect("write line");
        }
        writer.flush().expect("flush");
    }

    let expected_size = fs::metadata(&log_path).expect("meta").len();
    assert!(
        expected_size > 10 * 1024 * 1024,
        "synthetic log should be >10MB, got {expected_size} bytes"
    );

    let t_index = Instant::now();
    let index = LineIndex::open_in_workspace(root, Path::new("logs/server.log"))
        .expect("index large log");
    let index_ms = t_index.elapsed().as_millis();

    assert_eq!(index.total_lines(), TOTAL_LINES);
    assert_eq!(index.file_size(), expected_size);
    assert!(!index.is_binary());
    assert_eq!(index.language(), "log");
    assert_eq!(index.path(), "logs/server.log");
    // Indexing 10+ MB should be fast even in unoptimized debug builds (< 5 seconds).
    assert!(
        index_ms < 5_000,
        "LineIndex took too long on 10+MB file: {index_ms}ms"
    );

    // Jump to start, middle, near-end, and exact end in microseconds via Seek!
    let t_jumps = Instant::now();
    let w_start = index.read_window(1, 3).expect("start window");
    assert_eq!(w_start.start_line, 1);
    assert_eq!(w_start.end_line, 3);
    assert_eq!(w_start.total_lines, TOTAL_LINES);
    assert!(w_start.has_more);
    assert!(w_start.lines[0].contains("req_id=0000001"));
    assert!(w_start.lines[2].contains("req_id=0000003"));

    let w_mid = index.read_window(65_432, 50).expect("mid window");
    assert_eq!(w_mid.start_line, 65_432);
    assert_eq!(w_mid.end_line, 65_481);
    assert_eq!(w_mid.lines.len(), 50);
    assert!(w_mid.has_more);
    assert!(w_mid.lines[0].contains("req_id=0065432"));
    assert!(w_mid.lines[49].contains("req_id=0065481"));

    let w_end = index.read_window(TOTAL_LINES - 2, 100).expect("end window");
    assert_eq!(w_end.start_line, TOTAL_LINES - 2);
    assert_eq!(w_end.end_line, TOTAL_LINES);
    assert_eq!(w_end.lines.len(), 3);
    assert!(!w_end.has_more);
    assert!(w_end.lines[0].contains("req_id=0119998"));
    assert!(w_end.lines[2].contains("req_id=0120000"));

    let jump_ms = t_jumps.elapsed().as_millis();
    assert!(
        jump_ms < 500,
        "3 random seeks across 10+MB file should be near-instant, took {jump_ms}ms"
    );

    // Verify LineIndexCache serves repeated reads and stays accurate
    let cache = LineIndexCache::default();
    let cached_win = cache
        .read_line_window(root, Path::new("logs/server.log"), 100_000, 5)
        .expect("cached read");
    assert_eq!(cached_win.lines.len(), 5);
    assert!(cached_win.lines[0].contains("req_id=0100000"));
    assert!(cached_win.lines[4].contains("req_id=0100004"));
}

#[test]
fn reader_handles_binary_lossy_utf8_crlf_empty_limits_and_atomic_write() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();

    // 1. Empty file
    write_raw(root, "empty.txt", b"");
    let empty_win = read_line_window(root, Path::new("empty.txt"), 1, 20).expect("empty window");
    assert_eq!(empty_win.total_lines, 0);
    assert_eq!(empty_win.end_line, 0);
    assert!(!empty_win.is_binary);
    assert!(!empty_win.has_more);
    assert!(empty_win.lines.is_empty());

    // 2. CRLF + no trailing newline + start_line=0 clamping + out-of-range start_line
    write_raw(root, "crlf.rs", b"let a = 1;\r\nlet b = 2;\r\nlet c = 3;");
    let win = read_line_window(root, Path::new("crlf.rs"), 0, 2).expect("crlf window");
    assert_eq!(win.start_line, 1);
    assert_eq!(win.end_line, 2);
    assert_eq!(win.total_lines, 3);
    assert_eq!(win.language, "rust");
    assert!(win.has_more);
    assert_eq!(win.lines, vec!["let a = 1;", "let b = 2;"]);

    let past_eof = read_line_window(root, Path::new("crlf.rs"), 999, 10).expect("past eof");
    assert!(past_eof.lines.is_empty());
    assert_eq!(past_eof.end_line, 0);
    assert!(!past_eof.has_more);

    let zero_limit = read_line_window(root, Path::new("crlf.rs"), 1, 0).expect("zero limit");
    assert!(zero_limit.lines.is_empty());
    assert!(zero_limit.has_more);

    // 3. Binary detection (NUL byte in first 8KB)
    write_raw(root, "image.png", b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR");
    let bin_win = read_line_window(root, Path::new("image.png"), 1, 10).expect("bin window");
    assert!(bin_win.is_binary);
    assert_eq!(bin_win.total_lines, 0);
    assert!(bin_win.lines.is_empty());
    assert!(matches!(
        read_file_text(root, Path::new("image.png"), None),
        Err(CodeError::BinaryFile { .. })
    ));

    // 4. Lossy UTF-8 decoding (invalid bytes without NUL)
    write_raw(root, "weird.log", b"line1 ok\nbad \xff\xfe bytes\nline3\n");
    let lossy_win = read_line_window(root, Path::new("weird.log"), 1, 10).expect("lossy window");
    assert!(!lossy_win.is_binary);
    assert_eq!(lossy_win.total_lines, 3);
    assert_eq!(lossy_win.lines[0], "line1 ok");
    assert_eq!(lossy_win.lines[1], "bad \u{FFFD}\u{FFFD} bytes");
    assert_eq!(lossy_win.lines[2], "line3");

    let lossy_full = read_file_text(root, Path::new("weird.log"), None).expect("lossy full");
    assert!(lossy_full.content.contains('\u{FFFD}'));
    assert_eq!(lossy_full.total_lines, 3);

    // 5. Max size guard in read_file_text
    assert!(matches!(
        read_file_text(root, Path::new("crlf.rs"), Some(10)),
        Err(CodeError::FileTooLarge {
            size_bytes: 34,
            max_bytes: 10,
            ..
        })
    ));

    // 6. Atomic write: creates nested parents, replaces existing file cleanly, leaves no temp files
    let res1 = write_file_atomic(root, Path::new("nested/dir/config.toml"), "port = 8080\n")
        .expect("atomic create");
    assert_eq!(res1.path, "nested/dir/config.toml");
    assert_eq!(res1.bytes_written, 12);

    let cache = LineIndexCache::default();
    let before = cache
        .read_line_window(root, Path::new("nested/dir/config.toml"), 1, 5)
        .expect("cached before");
    assert_eq!(before.lines, vec!["port = 8080"]);

    let res2 = write_file_atomic(
        root,
        Path::new("nested/dir/config.toml"),
        "port = 9090\nhost = \"127.0.0.1\"\n",
    )
    .expect("atomic overwrite");
    assert_eq!(res2.bytes_written, 31);

    let after_full =
        read_file_text(root, Path::new("nested/dir/config.toml"), None).expect("read overwritten");
    assert_eq!(after_full.content, "port = 9090\nhost = \"127.0.0.1\"\n");
    assert_eq!(after_full.language, "toml");

    // Cache automatically notices changed size/mtime and returns updated lines
    let after_cached = cache
        .read_line_window(root, Path::new("nested/dir/config.toml"), 1, 5)
        .expect("cached after");
    assert_eq!(after_cached.lines, vec!["port = 9090", "host = \"127.0.0.1\""]);

    // Verify no leftover temp files exist in `nested/dir`
    let dir_items: Vec<String> = fs::read_dir(root.join("nested/dir"))
        .expect("read_dir")
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(dir_items, vec!["config.toml"]);
}

#[test]
fn workspace_search_supports_literal_regex_globs_gitignore_caps_and_unicode() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();

    write_raw(root, ".gitignore", b"ignored/\n*.bak\n");
    write_raw(
        root,
        "src/engine.rs",
        "pub fn compute_score(alpha: i32) -> i32 {\n    let score = alpha * 2;\n    score + 1\n}\n"
            .as_bytes(),
    );
    write_raw(
        root,
        "src/nested/service.rs",
        "// 中文注释: compute_score & Compute_Score\npub fn helper() { compute_score(5); }\n"
            .as_bytes(),
    );
    write_raw(
        root,
        "src/generated.rs",
        b"pub fn compute_score() {} // generated\n",
    );
    write_raw(
        root,
        "web/app.ts",
        b"export function compute_score(x: number) { return x; }\n",
    );
    write_raw(root, "ignored/secret.rs", b"compute_score(999);\n");
    write_raw(root, "backup.bak", b"compute_score(888);\n");
    write_raw(root, "bin/data.bin", b"compute_score\x00binary_payload\n");

    // 1. Default case-insensitive literal search respects .gitignore and skips binary
    let res = search_workspace(
        root,
        &SearchOptions {
            query: "compute_score".to_string(),
            ..SearchOptions::default()
        },
    )
    .expect("literal search");
    assert!(!res.truncated);
    assert!(res.matches.iter().all(|m| !m.path.starts_with("ignored/")));
    assert!(res.matches.iter().all(|m| m.path != "backup.bak"));
    assert!(res.matches.iter().all(|m| m.path != "bin/data.bin"));

    // Verify Unicode line has exact UTF-8 byte ranges AND UTF-16 code unit ranges!
    let unicode_match = res
        .matches
        .iter()
        .find(|m| m.path == "src/nested/service.rs" && m.line_number == 1)
        .expect("unicode line match");
    assert_eq!(unicode_match.match_ranges.len(), 2);
    let r0 = &unicode_match.match_ranges[0];
    let r1 = &unicode_match.match_ranges[1];
    assert_eq!(&unicode_match.line_text[r0.start..r0.end], "compute_score");
    assert_eq!(&unicode_match.line_text[r1.start..r1.end], "Compute_Score");
    let utf16_units: Vec<u16> = unicode_match.line_text.encode_utf16().collect();
    assert_eq!(
        String::from_utf16(&utf16_units[r0.utf16_start..r0.utf16_end]).expect("utf16 r0"),
        "compute_score"
    );
    assert_eq!(
        String::from_utf16(&utf16_units[r1.utf16_start..r1.utf16_end]).expect("utf16 r1"),
        "Compute_Score"
    );

    // 2. Case-sensitive search distinguishes Compute_Score vs compute_score
    let case_res = search_workspace(
        root,
        &SearchOptions {
            query: "Compute_Score".to_string(),
            case_sensitive: true,
            ..SearchOptions::default()
        },
    )
    .expect("case sensitive");
    assert_eq!(case_res.matches.len(), 1);
    assert_eq!(case_res.total_matches, 1);

    // 3. Regex + include_globs + exclude_globs
    let glob_res = search_workspace(
        root,
        &SearchOptions {
            query: r"pub\s+fn\s+\w+\(".to_string(),
            is_regex: true,
            include_globs: vec!["*.rs".to_string()],
            exclude_globs: vec!["*generated.rs".to_string()],
            ..SearchOptions::default()
        },
    )
    .expect("regex + glob search");
    let paths: Vec<&str> = glob_res.matches.iter().map(|m| m.path.as_str()).collect();
    assert!(paths.contains(&"src/engine.rs"));
    assert!(paths.contains(&"src/nested/service.rs"));
    assert!(!paths.contains(&"src/generated.rs"));
    assert!(!paths.contains(&"web/app.ts"));

    // 4. Max results cap
    let capped = search_workspace(
        root,
        &SearchOptions {
            query: "compute_score".to_string(),
            max_results: 2,
            ..SearchOptions::default()
        },
    )
    .expect("capped search");
    assert_eq!(capped.matches.len(), 2);
    assert!(capped.truncated);

    // 5. Invalid regex yields CodeError::InvalidRegex
    let invalid = search_workspace(
        root,
        &SearchOptions {
            query: "[unclosed".to_string(),
            is_regex: true,
            ..SearchOptions::default()
        },
    );
    assert!(matches!(invalid, Err(CodeError::InvalidRegex { .. })));

    // 6. Scoped search inside `web` and inside `src` respects root `.gitignore` + nested whitelist
    let scoped = search_workspace(
        root,
        &SearchOptions {
            query: "compute_score".to_string(),
            scope_path: Some("web".to_string()),
            ..SearchOptions::default()
        },
    )
    .expect("scoped search");
    assert_eq!(scoped.matches.len(), 1);
    assert_eq!(scoped.matches[0].path, "web/app.ts");

    write_raw(root, "src/ignored_by_root.bak", b"compute_score(1);\n");
    write_raw(root, "src/.gitignore", b"!kept.bak\n");
    write_raw(root, "src/kept.bak", b"compute_score(2);\n");

    let scoped_src = search_workspace(
        root,
        &SearchOptions {
            query: "compute_score".to_string(),
            scope_path: Some("src".to_string()),
            ..SearchOptions::default()
        },
    )
    .expect("scoped src search");
    let src_paths: Vec<&str> = scoped_src.matches.iter().map(|m| m.path.as_str()).collect();
    assert!(!src_paths.contains(&"src/ignored_by_root.bak"));
    assert!(src_paths.contains(&"src/kept.bak"));

    // 7. `whole_word: true` matches standalone `score` without matching `compute_score`
    let whole_word = search_workspace(
        root,
        &SearchOptions {
            query: "score".to_string(),
            whole_word: true,
            ..SearchOptions::default()
        },
    )
    .expect("whole word search");
    assert_eq!(whole_word.matches.len(), 2);
    assert!(whole_word.matches.iter().all(|m| m.path == "src/engine.rs"));

    // 8. `respect_gitignore: false` searches ignored directories & files too
    let with_ignored = search_workspace(
        root,
        &SearchOptions {
            query: "compute_score".to_string(),
            respect_gitignore: false,
            ..SearchOptions::default()
        },
    )
    .expect("search with gitignore disabled");
    let ignored_paths: Vec<&str> = with_ignored.matches.iter().map(|m| m.path.as_str()).collect();
    assert!(ignored_paths.contains(&"ignored/secret.rs"));
    assert!(ignored_paths.contains(&"backup.bak"));

    // 9. Nested directory glob include & single-file scope_path
    let nested_glob = search_workspace(
        root,
        &SearchOptions {
            query: "compute_score".to_string(),
            include_globs: vec!["src/nested/**".to_string()],
            ..SearchOptions::default()
        },
    )
    .expect("nested glob search");
    assert!(!nested_glob.matches.is_empty());
    assert!(nested_glob
        .matches
        .iter()
        .all(|m| m.path == "src/nested/service.rs"));

    let single_file = search_workspace(
        root,
        &SearchOptions {
            query: "alpha".to_string(),
            scope_path: Some("src/engine.rs".to_string()),
            ..SearchOptions::default()
        },
    )
    .expect("single file scope search");
    assert_eq!(single_file.matches.len(), 2);
    assert!(single_file.matches.iter().all(|m| m.path == "src/engine.rs"));
}

#[test]
fn search_handles_long_single_lines_with_matches_past_4096_bytes_and_multibyte_utf8() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();

    // 1. Minified >5KB single line with two matches past byte 4500 (including multibyte UTF-8 & emoji!)
    let mut long_utf8 = "中🚀".repeat(700); // 700 * 7 bytes = 4900 bytes (> 4500)
    assert!(long_utf8.len() > 4500);
    long_utf8.push_str(" NEEDLE_ALPHA_4900 中间文本 NEEDLE_ALPHA_4900 ");
    long_utf8.push_str(&"尾".repeat(300));
    long_utf8.push('\n');
    write_raw(root, "minified_utf8.log", long_utf8.as_bytes());

    // 2. Match straddling the 4096-byte boundary (starts at 4090, ends past 4105)
    let mut straddle = "a".repeat(4090);
    straddle.push_str("STRADDLE_BOUNDARY_TOKEN");
    straddle.push_str(&"b".repeat(500));
    straddle.push('\n');
    write_raw(root, "straddle.js", straddle.as_bytes());

    // 3. Single regex match longer than 4096 bytes itself
    let huge_match = format!("prefix {} suffix\n", "Z".repeat(5000));
    write_raw(root, "huge_match.txt", huge_match.as_bytes());

    // Verify Case 1: past byte 4500 with multibyte UTF-8
    let res1 = search_workspace(
        root,
        &SearchOptions {
            query: "NEEDLE_ALPHA_4900".to_string(),
            ..SearchOptions::default()
        },
    )
    .expect("search long utf8 line");
    assert_eq!(res1.matches.len(), 1);
    assert_eq!(res1.files_with_matches, 1);
    assert_eq!(res1.total_matches, 2);

    let m1 = &res1.matches[0];
    assert!(m1.line_text.len() <= 4096);
    assert_eq!(m1.match_ranges.len(), 2);
    let utf16_1: Vec<u16> = m1.line_text.encode_utf16().collect();
    for r in &m1.match_ranges {
        assert_eq!(&m1.line_text[r.start..r.end], "NEEDLE_ALPHA_4900");
        assert_eq!(
            String::from_utf16(&utf16_1[r.utf16_start..r.utf16_end]).expect("utf16 slice"),
            "NEEDLE_ALPHA_4900"
        );
    }

    // Verify Case 2: match straddling 4096-byte boundary
    let res2 = search_workspace(
        root,
        &SearchOptions {
            query: "STRADDLE_BOUNDARY_TOKEN".to_string(),
            ..SearchOptions::default()
        },
    )
    .expect("search straddle line");
    assert_eq!(res2.matches.len(), 1);
    assert_eq!(res2.total_matches, 1);
    let m2 = &res2.matches[0];
    assert!(m2.line_text.len() <= 4096);
    assert_eq!(m2.match_ranges.len(), 1);
    let r2 = &m2.match_ranges[0];
    assert_eq!(&m2.line_text[r2.start..r2.end], "STRADDLE_BOUNDARY_TOKEN");

    // Verify Case 3: single match >4096 bytes clamped cleanly without empty ranges
    let res3 = search_workspace(
        root,
        &SearchOptions {
            query: "Z+".to_string(),
            is_regex: true,
            ..SearchOptions::default()
        },
    )
    .expect("search huge match");
    assert_eq!(res3.matches.len(), 1);
    assert_eq!(res3.total_matches, 1);
    let m3 = &res3.matches[0];
    assert_eq!(m3.line_text.len(), 4096);
    assert_eq!(m3.match_ranges.len(), 1);
    let r3 = &m3.match_ranges[0];
    assert_eq!(r3.start, 0);
    assert_eq!(r3.end, 4096);
    assert!(m3.line_text[r3.start..r3.end].bytes().all(|b| b == b'Z'));
}

#[test]
fn outer_parent_gitignore_never_leaks_into_workspace() {
    let outer = TempDir::new().expect("outer tempdir");
    // Place an aggressive `.gitignore` ABOVE the workspace root.
    write_raw(outer.path(), ".gitignore", b"*\n");
    let workspace = outer.path().join("project");
    write_raw(&workspace, "src/app.rs", b"pub fn hello_riffwave() {}\n");

    let tree = build_file_tree(&workspace, &TreeOptions::default()).expect("tree");
    assert_eq!(tree.nodes.len(), 1);
    assert_eq!(tree.nodes[0].name, "src");

    let search = search_workspace(
        &workspace,
        &SearchOptions {
            query: "hello_riffwave".to_string(),
            scope_path: Some("src".to_string()),
            ..SearchOptions::default()
        },
    )
    .expect("search");
    assert_eq!(search.matches.len(), 1);
    assert_eq!(search.matches[0].path, "src/app.rs");
}

#[test]
fn structured_word_and_char_diff_and_side_by_side_hunks() {
    // 1. Identical (including CRLF vs LF normalization by default)
    let identical = compute_text_diff("line1\r\nline2\r\n", "line1\nline2\n");
    assert!(identical.is_identical);
    assert!(identical.hunks.is_empty());
    assert_eq!(identical.added_lines, 0);
    assert_eq!(identical.removed_lines, 0);
    assert_eq!(identical.unchanged_lines, 2);

    // 2. Word-level diff highlights only changed words/tokens
    let old = "\
fn greet(name: &str) -> String {
    let prefix = \"Hello\";
    format!(\"{prefix}, {name}!\")
}
";
    let new = "\
fn greet(name: &str) -> String {
    let prefix = \"Welcome\";
    let suffix = \"!\";
    format!(\"{prefix}, {name}{suffix}\")
}
";
    let diff = compute_text_diff(old, new);
    assert!(!diff.is_identical);
    assert_eq!(diff.removed_lines, 2);
    assert_eq!(diff.added_lines, 3);
    assert_eq!(diff.unchanged_lines, 2);
    assert_eq!(diff.hunks.len(), 1);

    let hunk = &diff.hunks[0];
    assert_eq!(hunk.header, "@@ -1,4 +1,5 @@");

    let removed_prefix = hunk
        .lines
        .iter()
        .find(|l| l.kind == DiffLineKind::Removed && l.old_line_number == Some(2))
        .expect("removed line 2");
    assert!(
        removed_prefix
            .spans
            .iter()
            .any(|s| s.emphasized && s.text.contains("Hello")),
        "expected 'Hello' emphasized, got {:?}",
        removed_prefix.spans
    );
    assert!(
        removed_prefix
            .spans
            .iter()
            .any(|s| !s.emphasized && s.text.contains("let prefix =")),
        "expected unchanged prefix unemphasized, got {:?}",
        removed_prefix.spans
    );

    let added_prefix = hunk
        .lines
        .iter()
        .find(|l| l.kind == DiffLineKind::Added && l.new_line_number == Some(2))
        .expect("added line 2");
    assert!(added_prefix
        .spans
        .iter()
        .any(|s| s.emphasized && s.text.contains("Welcome")));

    // 3. Side-by-side alignment pairs removed/added lines and pads unequal counts with None
    let sbs = to_side_by_side_hunks(&diff);
    assert_eq!(sbs.len(), 1);
    // 1 context + max(2 removed, 3 added) + 1 context = 5 rows
    assert_eq!(sbs[0].rows.len(), 5);
    assert!(sbs[0].rows[0].left.is_some() && sbs[0].rows[0].right.is_some());
    assert!(sbs[0].rows[3].left.is_none() && sbs[0].rows[3].right.is_some());

    // 4. Char-level diff isolates exact characters inside a single identifier
    let char_diff = compute_text_diff_with_options(
        "let fooBarBaz = 1;\n",
        "let fooQuxBaz = 1;\n",
        &DiffOptions {
            context_lines: 3,
            granularity: DiffGranularity::Char,
            ignore_line_endings: true,
            ignore_whitespace: false,
        },
    );
    assert_eq!(char_diff.hunks.len(), 1);
    let rem = &char_diff.hunks[0].lines[0];
    let add = &char_diff.hunks[0].lines[1];
    assert_eq!(rem.kind, DiffLineKind::Removed);
    assert_eq!(add.kind, DiffLineKind::Added);
    let rem_emph: Vec<&str> = rem
        .spans
        .iter()
        .filter(|s| s.emphasized)
        .map(|s| s.text.as_str())
        .collect();
    let add_emph: Vec<&str> = add
        .spans
        .iter()
        .filter(|s| s.emphasized)
        .map(|s| s.text.as_str())
        .collect();
    assert_eq!(rem_emph, vec!["Bar"]);
    assert_eq!(add_emph, vec!["Qux"]);

    // 5. Pure insert from empty & pure delete to empty
    let pure_add = compute_text_diff("", "a\nb\n");
    assert_eq!(pure_add.added_lines, 2);
    assert_eq!(pure_add.removed_lines, 0);
    assert_eq!(pure_add.hunks[0].header, "@@ -0,0 +1,2 @@");

    let pure_del = compute_text_diff("a\nb\n", "");
    assert_eq!(pure_del.added_lines, 0);
    assert_eq!(pure_del.removed_lines, 2);
    assert_eq!(pure_del.hunks[0].header, "@@ -1,2 +0,0 @@");

    // 6. Multi-hunk diff with custom context lines & Unicode/Chinese inline spans
    let mut old_lines: Vec<String> = (1..=20).map(|i| format!("line {i}")).collect();
    let mut new_lines = old_lines.clone();
    old_lines[1] = "服务器状态: 运行中".to_string();
    new_lines[1] = "服务器状态: 已停止".to_string();
    old_lines[17] = "timeout = 30".to_string();
    new_lines[17] = "timeout = 60".to_string();

    let multi = compute_text_diff_with_options(
        &(old_lines.join("\n") + "\n"),
        &(new_lines.join("\n") + "\n"),
        &DiffOptions {
            context_lines: 2,
            granularity: DiffGranularity::Char,
            ignore_line_endings: true,
            ignore_whitespace: false,
        },
    );
    assert_eq!(multi.hunks.len(), 2);
    assert_eq!(multi.added_lines, 2);
    assert_eq!(multi.removed_lines, 2);
    assert_eq!(multi.unchanged_lines, 18);
    let zh_removed = multi.hunks[0]
        .lines
        .iter()
        .find(|l| l.kind == DiffLineKind::Removed)
        .expect("zh removed");
    assert_eq!(zh_removed.text, "服务器状态: 运行中");
    assert!(zh_removed
        .spans
        .iter()
        .any(|s| s.emphasized && s.text == "运行中"));
    assert!(zh_removed
        .spans
        .iter()
        .any(|s| !s.emphasized && s.text == "服务器状态: "));
}

#[test]
fn language_detection_and_ipc_serde_roundtrip() {
    assert_eq!(detect_language(Path::new("src/main.rs")), "rust");
    assert_eq!(detect_language(Path::new("App.tsx")), "tsx");
    assert_eq!(detect_language(Path::new("Dockerfile")), "dockerfile");
    assert_eq!(detect_language(Path::new("Dockerfile.prod")), "dockerfile");
    assert_eq!(detect_language(Path::new(".env.local")), "dotenv");
    assert_eq!(detect_language(Path::new("Makefile")), "makefile");
    assert_eq!(detect_language(Path::new("Cargo.lock")), "toml");
    assert_eq!(detect_language(Path::new("unknown_file")), "plaintext");

    // Verify all major IPC DTOs round-trip cleanly through serde_json
    let entry = FileEntry {
        name: "lib.rs".into(),
        path: "src/lib.rs".into(),
        is_dir: false,
        size_bytes: 128,
        language: Some("rust".into()),
        is_ignored: false,
        is_hidden: false,
    };
    let entry_back: FileEntry =
        serde_json::from_str(&serde_json::to_string(&entry).unwrap()).unwrap();
    assert_eq!(entry, entry_back);

    let tree_res = FileTreeResult {
        root_name: "demo".into(),
        root_path: "D:\\demo".into(),
        total_entries: 1,
        truncated: false,
        nodes: vec![FileTreeNode {
            name: "lib.rs".into(),
            path: "src/lib.rs".into(),
            is_dir: false,
            size_bytes: 128,
            language: Some("rust".into()),
            is_ignored: false,
            is_hidden: false,
            has_children: false,
            children: vec![],
        }],
    };
    let tree_back: FileTreeResult =
        serde_json::from_str(&serde_json::to_string(&tree_res).unwrap()).unwrap();
    assert_eq!(tree_res, tree_back);

    let window = LineWindow {
        path: "src/lib.rs".into(),
        start_line: 1,
        end_line: 1,
        total_lines: 1,
        file_size: 10,
        is_binary: false,
        language: "rust".into(),
        has_more: false,
        lines: vec!["fn main() {}".into()],
    };
    let win_back: LineWindow =
        serde_json::from_str(&serde_json::to_string(&window).unwrap()).unwrap();
    assert_eq!(window, win_back);

    let diff = compute_text_diff("a\n", "b\n");
    let diff_back: TextDiffResult =
        serde_json::from_str(&serde_json::to_string(&diff).unwrap()).unwrap();
    assert_eq!(diff, diff_back);

    let search = SearchResult {
        query: "fn".into(),
        matches: vec![],
        total_matches: 0,
        files_searched: 1,
        files_with_matches: 0,
        truncated: false,
        elapsed_ms: 2,
    };
    let search_back: SearchResult =
        serde_json::from_str(&serde_json::to_string(&search).unwrap()).unwrap();
    assert_eq!(search, search_back);
}

#[test]
fn fs_ops_crud_and_safety_guards() {
    let outer = TempDir::new().expect("outer tempdir");
    let root = outer.path().join("ws");
    fs::create_dir_all(&root).expect("mkdir ws");

    // 1. Create file (auto-creates parents) & reject duplicate
    let created = create_file(&root, Path::new("src/hello.rs"), "fn hi() {}\n").expect("create");
    assert_eq!(created.path, "src/hello.rs");
    assert!(!created.is_dir);
    assert!(matches!(
        create_file(&root, Path::new("src/hello.rs"), "overwrite"),
        Err(CodeError::AlreadyExists { .. })
    ));

    // 2. Create dir & reject duplicate
    let dir = create_dir(&root, Path::new("src/nested/sub")).expect("mkdir");
    assert_eq!(dir.path, "src/nested/sub");
    assert!(dir.is_dir);
    assert!(matches!(
        create_dir(&root, Path::new("src/nested/sub")),
        Err(CodeError::AlreadyExists { .. })
    ));

    // 3. Rename file and dir; block moving dir into its own descendant
    let renamed = rename_path(&root, Path::new("src/hello.rs"), Path::new("src/nested/greet.rs"))
        .expect("rename file");
    assert_eq!(renamed.old_path, "src/hello.rs");
    assert_eq!(renamed.new_path, "src/nested/greet.rs");
    assert!(!renamed.is_dir);
    assert!(matches!(
        rename_path(&root, Path::new("src/nested"), Path::new("src/nested/sub/self")),
        Err(CodeError::InvalidPath { .. })
    ));

    // 4. Reject escaping workspace root & deleting root itself
    assert!(matches!(
        create_file(&root, Path::new("../escape.txt"), "bad"),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));
    assert!(matches!(
        delete_path(&root, Path::new("")),
        Err(CodeError::CannotDeleteRoot { .. })
    ));
    assert!(matches!(
        delete_path(&root, Path::new(".")),
        Err(CodeError::CannotDeleteRoot { .. })
    ));
    assert!(matches!(
        delete_path(&root, Path::new("..")),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));

    // 5. Delete file & directory cleanly
    let del_file = delete_path(&root, Path::new("src/nested/greet.rs")).expect("delete file");
    assert_eq!(del_file.path, "src/nested/greet.rs");
    assert!(!del_file.is_dir);
    let del_dir = delete_path(&root, Path::new("src")).expect("delete dir");
    assert_eq!(del_dir.path, "src");
    assert!(del_dir.is_dir);
    assert!(!root.join("src").exists());
}

#[test]
fn list_workspace_files_respects_gitignore_sorting_and_cap() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();

    write_raw(root, ".gitignore", b"target/\n*.tmp\n");
    write_raw(root, "target/debug/app.exe", b"bin");
    write_raw(root, "scratch.tmp", b"ignored");
    write_raw(root, ".git/HEAD", b"ref: refs/heads/main\n");
    write_raw(root, "z.rs", b"fn z() {}");
    write_raw(root, "a/b.ts", b"export const b = 1;");
    write_raw(root, ".env", b"A=1");

    let files = list_workspace_files(root, None, false).expect("list flat files");
    let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec![".env", ".gitignore", "a/b.ts", "z.rs"]);
    assert_eq!(files[2].name, "b.ts");
    assert_eq!(files[2].language, "typescript");

    let capped = list_workspace_files(root, Some(2), false).expect("capped list");
    assert_eq!(capped.len(), 2);

    let with_ignored = list_workspace_files(root, None, true).expect("list with ignored");
    assert!(with_ignored.iter().any(|f| f.path == "scratch.tmp"));
    assert!(!with_ignored.iter().any(|f| f.path.starts_with(".git/")));
}

#[test]
fn replace_in_workspace_supports_dry_run_regex_literal_crlf_and_skips() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();

    write_raw(root, ".gitignore", b"ignored/\n");
    write_raw(root, "a.rs", b"let old_val = 1;\r\nlet keep = old_val + 2;\r\n");
    write_raw(root, "b.txt", b"old_val stays in dry run\n");
    write_raw(root, "ignored/c.rs", b"old_val ignored\n");
    write_raw(root, "bad_utf8.txt", b"old_val \xff\xfe bad\n");

    // 1. Dry run previews without mutating disk
    let dry = replace_in_workspace(
        root,
        &ReplaceOptions {
            search: SearchOptions {
                query: "old_val".to_string(),
                whole_word: true,
                case_sensitive: true,
                ..SearchOptions::default()
            },
            replacement: "new_$val".to_string(),
            dry_run: true,
            target_files: None,
        },
    )
    .expect("dry run");
    assert!(dry.dry_run);
    assert_eq!(dry.files_changed, 2);
    assert_eq!(dry.replacements, 3);
    assert_eq!(dry.changed_paths, vec!["a.rs", "b.txt"]);
    assert!(dry.skipped_files.iter().any(|s| s.path == "bad_utf8.txt"));
    assert!(fs::read_to_string(root.join("a.rs")).unwrap().contains("old_val"));

    // 2. Real literal replace preserves CRLF and treats `$` literally
    let applied = replace_in_workspace(
        root,
        &ReplaceOptions {
            search: SearchOptions {
                query: "old_val".to_string(),
                whole_word: true,
                case_sensitive: true,
                ..SearchOptions::default()
            },
            replacement: "new_$val".to_string(),
            dry_run: false,
            target_files: Some(vec!["a.rs".to_string()]),
        },
    )
    .expect("apply literal");
    assert_eq!(applied.files_changed, 1);
    assert_eq!(applied.replacements, 2);
    assert_eq!(
        fs::read_to_string(root.join("a.rs")).unwrap(),
        "let new_$val = 1;\r\nlet keep = new_$val + 2;\r\n"
    );
    assert!(fs::read_to_string(root.join("b.txt")).unwrap().contains("old_val"));

    // 3. Regex replace expands capture groups
    let rx = replace_in_workspace(
        root,
        &ReplaceOptions {
            search: SearchOptions {
                query: r"(\w+) stays".to_string(),
                is_regex: true,
                ..SearchOptions::default()
            },
            replacement: "$1 moved".to_string(),
            dry_run: false,
            target_files: Some(vec!["b.txt".to_string()]),
        },
    )
    .expect("apply regex");
    assert_eq!(rx.replacements, 1);
    assert_eq!(
        fs::read_to_string(root.join("b.txt")).unwrap(),
        "old_val moved in dry run\n"
    );
}

#[test]
fn symbols_extract_definitions_and_usages() {
    let rs = "\
pub const MAX_ITEMS: usize = 10;
pub struct Engine {
    count: usize,
}
impl Engine {
    pub fn run(&self) -> usize {
        self.count
    }
}
pub fn helper_fn() -> Engine {
    Engine { count: MAX_ITEMS }
}
";
    let rs_syms = extract_file_symbols(rs, "rust");
    let names: Vec<(&str, SymbolKind)> = rs_syms
        .iter()
        .map(|s| (s.name.as_str(), s.kind))
        .collect();
    assert!(names.contains(&("MAX_ITEMS", SymbolKind::Constant)));
    assert!(names.contains(&("Engine", SymbolKind::Struct)));
    assert!(names.contains(&("run", SymbolKind::Method)));
    assert!(names.contains(&("helper_fn", SymbolKind::Function)));

    let ts = "\
export interface Config { host: string; }
export const DEFAULT_PORT = 3000;
export class Client {
    async connect() {
        return true;
    }
}
export const formatHost = (h: string) => h.trim();
";
    let ts_syms = extract_file_symbols(ts, "typescript");
    assert!(ts_syms.iter().any(|s| s.name == "Config" && s.kind == SymbolKind::Interface));
    assert!(ts_syms.iter().any(|s| s.name == "Client" && s.kind == SymbolKind::Class));
    assert!(ts_syms.iter().any(|s| s.name == "connect" && s.kind == SymbolKind::Method));
    assert!(ts_syms.iter().any(|s| s.name == "formatHost" && s.kind == SymbolKind::Function));

    let py = "class Worker:\n    def execute(self):\n        pass\n\ndef top():\n    pass\n";
    let py_syms = extract_file_symbols(py, "python");
    assert!(py_syms.iter().any(|s| s.name == "Worker" && s.kind == SymbolKind::Class));
    assert!(py_syms.iter().any(|s| s.name == "execute" && s.kind == SymbolKind::Method));
    assert!(py_syms.iter().any(|s| s.name == "top" && s.kind == SymbolKind::Function));

    let go = "type Server struct{}\nfunc (s *Server) Start() {}\nfunc NewServer() *Server { return nil }\n";
    let go_syms = extract_file_symbols(go, "go");
    assert!(go_syms.iter().any(|s| s.name == "Server" && s.kind == SymbolKind::Struct));
    assert!(go_syms.iter().any(|s| s.name == "Start" && s.kind == SymbolKind::Method));
    assert!(go_syms.iter().any(|s| s.name == "NewServer" && s.kind == SymbolKind::Function));

    let json = "{\n  \"name\": \"riffwave\",\n  \"scripts\": {}\n}\n";
    let json_syms = extract_file_symbols(json, "json");
    assert!(json_syms.iter().any(|s| s.name == "name"));
    assert!(json_syms.iter().any(|s| s.name == "scripts"));

    let toml = "edition = \"2021\"\n[package]\nname = \"demo\"\n";
    let toml_syms = extract_file_symbols(toml, "toml");
    assert!(toml_syms.iter().any(|s| s.name == "package" && s.kind == SymbolKind::Section));

    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();
    write_raw(root, "src/lib.rs", rs.as_bytes());
    write_raw(root, "src/main.rs", b"fn main() { let _ = helper_fn(); }\n");

    let defs = find_symbol_definitions(root, "helper_fn", Some(Path::new("src/main.rs")))
        .expect("find defs");
    assert_eq!(defs.len(), 1);
    assert_eq!(defs[0].path, "src/lib.rs");
    assert_eq!(defs[0].kind, Some(SymbolKind::Function));

    let usages = find_symbol_usages(root, "helper_fn", None).expect("find usages");
    assert_eq!(usages.len(), 2);
}

#[test]
fn format_builtin_json_and_ignore_whitespace_diff() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();

    let formatted = format_code(root, Path::new("data.json"), "{\"a\":1,\"b\":[2,3]}\n", "json")
        .expect("format json");
    assert_eq!(formatted.formatter, "builtin-json");
    assert!(formatted.changed);
    assert_eq!(formatted.formatted, "{\n  \"a\": 1,\n  \"b\": [\n    2,\n    3\n  ]\n}\n");

    let bad = format_code(root, Path::new("bad.json"), "{not json", "json");
    assert!(matches!(bad, Err(CodeError::FormatterFailed { .. })));

    let unsupported = format_code(root, Path::new("notes.unknown"), "hi", "unknownlang");
    assert!(matches!(
        unsupported,
        Err(CodeError::FormatterUnavailable { .. })
    ));

    // Ignore whitespace diff
    let ws_diff = compute_text_diff_with_options(
        "fn  main() {\n    let x = 1;\n}\n",
        "fn main() {\n  let x = 1;\n}\n",
        &DiffOptions {
            ignore_whitespace: true,
            ..DiffOptions::default()
        },
    );
    assert!(ws_diff.is_identical);
    assert_eq!(ws_diff.added_lines, 0);
    assert_eq!(ws_diff.removed_lines, 0);

    let real_diff = compute_text_diff_with_options(
        "fn main() {\n    let x = 1;\n}\n",
        "fn main() {\n  let x = 2;\n}\n",
        &DiffOptions {
            ignore_whitespace: true,
            ..DiffOptions::default()
        },
    );
    assert!(!real_diff.is_identical);
    assert_eq!(real_diff.removed_lines, 1);
    assert_eq!(real_diff.added_lines, 1);
}

#[test]
fn git_file_head_returns_committed_content_and_honest_errors() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();
    write_raw(root, "file.txt", b"v1 committed\n");

    // Non-git dir fails honestly
    assert!(matches!(
        git_file_head(root, Path::new("file.txt")),
        Err(CodeError::GitError { .. })
    ));

    // Path traversal blocked
    assert!(matches!(
        git_file_head(root, Path::new("../secret.txt")),
        Err(CodeError::PathOutsideWorkspace { .. })
    ));

    // Initialize repo and commit
    let run_git = |args: &[&str]| {
        std::process::Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .expect("run git")
    };
    let init = run_git(&["init"]);
    if !init.status.success() {
        return; // skip if git unavailable in environment
    }
    let _ = run_git(&["config", "user.email", "test@riffwave.local"]);
    let _ = run_git(&["config", "user.name", "RiffWave Test"]);
    let _ = run_git(&["add", "file.txt"]);
    let commit = run_git(&["commit", "-m", "initial"]);
    assert!(commit.status.success());

    // Modify working tree and verify HEAD still returns v1
    write_raw(root, "file.txt", b"v2 modified\n");
    let head = git_file_head(root, Path::new("file.txt")).expect("git show head");
    assert_eq!(head, "v1 committed\n");

    // Untracked file fails honestly
    write_raw(root, "untracked.txt", b"hello\n");
    assert!(matches!(
        git_file_head(root, Path::new("untracked.txt")),
        Err(CodeError::GitError { .. })
    ));
}

#[test]
fn builtin_formatters_sql_xml_toml_css_and_jsonl() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();

    // 1. SQL formatter (DDL + SELECT/JOIN/WHERE/comments/strings)
    let raw_sql = "create table users(id bigint primary key not null,email varchar(255) unique not null,bio text default 'select from where');select u.id,u.email,o.total from users u left join orders o on u.id=o.user_id where u.active=true and o.total>=100 order by o.total desc limit 10;";
    let sql_res = format_code(root, Path::new("schema.sql"), raw_sql, "sql").expect("sql format");
    assert_eq!(sql_res.formatter, "builtin-sql");
    assert!(sql_res.changed);
    assert!(sql_res.formatted.contains("CREATE TABLE users ("));
    assert!(sql_res.formatted.contains("SELECT u.id,"));
    assert!(sql_res.formatted.contains("\nFROM users u"));
    assert!(sql_res.formatted.contains("\nLEFT JOIN orders o"));
    assert!(sql_res.formatted.contains("'select from where'"), "string literal must be preserved");
    assert!(sql_res.formatted.contains("\nWHERE u.active = TRUE"));

    // 2. XML formatter
    let raw_xml = "<?xml version=\"1.0\"?><root><item id=\"1\">hello</item><empty/></root>";
    let xml_res = format_code(root, Path::new("a.xml"), raw_xml, "xml").expect("xml format");
    assert_eq!(xml_res.formatter, "builtin-xml");
    assert!(xml_res.formatted.contains("  <item id=\"1\">hello</item>"));
    assert!(xml_res.formatted.contains("  <empty/>"));

    // 3. TOML formatter (valid + invalid error)
    let raw_toml = "[package]\nname=\"demo\"\nversion  =  \"0.1.0\"\n# keep comment\n";
    let toml_res = format_code(root, Path::new("Cargo.toml"), raw_toml, "toml").expect("toml format");
    assert!(toml_res.formatted.contains("name = \"demo\""));
    assert!(toml_res.formatted.contains("# keep comment"));
    let bad_toml = format_code(root, Path::new("bad.toml"), "[broken\nfoo =", "toml");
    assert!(bad_toml.is_err());

    // 4. CSS formatter
    let raw_css = ".btn{color:#fff;padding:4px 8px;}";
    let css_res = format_code(root, Path::new("a.css"), raw_css, "css").expect("css format");
    assert!(css_res.formatted.contains(".btn {"));
    assert!(css_res.formatted.contains("  color:#fff;") || css_res.formatted.contains("color: #fff;"));

    // 5. JSONL formatter
    let raw_jsonl = "{ \"a\" : 1 }\n\n{ \"b\" : 2 }\n";
    let jsonl_res = format_code(root, Path::new("a.jsonl"), raw_jsonl, "jsonl").expect("jsonl format");
    assert_eq!(jsonl_res.formatter, "builtin-jsonl");
    assert_eq!(jsonl_res.formatted, "{\"a\":1}\n{\"b\":2}\n");
}

#[test]
fn inspect_document_sql_schema_toml_jsonc_csv_and_markup() {
    use core_code::{inspect_document, InspectionPayload};

    // 1. SQL DDL schema + FK + statements
    let sql = r#"
CREATE TABLE users (
  id BIGINT PRIMARY KEY NOT NULL,
  email VARCHAR(255) UNIQUE NOT NULL,
  role VARCHAR(32) DEFAULT 'member'
);
CREATE TABLE orders (
  id BIGINT PRIMARY KEY NOT NULL,
  user_id BIGINT NOT NULL REFERENCES users(id),
  amount DECIMAL(10, 2) NOT NULL
);
CREATE VIEW active_orders AS SELECT * FROM orders;
CREATE INDEX idx_orders_user ON orders(user_id);
CREATE TRIGGER trg_orders AFTER INSERT ON orders BEGIN SELECT 1; END;
WITH recent AS (SELECT id FROM orders) SELECT * FROM recent;
"#;
    let ins = inspect_document(sql, "sql");
    assert!(ins.valid, "unexpected sql diagnostics: {:?}", ins.diagnostics);
    match ins.payload {
        InspectionPayload::Sql {
            statements,
            tables,
            views,
            indexes,
            triggers,
            ctes,
            ..
        } => {
            assert_eq!(tables.len(), 2);
            assert_eq!(tables[0].name, "users");
            assert_eq!(tables[0].columns.len(), 3);
            assert!(tables[0].columns[0].primary_key);
            assert!(tables[0].columns[1].unique);
            assert_eq!(tables[1].columns[1].references.as_ref().unwrap().table, "users");
            assert_eq!(views.len(), 1);
            assert_eq!(indexes.len(), 1);
            assert_eq!(triggers.len(), 1);
            assert_eq!(ctes.len(), 1);
            assert!(statements.ddl >= 5);
        }
        other => panic!("expected sql payload, got {other:?}"),
    }

    // SQL unclosed string diagnostic
    let bad_sql = inspect_document("SELECT 'oops", "sql");
    assert!(!bad_sql.valid);
    assert!(!bad_sql.diagnostics.is_empty());

    // 2. JSONC comments + trailing comma
    let jsonc = "{\n  // comment\n  \"a\": 1,\n  \"b\": [1, 2,],\n}\n";
    let jc = inspect_document(jsonc, "jsonc");
    assert!(jc.valid);

    // 3. TOML valid + invalid line diagnostic
    let tv = inspect_document("[server]\nport = 8080\n", "toml");
    assert!(tv.valid);
    let tb = inspect_document("a = 1\nb = [unclosed\n", "toml");
    assert!(!tb.valid);
    assert_eq!(tb.diagnostics[0].line, 2);

    // 4. CSV RFC-4180 + column type inference
    let csv = "id,name,active,created\n1,\"Alice, Jr.\",true,2026-01-02\n2,Bob,false,2026-02-03\n";
    let ci = inspect_document(csv, "csv");
    assert!(ci.valid);
    match ci.payload {
        InspectionPayload::Table {
            headers,
            column_types,
            total_rows,
            rows,
            ..
        } => {
            assert_eq!(headers, vec!["id", "name", "active", "created"]);
            assert_eq!(column_types, vec!["number", "string", "boolean", "date"]);
            assert_eq!(total_rows, 2);
            assert_eq!(rows[0][1], "Alice, Jr.");
        }
        other => panic!("expected table payload, got {other:?}"),
    }

    // 5. XML mismatch detection
    let xml_bad = inspect_document("<root>\n  <a><b></a>\n</root>", "xml");
    assert!(!xml_bad.valid);
    assert!(!xml_bad.diagnostics.is_empty());

    // 6. SQL symbol extraction
    let syms = extract_file_symbols(sql, "sql");
    assert!(syms.iter().any(|s| s.kind == SymbolKind::Table && s.name == "users"));
    assert!(syms.iter().any(|s| s.kind == SymbolKind::View && s.name == "active_orders"));
    assert!(syms.iter().any(|s| s.kind == SymbolKind::Index && s.name == "idx_orders_user"));
    assert!(syms.iter().any(|s| s.kind == SymbolKind::Trigger && s.name == "trg_orders"));
}

fn build_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut cd = Vec::new();
    for (name, data) in entries {
        let lfh_offset = out.len() as u32;
        let nb = name.as_bytes();
        // Local file header
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&0u16.to_le_bytes()); // stored
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes()); // crc
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(nb);
        out.extend_from_slice(data);
        // Central directory header
        cd.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
        cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
        cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&lfh_offset.to_le_bytes());
        cd.extend_from_slice(nb);
    }
    let cd_offset = out.len() as u32;
    out.extend_from_slice(&cd);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(cd.len() as u32).to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

#[test]
fn inspect_binary_png_zip_xlsx_docx_and_hex_window() {
    use core_code::{inspect_binary_file, read_hex_window, BinaryInspection};

    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();

    // 1. PNG header dimension sniff
    let mut png = Vec::new();
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&640u32.to_be_bytes());
    png.extend_from_slice(&480u32.to_be_bytes());
    png.extend_from_slice(&[8, 6, 0, 0, 0]);
    write_raw(root, "pic.png", &png);

    match inspect_binary_file(root, Path::new("pic.png")).expect("inspect png") {
        BinaryInspection::Image {
            mime,
            width,
            height,
            ..
        } => {
            assert_eq!(mime, "image/png");
            assert_eq!(width, Some(640));
            assert_eq!(height, Some(480));
        }
        other => panic!("expected image, got {other:?}"),
    }

    // 2. Windowed Hex reader
    let hw = read_hex_window(root, Path::new("pic.png"), 0, Some(16)).expect("hex window");
    assert_eq!(hw.bytes.len(), 16);
    assert_eq!(&hw.bytes[..8], b"\x89PNG\r\n\x1a\n");

    // 3. Synthetic XLSX
    let xlsx = build_stored_zip(&[
        (
            "xl/workbook.xml",
            br#"<workbook><sheets><sheet name="Users" r:id="rId1"/></sheets></workbook>"#,
        ),
        (
            "xl/_rels/workbook.xml.rels",
            br#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>"#,
        ),
        (
            "xl/sharedStrings.xml",
            br#"<sst><si><t>Name</t></si><si><t>Score</t></si><si><t>Alice</t></si></sst>"#,
        ),
        (
            "xl/worksheets/sheet1.xml",
            br#"<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row><c r="A2" t="s"><v>2</v></c><c r="B2"><v>99</v></c></row></sheetData></worksheet>"#,
        ),
    ]);
    write_raw(root, "data.xlsx", &xlsx);
    match inspect_binary_file(root, Path::new("data.xlsx")).expect("inspect xlsx") {
        BinaryInspection::Xlsx { sheets, .. } => {
            assert_eq!(sheets.len(), 1);
            assert_eq!(sheets[0].name, "Users");
            assert_eq!(sheets[0].headers, vec!["Name", "Score"]);
            assert_eq!(sheets[0].rows[0], vec!["Alice", "99"]);
        }
        other => panic!("expected xlsx, got {other:?}"),
    }

    // 4. Synthetic DOCX
    let docx = build_stored_zip(&[(
        "word/document.xml",
        br#"<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Hello Doc</w:t></w:r></w:p><w:p><w:r><w:t>Body text</w:t></w:r></w:p></w:body></w:document>"#,
    )]);
    write_raw(root, "note.docx", &docx);
    match inspect_binary_file(root, Path::new("note.docx")).expect("inspect docx") {
        BinaryInspection::Docx { blocks, .. } => {
            assert_eq!(blocks.len(), 2);
            assert_eq!(blocks[0].block_type, "heading");
            assert_eq!(blocks[0].level, Some(1));
            assert_eq!(blocks[0].text.as_deref(), Some("Hello Doc"));
            assert_eq!(blocks[1].text.as_deref(), Some("Body text"));
        }
        other => panic!("expected docx, got {other:?}"),
    }

    // 5. Generic ZIP archive listing
    let zip = build_stored_zip(&[("src/main.rs", b"fn main() {}")]);
    write_raw(root, "bundle.zip", &zip);
    match inspect_binary_file(root, Path::new("bundle.zip")).expect("inspect zip") {
        BinaryInspection::Archive { total_entries, entries, .. } => {
            assert_eq!(total_entries, 1);
            assert_eq!(entries[0].name, "src/main.rs");
        }
        other => panic!("expected archive, got {other:?}"),
    }
}
