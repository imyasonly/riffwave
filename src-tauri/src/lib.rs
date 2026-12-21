pub mod commands;

use commands::{
    bridge::{bridge_list_diagnostics, bridge_push_diagnostic, BridgeState},
    code::{
        code_build_file_tree, code_compute_diff, code_read_full_text, code_read_window,
        code_search_workspace, code_write_file, CodeEngineState,
    },
    git::{
        git_checkout_branch, git_commit, git_commit_graph, git_conflict_diagnostic,
        git_create_checkpoint, git_diff_checkpoint, git_discard_file, git_file_diff,
        git_get_conflict, git_list_checkpoints, git_rebase_plan, git_remote_action,
        git_resolve_conflict, git_restore_checkpoint, git_run_interactive_rebase, git_stage_file,
        git_stage_hunk, git_status, git_unstage_file, git_unstage_hunk,
    },
    harness::{
        harness_detect_clis, harness_gateway_status, harness_list_providers, harness_send_prompt,
        harness_toggle_gateway, harness_upsert_provider, HarnessState,
    },
    http::{
        http_discover_routes, http_execute_request, http_load_collections, http_save_request,
        HttpState,
    },
    ops::{
        ops_exec_ssh, ops_fetch_metrics, ops_list_hosts, ops_list_recipes, ops_log_to_diagnostic,
        ops_run_recipe, ops_save_host, ops_sftp_download, ops_sftp_list, ops_sftp_mkdir,
        ops_sftp_upload, ops_tail_logs, OpsState,
    },
};
use core_harness::{start_local_gateway_on, DEFAULT_GATEWAY_HOST, DEFAULT_GATEWAY_PORT};
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let harness_state = HarnessState::init_default();
    let ops_state = OpsState::init_default();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(BridgeState::default())
        .manage(harness_state)
        .manage(CodeEngineState::default())
        .manage(HttpState::default())
        .manage(ops_state)
        .setup(|app| {
            // Auto-start local multi-protocol AI gateway in background (best-effort)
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
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // core-bridge
            bridge_list_diagnostics,
            bridge_push_diagnostic,
            // core-harness
            harness_gateway_status,
            harness_toggle_gateway,
            harness_list_providers,
            harness_upsert_provider,
            harness_detect_clis,
            harness_send_prompt,
            // core-code
            code_build_file_tree,
            code_read_window,
            code_read_full_text,
            code_write_file,
            code_search_workspace,
            code_compute_diff,
            // core-git
            git_status,
            git_commit_graph,
            git_file_diff,
            git_stage_file,
            git_unstage_file,
            git_stage_hunk,
            git_unstage_hunk,
            git_discard_file,
            git_commit,
            git_checkout_branch,
            git_remote_action,
            git_get_conflict,
            git_resolve_conflict,
            git_conflict_diagnostic,
            git_rebase_plan,
            git_run_interactive_rebase,
            git_list_checkpoints,
            git_create_checkpoint,
            git_diff_checkpoint,
            git_restore_checkpoint,
            // core-http
            http_load_collections,
            http_save_request,
            http_execute_request,
            http_discover_routes,
            // core-ops
            ops_list_hosts,
            ops_save_host,
            ops_fetch_metrics,
            ops_exec_ssh,
            ops_tail_logs,
            ops_log_to_diagnostic,
            ops_sftp_list,
            ops_sftp_mkdir,
            ops_sftp_upload,
            ops_sftp_download,
            ops_list_recipes,
            ops_run_recipe,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run RiffWave desktop workbench");
}
