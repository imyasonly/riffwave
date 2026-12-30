pub mod commands;

use commands::{
    app_icon::{app_set_icon, app_set_tray_language, apply_icon_to_window, init_system_tray},
    bridge::{bridge_list_diagnostics, bridge_push_diagnostic, BridgeState},
    code::{
        code_build_file_tree, code_compute_diff, code_create_dir, code_create_file,
        code_cancel_symbols, code_workspace_symbols, code_delete_path, code_detect_formatters, code_file_symbols, code_find_definitions, code_find_usages,
        code_format_document, code_git_file_head, code_inspect_binary, code_inspect_document,
        code_list_dir, code_list_files, code_read_full_text, code_read_hex_window, code_read_window,
        code_copy_path, code_rename_path, code_replace_in_workspace, code_reveal_in_explorer,
        code_search_workspace,
        code_search_workspace_v2, code_write_file, CodeEngineState,
    },
    db::{
        db_clear_history, db_delete_connection, db_delete_query, db_describe_table, db_disconnect,
        db_error_to_diagnostic, db_execute_query, db_explain_query, db_export_result,
        db_fetch_metrics, db_fetch_table_data, db_get_schema_tree, db_list_connections,
        db_list_history, db_list_saved_queries, db_mcp_get_status, db_mcp_reveal_token,
        db_mcp_rotate_token, db_mcp_set_connection_access, db_mcp_start_server,
        db_mcp_stop_server, db_mcp_test_tool, db_mcp_update_settings, db_mongo_mutate,
        db_mongo_query, db_mutate_row, db_parse_uri, db_query_audit_log, db_redis_delete_key,
        db_redis_exec, db_redis_get_key, db_redis_scan_keys, db_redis_set_key,
        db_save_connection, db_save_query, db_test_connection, db_test_connection_draft, DbState,
    },
    git::{
        git_abort_operation, git_accept_conflict_side, git_add_ignore_rule, git_add_remote,
        git_add_worktree, git_apply_patch, git_blame_file, git_checkout_branch,
        git_checkout_detached, git_checkout_remote_branch, git_cherry_pick, git_clear_stashes,
        git_commit, git_commit_changelist, git_commit_file_diff, git_commit_files,
        git_commit_fixup, git_commit_graph, git_commit_graph_page, git_compare_refs_file_diff,
        git_compare_refs_files, git_conflict_diagnostic, git_continue_operation, git_create_branch,
        git_create_changelist, git_create_checkpoint, git_create_tag, git_clear_checkpoints,
        git_delete_branch, git_delete_changelist, git_delete_checkpoint,
        git_delete_remote_branch, git_delete_tag, git_diff_checkpoint,
        git_review_checkpoint, git_undo_checkpoint_review,
        git_discard_file, git_discard_hunk, git_discard_lines, git_discover_repos,
        git_drop_commits,
        git_export_commit_patch,
        git_export_working_patch, git_file_diff, git_file_history, git_generate_commit_message,
        git_clear_command_logs, git_list_command_logs, GitLogState,
        git_get_conflict, git_get_repo_config, git_init_repo, git_list_checkpoints,
        git_list_merged_branches, git_list_reflog, git_list_worktrees, git_merge_branch,
        git_move_file_changelist, git_prune_worktrees, git_push_tag, git_push_up_to_commit,
        git_rebase_onto_branch, git_rebase_plan, git_rebase_skip, git_remote_action,
        git_remote_action_v2, git_remove_remote, git_remove_worktree, git_rename_branch,
        git_rename_changelist, git_rename_remote, git_reset_to, git_resolve_conflict,
        git_resolve_repo_root,
        git_restore_checkpoint, git_revert_commit, git_reword_commit, git_run_interactive_rebase,
        git_set_remote_url, git_set_repo_config, git_show_file, git_squash_commits, git_stage_all, git_stage_file, git_stage_files,
        git_stage_hunk, git_stage_lines, git_stash_apply, git_stash_branch, git_stash_drop,
        git_stash_file_diff, git_stash_files, git_stash_pop, git_stash_push, git_stash_push_paths,
        git_status, git_toggle_worktree_lock, git_uncommit_head, git_unstage_all, git_unstage_file,
        git_unstage_hunk, git_unstage_lines,
    },
    harness::{
        harness_answer_question, harness_apply_local_imports, harness_cancel_session,
        harness_clear_usage, harness_close_acp_session, harness_compact_session,
        harness_delete_alias, harness_delete_custom_cli, harness_delete_failover_group,
        harness_delete_mcp_server, harness_delete_plugin, harness_delete_provider,
        harness_delete_session, harness_detect_clis, harness_discover_local_imports,
        harness_fetch_provider_models, harness_gateway_status, harness_list_acp_agents,
        harness_list_aliases, harness_list_failover_groups, harness_list_jobs,
        harness_list_mcp_servers, harness_list_plugins, harness_list_providers,
        harness_list_sessions, harness_list_skills, harness_list_usage, harness_list_worktrees,
        harness_preview_redaction, harness_probe_acp_options, harness_probe_mcp_server,
        harness_remove_worktree, harness_reset_route_health, harness_resolve_approval,
        harness_route_health, harness_save_skill, harness_send_prompt,
        harness_set_acp_config_option, harness_set_active_provider, harness_start_job,
        harness_stop_job, harness_suggest_launch_scripts, harness_test_provider,
        harness_toggle_gateway, harness_toggle_plugin, harness_toggle_skill,
        harness_update_gateway_settings, harness_upsert_alias, harness_upsert_custom_cli,
        harness_upsert_failover_group, harness_upsert_mcp_server, harness_upsert_plugin,
        harness_upsert_provider, HarnessState,
    },
    http::{
        http_clear_history, http_discover_routes, http_execute_request, http_load_collections, http_save_request,
        HttpState,
    },
    ops::{
        ops_container_action, ops_delete_host, ops_delete_quick_command, ops_delete_recipe,
        ops_discover_log_sources, ops_exec_ssh, ops_fetch_container_stats, ops_fetch_metrics,
        ops_import_ssh_config_apply,
        ops_import_ssh_config_preview, ops_kill_process, ops_list_hosts, ops_list_known_hosts,
        ops_list_processes, ops_list_quick_commands, ops_list_recipes, ops_log_to_diagnostic,
        ops_mcp_get_status, ops_mcp_reveal_token, ops_mcp_rotate_token, ops_mcp_set_host_access,
        ops_mcp_start_server, ops_mcp_stop_server, ops_mcp_test_tool, ops_mcp_update_settings,
        ops_probe_ssh_agent, ops_query_audit_log, ops_remove_known_host, ops_run_recipe, ops_save_host,
        ops_save_quick_command, ops_save_recipe, ops_sftp_cancel_transfer, ops_sftp_chmod,
        ops_sftp_delete, ops_sftp_download, ops_sftp_list, ops_sftp_mkdir, ops_sftp_preview_file,
        ops_sftp_read_text,
        ops_sftp_rename, ops_sftp_toggle_bookmark, ops_sftp_touch, ops_sftp_upload,
        ops_sftp_write_text, ops_shell_attach, ops_shell_clear, ops_shell_close, ops_shell_open,
        ops_shell_resize, ops_shell_sync_cd, ops_shell_write, ops_tail_logs, ops_test_connection, ops_trust_host_key,
        ops_tunnel_delete_rule, ops_tunnel_list, ops_tunnel_save_rule, ops_tunnel_start,
        ops_tunnel_stop, OpsState,
    },
    shell_assoc::{
        shell_ensure_open_with_registered, shell_get_open_with_status, shell_register_open_with,
        shell_unregister_open_with,
    },
    splash::{
        app_finish_splash, app_set_startup_splash, app_splash_ready, init_startup_splash,
    },
    terminal::{
        terminal_attach, terminal_clear, terminal_create, terminal_kill, terminal_list_profiles,
        terminal_resize, terminal_write, TerminalState,
    },
    updater::{
        updater_cancel_download, updater_check, updater_download, updater_get_state,
        updater_install_and_restart, updater_open_external, updater_update_settings, UpdaterState,
    },
    window::{
        app_take_pending_launch_targets, dispatch_incoming_targets, parse_incoming_args,
        window_open_workspace, window_report_workspace, WindowManagerState,
    },
};
use core_harness::{start_local_gateway_on, DEFAULT_GATEWAY_HOST, DEFAULT_GATEWAY_PORT};
use std::path::Path;
use tauri::{Emitter, Manager, RunEvent, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let harness_state = HarnessState::init_default();
    let ops_state = OpsState::init_default();
    let db_state = DbState::init_default();
    let git_log_state = GitLogState::default();
    let terminal_state = TerminalState::default();

    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
        let targets = parse_incoming_args(&args, Some(Path::new(&cwd)), true);
        dispatch_incoming_targets(app, targets);
    }));

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .manage(WindowManagerState::default())
        .manage(BridgeState::default())
        .manage(harness_state)
        .manage(CodeEngineState::default())
        .manage(HttpState::default())
        .manage(ops_state)
        .manage(db_state)
        .manage(git_log_state.clone())
        .manage(terminal_state)
        .manage(UpdaterState::default())
        .on_window_event(|window, event| {
            match event {
                WindowEvent::Focused(true) => {
                    let state = window.state::<WindowManagerState>();
                    if let Ok(mut last) = state.last_focused_label.lock() {
                        *last = Some(window.label().to_string());
                    };
                }
                WindowEvent::Destroyed => {
                    let state = window.state::<WindowManagerState>();
                    if let Ok(mut map) = state.window_workspaces.lock() {
                        map.remove(window.label());
                    };
                    if let Ok(mut last) = state.last_focused_label.lock() {
                        if last.as_deref() == Some(window.label()) {
                            *last = None;
                        }
                    };
                }
                _ => {}
            }
        })
        .setup(move |app| {
            // Capture cold-start file/folder arguments so the frontend pulls them once mounted.
            let startup_args: Vec<String> = std::env::args().collect();
            let startup_cwd = std::env::current_dir().ok();
            let startup_targets = parse_incoming_args(&startup_args, startup_cwd.as_deref(), true);
            if !startup_targets.is_empty() {
                let wm = app.state::<WindowManagerState>();
                if let Ok(mut pending) = wm.pending_targets.lock() {
                    pending.extend(startup_targets);
                };
            }

            let log_handle = app.handle().clone();
            let log_store = git_log_state.clone();
            core_git::set_git_command_observer(std::sync::Arc::new(move |entry| {
                log_store.push(entry.clone());
                let _ = log_handle.emit("riffwave:git-log", &entry);
            }));

            #[cfg(target_os = "windows")]
            if let Some(win) = app.get_webview_window("main") {
                if window_vibrancy::apply_mica(&win, None).is_ok() {
                    let _ = win.eval(
                        "document.documentElement.setAttribute('data-vibrancy', 'mica')",
                    );
                }
            }

            if let Some(win) = app.get_webview_window("main") {
                apply_icon_to_window(app.handle(), &win);
            }
            if let Err(err) = init_system_tray(app) {
                eprintln!("[riffwave] failed to initialize system tray: {err}");
            }
            app.state::<UpdaterState>().init_with_app(app.handle());
            init_startup_splash(app);

            let state = app.state::<HarnessState>();
            let store = state.store.clone();
            let gateway_slot = state.gateway.clone();
            tauri::async_runtime::spawn(async move {
                let port = store.snapshot().gateway.port;
                let target_port = if port == 0 { DEFAULT_GATEWAY_PORT } else { port };
                if let Ok(handle) =
                    start_local_gateway_on(store, DEFAULT_GATEWAY_HOST, target_port).await
                {
                    let mut guard = gateway_slot.lock().await;
                    *guard = Some(handle);
                }
            });

            let ops_app_handle = app.handle().clone();
            if ops_app_handle.state::<OpsState>().should_auto_start_mcp() {
                tauri::async_runtime::spawn(async move {
                    let ops_state = ops_app_handle.state::<OpsState>();
                    if let Err(err) = ops_state.start_mcp_server_inner(ops_app_handle.clone()).await
                    {
                        eprintln!("[riffwave-ops-mcp] auto-start skipped: {err}");
                    }
                });
            }

            let db_app_handle = app.handle().clone();
            if db_app_handle.state::<DbState>().should_auto_start_mcp() {
                tauri::async_runtime::spawn(async move {
                    let db_state = db_app_handle.state::<DbState>();
                    if let Err(err) = db_state.start_mcp_server_inner(db_app_handle.clone()).await {
                        eprintln!("[riffwave-db-mcp] auto-start skipped: {err}");
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // core-bridge
            bridge_list_diagnostics,
            bridge_push_diagnostic,
            // core-harness
            harness_gateway_status,
            harness_toggle_gateway,
            harness_update_gateway_settings,
            harness_list_providers,
            harness_upsert_provider,
            harness_delete_provider,
            harness_set_active_provider,
            harness_test_provider,
            harness_fetch_provider_models,
            harness_discover_local_imports,
            harness_apply_local_imports,
            harness_list_aliases,
            harness_upsert_alias,
            harness_delete_alias,
            harness_list_failover_groups,
            harness_upsert_failover_group,
            harness_delete_failover_group,
            harness_list_usage,
            harness_clear_usage,
            harness_route_health,
            harness_reset_route_health,
            harness_preview_redaction,
            harness_detect_clis,
            harness_upsert_custom_cli,
            harness_delete_custom_cli,
            harness_list_worktrees,
            harness_remove_worktree,
            harness_send_prompt,
            harness_cancel_session,
            harness_resolve_approval,
            harness_answer_question,
            harness_list_sessions,
            harness_delete_session,
            harness_compact_session,
            harness_list_jobs,
            harness_start_job,
            harness_stop_job,
            harness_suggest_launch_scripts,
            harness_list_acp_agents,
            harness_probe_acp_options,
            harness_set_acp_config_option,
            harness_close_acp_session,
            harness_list_mcp_servers,
            harness_upsert_mcp_server,
            harness_delete_mcp_server,
            harness_probe_mcp_server,
            harness_list_skills,
            harness_save_skill,
            harness_toggle_skill,
            harness_list_plugins,
            harness_upsert_plugin,
            harness_delete_plugin,
            harness_toggle_plugin,
            // core-code
            code_build_file_tree,
            code_list_dir,
            code_list_files,
            code_create_file,
            code_create_dir,
            code_rename_path,
            code_copy_path,
            code_delete_path,
            code_reveal_in_explorer,
            code_read_window,
            code_read_full_text,
            code_write_file,
            code_search_workspace,
            code_search_workspace_v2,
            code_replace_in_workspace,
            code_file_symbols,
            code_workspace_symbols,
            code_cancel_symbols,
            code_find_definitions,
            code_find_usages,
            code_detect_formatters,
            code_format_document,
            code_compute_diff,
            code_git_file_head,
            code_inspect_document,
            code_read_hex_window,
            code_inspect_binary,
            // core-git
            git_status,
            git_discover_repos,
            git_resolve_repo_root,
            git_commit_graph,
            git_commit_graph_page,
            git_commit_files,
            git_commit_file_diff,
            git_compare_refs_files,
            git_compare_refs_file_diff,
            git_file_diff,
            git_show_file,
            git_stage_file,
            git_stage_files,
            git_unstage_file,
            git_stage_all,
            git_unstage_all,
            git_stage_hunk,
            git_unstage_hunk,
            git_stage_lines,
            git_unstage_lines,
            git_discard_hunk,
            git_discard_lines,
            git_discard_file,
            git_commit,
            git_checkout_branch,
            git_create_branch,
            git_checkout_detached,
            git_checkout_remote_branch,
            git_delete_branch,
            git_rename_branch,
            git_merge_branch,
            git_rebase_onto_branch,
            git_cherry_pick,
            git_revert_commit,
            git_reset_to,
            git_continue_operation,
            git_abort_operation,
            git_rebase_skip,
            git_create_tag,
            git_delete_tag,
            git_remote_action,
            git_remote_action_v2,
            git_stash_push,
            git_stash_apply,
            git_stash_pop,
            git_stash_drop,
            git_stash_files,
            git_stash_file_diff,
            git_stash_branch,
            git_create_changelist,
            git_rename_changelist,
            git_delete_changelist,
            git_move_file_changelist,
            git_commit_changelist,
            git_file_history,
            git_blame_file,
            git_list_reflog,
            git_generate_commit_message,
            git_get_conflict,
            git_resolve_conflict,
            git_conflict_diagnostic,
            git_rebase_plan,
            git_run_interactive_rebase,
            git_list_checkpoints,
            git_create_checkpoint,
            git_diff_checkpoint,
            git_review_checkpoint,
            git_undo_checkpoint_review,
            git_restore_checkpoint,
            git_delete_checkpoint,
            git_clear_checkpoints,
            git_init_repo,
            git_list_worktrees,
            git_add_worktree,
            git_remove_worktree,
            git_toggle_worktree_lock,
            git_prune_worktrees,
            git_add_remote,
            git_set_remote_url,
            git_rename_remote,
            git_remove_remote,
            git_delete_remote_branch,
            git_push_tag,
            git_push_up_to_commit,
            git_uncommit_head,
            git_reword_commit,
            git_drop_commits,
            git_squash_commits,
            git_commit_fixup,
            git_list_merged_branches,
            git_stash_push_paths,
            git_clear_stashes,
            git_accept_conflict_side,
            git_export_commit_patch,
            git_export_working_patch,
            git_apply_patch,
            git_add_ignore_rule,
            git_get_repo_config,
            git_set_repo_config,
            git_list_command_logs,
            git_clear_command_logs,
            // terminal (ConPTY / PTY)
            terminal_list_profiles,
            terminal_create,
            terminal_attach,
            terminal_write,
            terminal_clear,
            terminal_resize,
            terminal_kill,
            // core-http
            http_load_collections,
            http_save_request,
            http_execute_request,
            http_discover_routes,
            http_clear_history,
            // core-ops
            ops_list_hosts,
            ops_save_host,
            ops_delete_host,
            ops_test_connection,
            ops_probe_ssh_agent,
            ops_trust_host_key,
            ops_list_known_hosts,
            ops_remove_known_host,
            ops_import_ssh_config_preview,
            ops_import_ssh_config_apply,
            ops_shell_open,
            ops_shell_attach,
            ops_shell_write,
            ops_shell_sync_cd,
            ops_shell_resize,
            ops_shell_clear,
            ops_shell_close,
            ops_fetch_metrics,
            ops_fetch_container_stats,
            ops_list_processes,
            ops_kill_process,
            ops_container_action,
            ops_exec_ssh,
            ops_tail_logs,
            ops_discover_log_sources,
            ops_log_to_diagnostic,
            ops_sftp_list,
            ops_sftp_mkdir,
            ops_sftp_touch,
            ops_sftp_delete,
            ops_sftp_rename,
            ops_sftp_chmod,
            ops_sftp_preview_file,
            ops_sftp_read_text,
            ops_sftp_write_text,
            ops_sftp_upload,
            ops_sftp_download,
            ops_sftp_cancel_transfer,
            ops_sftp_toggle_bookmark,
            ops_tunnel_list,
            ops_tunnel_save_rule,
            ops_tunnel_delete_rule,
            ops_tunnel_start,
            ops_tunnel_stop,
            ops_list_recipes,
            ops_save_recipe,
            ops_delete_recipe,
            ops_run_recipe,
            ops_list_quick_commands,
            ops_save_quick_command,
            ops_delete_quick_command,
            ops_query_audit_log,
            ops_mcp_get_status,
            ops_mcp_update_settings,
            ops_mcp_start_server,
            ops_mcp_stop_server,
            ops_mcp_rotate_token,
            ops_mcp_reveal_token,
            ops_mcp_set_host_access,
            ops_mcp_test_tool,
            // core-db
            db_list_connections,
            db_save_connection,
            db_delete_connection,
            db_test_connection,
            db_test_connection_draft,
            db_disconnect,
            db_parse_uri,
            db_get_schema_tree,
            db_describe_table,
            db_fetch_table_data,
            db_mutate_row,
            db_execute_query,
            db_explain_query,
            db_export_result,
            db_redis_scan_keys,
            db_redis_get_key,
            db_redis_set_key,
            db_redis_delete_key,
            db_redis_exec,
            db_mongo_query,
            db_mongo_mutate,
            db_list_saved_queries,
            db_save_query,
            db_delete_query,
            db_list_history,
            db_clear_history,
            db_fetch_metrics,
            db_error_to_diagnostic,
            db_query_audit_log,
            db_mcp_get_status,
            db_mcp_update_settings,
            db_mcp_start_server,
            db_mcp_stop_server,
            db_mcp_rotate_token,
            db_mcp_reveal_token,
            db_mcp_set_connection_access,
            db_mcp_test_tool,
            // window & launch target routing
            app_set_icon,
            app_set_tray_language,
            app_set_startup_splash,
            app_splash_ready,
            app_finish_splash,
            app_take_pending_launch_targets,
            window_open_workspace,
            window_report_workspace,
            // OS shell "Open With" integration
            shell_get_open_with_status,
            shell_register_open_with,
            shell_unregister_open_with,
            shell_ensure_open_with_registered,
            // in-app updater
            updater_get_state,
            updater_update_settings,
            updater_check,
            updater_download,
            updater_cancel_download,
            updater_install_and_restart,
            updater_open_external,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build RiffWave desktop workbench");

    app.run(|app_handle, event| {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let RunEvent::Opened { urls } = &event {
            let raw: Vec<String> = urls.iter().map(|u| u.to_string()).collect();
            let targets = parse_incoming_args(&raw, None, false);
            dispatch_incoming_targets(app_handle, targets);
        }
        if matches!(event, RunEvent::Exit) {
            if let Some(term_state) = app_handle.try_state::<TerminalState>() {
                term_state.kill_all();
            }
            if let Some(harness_state) = app_handle.try_state::<HarnessState>() {
                harness_state.shutdown_all();
            }
            if let Some(ops_state) = app_handle.try_state::<OpsState>() {
                ops_state.shutdown_all();
            }
            if let Some(db_state) = app_handle.try_state::<DbState>() {
                db_state.shutdown_all();
            }
        }
    });
}
