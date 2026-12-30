//! Pure-Rust SSH/SFTP engine, jump-host chaining, outbound proxy dialing,
//! encrypted credential storage, TOFU known_hosts, hash-chained audit logging,
//! port forwarding tunnels, interactive PTY shell streaming, one-click deploy
//! recipes, and agentless server monitoring.
//!
//! Built on `russh` + `russh-sftp` with zero C/OpenSSL dependencies so Windows MSVC,
//! macOS, and Linux builds stay clean and portable.

pub mod agent;
pub mod audit;
pub mod cwd;
pub mod deploy;
pub mod diagnostic;
pub mod error;
pub mod jump;
pub mod known_hosts;
pub mod mcp;
pub mod metrics;
pub mod models;
pub mod ppk;
pub mod proxy;
pub mod secret;
pub mod sftp;
pub mod ssh;
pub mod ssh_config;
pub mod store;
pub mod tunnel;

pub use agent::{
    authenticate_with_agent, probe_ssh_agent, AgentKey, AgentKeyInfo, AgentSignError, AgentStatus,
    SshAgentClient,
};
pub use audit::{
    append_audit_record, query_audit_log, redact_audit_text, AuditEntry, AuditQueryFilter,
    AuditQueryResult, NewAuditRecord, AUDIT_GENESIS_HASH,
};
pub use cwd::CwdTracker;
pub use deploy::{
    build_deploy_plan, execute_deploy_recipe, execute_deploy_recipe_with_progress,
    run_local_command, validate_recipe,
};
pub use diagnostic::{
    deploy_failure_to_diagnostic, log_error_to_diagnostic, log_error_to_diagnostic_by_label,
};
pub use error::OpsError;
pub use jump::{resolve_jump_chain, MAX_JUMP_HOPS};
pub use known_hosts::{HostKeyStatus, KnownHostEntry, KnownHostsStore};
pub use metrics::{
    fetch_docker_container_stats_via_session, fetch_host_metrics, fetch_host_metrics_via_session,
    fetch_host_processes_via_session, format_uptime_human, kill_remote_process_via_session,
    parse_docker_ps, parse_proc_metrics, parse_process_list, run_container_action_via_session,
    DOCKER_STATS_PROBE_COMMAND, EXTENDED_METRICS_PROBE_COMMAND, METRICS_PROBE_COMMAND,
    PROCESS_LIST_PROBE_COMMAND,
};
pub use models::{
    generate_mcp_bearer_token, normalize_term_type, AuthConfig, CommandOutput,
    ConnectionTestResult, ContainerAction, ContainerSummary, CustomDeployStep, DeployPlan,
    DeployRecipe, DeployRunReport, DeployStepKind, DeployStepPlan, DeployStepResult,
    DiskMountSummary, HostMetrics, HostProfile, HostProfileSummary, HostSystemInfo, LogSource,
    LogTailOptions, LogTailResult, McpAuthMode, McpOAuthSettings, McpSettings, OpsStoreData,
    QuickCommandItem, RemoteDirEntry, RemoteEntryKind, RemoteProcessInfo, StepStatus,
    TransferSummary, TunnelKind, TunnelRule, TunnelRuntimeInfo, DEFAULT_CONNECT_TIMEOUT_SECS,
    DEFAULT_KEEPALIVE_SECS, DEFAULT_SSH_PORT, DEFAULT_TAIL_LINES, DEFAULT_TERM_TYPE,
};
pub use ppk::{decode_ppk, is_ppk};
pub use proxy::{dial_tcp, parse_proxy_url, resolve_proxy, ProxyConfig, ProxyKind};
pub use russh_sftp::client::SftpSession;
pub use secret::{SecretString, SecretVault, ENC_PREFIX};
pub use sftp::{
    chmod_remote_path_via_session, download_file, download_file_via_session,
    download_file_with_progress, format_unix_permissions, friendly_sftp_error,
    join_remote_posix_path, list_remote_dir, list_remote_dir_via_session, mkdir_remote,
    mkdir_remote_via_session, open_sftp_session, read_remote_bytes_via_session,
    read_remote_text_via_session,
    remove_remote_path, remove_remote_path_via_session, rename_remote_path_via_session,
    touch_remote_file_via_session, upload_directory_via_session, upload_file,
    upload_file_via_session, upload_file_with_progress, write_remote_text_via_session,
};
pub use ssh::{
    build_log_tail_command, detect_error_lines, exec_command, shell_escape_single_quoted,
    tail_service_logs, tail_service_logs_via_session, test_host_connection,
    test_host_connection_keep_session, BoundedCommandOutput, HostKeyPolicy,
    InteractiveShellStreams, ShellInputCommand, ShellStreamEvent, ShellWriterHandle,
    SshClientHandler, SshConnectOptions, SshSession, COMPAT_CIPHER, COMPAT_KEX, COMPAT_MAC,
};
pub use ssh_config::{
    is_valid_hostname, parse_default_ssh_config, parse_ssh_config_file, parse_ssh_config_str,
    ImportedSshHost,
};
pub use store::{
    load_hosts_json, load_hosts_toml, load_ops_store_decrypted, load_ops_store_json,
    load_ops_store_toml, load_recipes_json, load_recipes_toml, save_hosts_json, save_hosts_toml,
    save_ops_store_encrypted, save_ops_store_json, save_ops_store_toml, save_recipes_json,
    save_recipes_toml,
};
pub use tunnel::{
    spawn_dynamic_socks5, spawn_local_forward, start_remote_forward, stop_remote_forward,
    RemoteForwardMap, RemoteForwardTarget, TunnelCounters,
};

#[cfg(test)]
mod tests {
    use core_bridge::{DiagnosticContext, DiagnosticSeverity, PromptLocale};
    use tempfile::TempDir;

    use super::*;

    fn sample_host() -> HostProfile {
        HostProfile {
            id: "prod-6c6g".to_string(),
            label: "6c6g-prod".to_string(),
            address: "198.51.100.10".to_string(),
            port: 22,
            username: "deploy".to_string(),
            auth: AuthConfig::KeyFile {
                private_key_path: "/home/user/.ssh/id_ed25519".to_string(),
                passphrase: Some("super-secret-passphrase".to_string()),
            },
            known_host_fingerprint: None,
            tags: vec!["prod".to_string(), "web".to_string()],
            notes: Some("Primary production server".to_string()),
            connect_timeout_secs: 15,
            ..HostProfile::default()
        }
    }

    fn sample_recipe() -> DeployRecipe {
        DeployRecipe {
            id: "recipe-blog".to_string(),
            name: "Deploy Blog".to_string(),
            host_id: "prod-6c6g".to_string(),
            description: Some("Build Astro blog and sync to Caddy root".to_string()),
            local_workdir: None,
            local_build_cmd: Some("pnpm build".to_string()),
            local_dist_dir: "dist".to_string(),
            remote_target_dir: "/srv/blog.riffwave.top".to_string(),
            pre_deploy_cmd: Some("mkdir -p /srv/backups".to_string()),
            remote_reload_cmd: Some("systemctl reload caddy".to_string()),
            health_check_cmd: Some("curl -fsS https://blog.riffwave.top/".to_string()),
            service_log_source: Some(LogSource::SystemdUnit {
                unit: "caddy".to_string(),
            }),
            create_checkpoint_before_deploy: true,
            custom_steps: Vec::new(),
        }
    }

    #[test]
    fn debug_and_summary_never_leak_passwords_or_keys() {
        let pwd_host = HostProfile {
            auth: AuthConfig::Password {
                password: "ultra-secret-password-999".to_string(),
            },
            ..sample_host()
        };
        let dbg_pwd = format!("{pwd_host:?}");
        assert!(!dbg_pwd.contains("ultra-secret-password-999"));
        assert!(dbg_pwd.contains("[REDACTED]"));

        let key_host = sample_host();
        let dbg_key = format!("{key_host:?}");
        assert!(!dbg_key.contains("super-secret-passphrase"));
        assert!(dbg_key.contains("[REDACTED]"));

        let inline_host = HostProfile {
            auth: AuthConfig::InlineKey {
                private_key_pem: "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET_KEY_MATERIAL"
                    .to_string(),
                passphrase: Some("inline-secret".to_string()),
            },
            ..sample_host()
        };
        let dbg_inline = format!("{inline_host:?}");
        assert!(!dbg_inline.contains("SECRET_KEY_MATERIAL"));
        assert!(!dbg_inline.contains("inline-secret"));

        let summary = key_host.to_summary();
        assert_eq!(summary.auth_kind, "key_file");
        assert_eq!(
            summary.private_key_path.as_deref(),
            Some("/home/user/.ssh/id_ed25519")
        );
    }

    #[test]
    fn parses_proc_metrics_and_docker_ps_accurately() {
        let probe_output = "\
===STAT1===
cpu  1000 100 500 8000 200 0 100 100 0 0
===STAT2===
cpu  1050 100 520 8100 210 0 110 110 0 0
===MEMINFO===
MemTotal:        6144000 kB
MemFree:         1024000 kB
MemAvailable:    4096000 kB
Buffers:          256000 kB
Cached:          1024000 kB
===DISK===
Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/vda1         41943040  10485760  31457280      25% /
===UPTIME===
1053120.45 4123456.78
===LOADAVG===
0.42 0.35 0.28 2/312 19842
===DOCKER===
a1b2c3d4e5f6\tcaddy-edge\tcaddy:2-alpine\tUp 12 days\trunning\t0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp
f6e5d4c3b2a1\triffwave-api\triffwave/api:latest\tExited (1) 2 minutes ago\texited\t
";

        let metrics = parse_proc_metrics(probe_output).expect("parse metrics");

        // Delta: total = (1050+100+520+8100+210+0+110+110) - (1000+100+500+8000+200+0+100+100) = 10200 - 10000 = 200
        // Idle delta = (8100+210) - (8000+200) = 110 => busy = 90 => 45.0%
        assert!((metrics.cpu_percent - 45.0).abs() < 0.01);
        assert_eq!(metrics.mem_total_mb, 6000);
        assert_eq!(metrics.mem_used_mb, 2000);
        assert!((metrics.mem_used_percent - 33.3).abs() < 0.2);
        assert!((metrics.disk_total_gb - 40.0).abs() < 0.01);
        assert!((metrics.disk_used_gb - 10.0).abs() < 0.01);
        assert!((metrics.disk_used_percent - 25.0).abs() < 0.01);
        assert_eq!(metrics.uptime_seconds, 1_053_120);
        assert_eq!(metrics.uptime_human, "12d 4h 32m");
        assert!((metrics.load_avg_1m - 0.42).abs() < 0.001);
        assert!((metrics.load_avg_5m - 0.35).abs() < 0.001);
        assert!((metrics.load_avg_15m - 0.28).abs() < 0.001);

        assert_eq!(metrics.containers.len(), 2);
        assert_eq!(metrics.containers[0].name, "caddy-edge");
        assert_eq!(metrics.containers[0].state, "running");
        assert_eq!(metrics.containers[1].name, "riffwave-api");
        assert_eq!(metrics.containers[1].state, "exited");
    }

    #[test]
    fn parses_pipe_delimited_docker_ps_and_infers_state() {
        let raw = "\
CONTAINER ID|NAMES|IMAGE|STATUS
111222333|/postgres-main|postgres:16|Up 5 hours (healthy)
444555666|worker-1|node:24|Restarting (1) 3 seconds ago
";
        let list = parse_docker_ps(raw);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].name, "postgres-main");
        assert_eq!(list[0].state, "running");
        assert_eq!(list[1].name, "worker-1");
        assert_eq!(list[1].state, "restarting");
    }

    #[test]
    fn rejects_empty_metrics_probe() {
        assert!(parse_proc_metrics("===STAT1===\n===MEMINFO===\n").is_err());
    }

    #[test]
    fn builds_safe_log_tail_commands_and_detects_error_lines() {
        let docker_cmd = build_log_tail_command(&LogTailOptions {
            source: LogSource::DockerContainer {
                container: "my-api; rm -rf /".to_string(),
            },
            lines: 200,
            since: Some("15m".to_string()),
            filter: None,
        })
        .expect("docker log cmd");
        assert_eq!(
            docker_cmd,
            "docker logs --tail 200 --since '15m' -- 'my-api; rm -rf /' 2>&1"
        );
        assert!(build_log_tail_command(&LogTailOptions {
            source: LogSource::DockerContainer {
                container: "--privileged".to_string(),
            },
            lines: 50,
            since: None,
            filter: None,
        })
        .is_err());

        let journal_cmd = build_log_tail_command(&LogTailOptions {
            source: LogSource::SystemdUnit {
                unit: "caddy.service".to_string(),
            },
            lines: 50,
            since: Some("1 hour ago".to_string()),
            filter: None,
        })
        .expect("journalctl cmd");
        assert!(journal_cmd.contains("journalctl -u 'caddy.service' -n 50 --no-pager"));
        assert!(journal_cmd.contains("--since '1 hour ago'"));

        let file_cmd = build_log_tail_command(&LogTailOptions {
            source: LogSource::File {
                path: "/var/log/caddy/access's.log".to_string(),
            },
            lines: 120,
            since: None,
            filter: None,
        })
        .expect("file tail cmd");
        assert_eq!(file_cmd, "tail -n 120 -- '/var/log/caddy/access'\\''s.log' 2>&1");

        let lines = vec![
            "INFO server listening on :8080".to_string(),
            "ERR bind: address already in use".to_string(),
            "DEBUG request id=42 ok".to_string(),
            "FATAL panic: out of memory".to_string(),
        ];
        assert_eq!(detect_error_lines(&lines), vec![1, 3]);
    }

    #[test]
    fn host_and_recipe_json_and_toml_persistence_roundtrip() {
        let tmp = TempDir::new().expect("temp dir");
        let hosts = vec![sample_host()];
        let recipes = vec![sample_recipe()];

        let hosts_json = tmp.path().join("hosts.json");
        save_hosts_json(&hosts_json, &hosts).expect("save hosts json");
        assert_eq!(load_hosts_json(&hosts_json).expect("load hosts json"), hosts);

        let hosts_toml = tmp.path().join("hosts.toml");
        save_hosts_toml(&hosts_toml, &hosts).expect("save hosts toml");
        assert_eq!(load_hosts_toml(&hosts_toml).expect("load hosts toml"), hosts);

        let recipes_json = tmp.path().join("recipes.json");
        save_recipes_json(&recipes_json, &recipes).expect("save recipes json");
        assert_eq!(
            load_recipes_json(&recipes_json).expect("load recipes json"),
            recipes
        );

        let recipes_toml = tmp.path().join("recipes.toml");
        save_recipes_toml(&recipes_toml, &recipes).expect("save recipes toml");
        assert_eq!(
            load_recipes_toml(&recipes_toml).expect("load recipes toml"),
            recipes
        );

        let combined_toml = tmp.path().join("ops.toml");
        let store = OpsStoreData {
            hosts: hosts.clone(),
            recipes: recipes.clone(),
            quick_commands: Vec::new(),
            ..OpsStoreData::default()
        };
        save_ops_store_toml(&combined_toml, &store).expect("save ops toml");
        assert_eq!(
            load_ops_store_toml(&combined_toml).expect("load ops toml"),
            store
        );
    }

    #[test]
    fn deploy_plan_validation_and_step_ordering() {
        let host = sample_host();
        let recipe = sample_recipe();

        let plan = build_deploy_plan(&recipe, &host).expect("build plan");
        assert_eq!(plan.steps.len(), 6);
        assert_eq!(plan.steps[0].kind, DeployStepKind::LocalBuild);
        assert_eq!(plan.steps[1].kind, DeployStepKind::PreDeployHook);
        assert_eq!(plan.steps[2].kind, DeployStepKind::PrepareRemoteDir);
        assert_eq!(plan.steps[3].kind, DeployStepKind::SftpSync);
        assert_eq!(plan.steps[4].kind, DeployStepKind::RemoteReload);
        assert_eq!(plan.steps[5].kind, DeployStepKind::HealthCheck);

        // Reject root, root-equivalent, and traversal remote_target_dir values
        for bad_path in ["", "/", "///", ".", "..", "/.", "/./.", "/srv/..", "/srv/../etc"] {
            let mut bad_recipe = recipe.clone();
            bad_recipe.remote_target_dir = bad_path.to_string();
            assert!(
                build_deploy_plan(&bad_recipe, &host).is_err(),
                "expected '{bad_path}' to be rejected"
            );
        }

        // Reject mismatched host_id
        let mut wrong_host = recipe.clone();
        wrong_host.host_id = "other-host".to_string();
        assert!(build_deploy_plan(&wrong_host, &host).is_err());
    }

    #[tokio::test]
    async fn sftp_remove_rejects_root_equivalent_and_traversal_paths_before_connecting() {
        let host = sample_host();
        for bad_path in ["", "/", "///", ".", "..", "/.", "/srv/..", "/a/../b"] {
            let err = remove_remote_path(&host, bad_path, true)
                .await
                .expect_err("dangerous path must be rejected before SSH connect");
            assert!(
                matches!(err, OpsError::InvalidConfig(_)),
                "expected InvalidConfig for '{bad_path}', got {err:?}"
            );
        }
    }

    #[tokio::test]
    async fn deploy_recipe_stops_cleanly_when_local_build_fails_and_builds_diagnostic() {
        let host = sample_host();
        let mut recipe = sample_recipe();
        recipe.local_build_cmd = Some("exit 42".to_string());
        recipe.pre_deploy_cmd = None;
        recipe.remote_reload_cmd = Some("systemctl reload caddy".to_string());
        recipe.health_check_cmd = None;

        let report = execute_deploy_recipe(&recipe, &host)
            .await
            .expect("deploy report returned");
        assert!(!report.succeeded);
        assert_eq!(report.steps[0].kind, DeployStepKind::LocalBuild);
        assert_eq!(report.steps[0].status, StepStatus::Failed);
        assert!(report
            .steps
            .iter()
            .skip(1)
            .all(|s| s.status == StepStatus::Skipped));

        let diag =
            deploy_failure_to_diagnostic(&host, &report).expect("failed deploy yields diagnostic");
        match &diag {
            DiagnosticContext::OpsLogError(ctx) => {
                assert_eq!(ctx.host_label, "6c6g-prod");
                assert_eq!(ctx.service_name, "deploy:Deploy Blog");
                assert!(ctx.log_excerpt.contains("Run local build"));
            }
            other => panic!("unexpected diagnostic: {other:?}"),
        }
    }

    #[test]
    fn log_error_diagnostic_bridges_to_core_bridge_cleanly() {
        let host = sample_host();
        let diag = log_error_to_diagnostic(
            &host,
            "caddy",
            "ERR bind: address already in use\npanic: listener failed",
        );

        assert_eq!(diag.default_severity(), DiagnosticSeverity::Critical);
        let zh_prompt = diag.to_agent_prompt_localized(PromptLocale::ZhCn);
        assert!(zh_prompt.contains("服务器 `6c6g-prod`"));
        assert!(zh_prompt.contains("caddy"));
        assert!(zh_prompt.contains("address already in use"));
        assert!(!zh_prompt.contains("VPS"));
    }

    #[test]
    fn unix_permissions_and_posix_path_helpers() {
        assert_eq!(
            format_unix_permissions(RemoteEntryKind::Directory, Some(0o040755)),
            "drwxr-xr-x"
        );
        assert_eq!(
            format_unix_permissions(RemoteEntryKind::File, Some(0o100644)),
            "-rw-r--r--"
        );
        assert_eq!(
            join_remote_posix_path("/srv/app/", "/assets/app.js"),
            "/srv/app/assets/app.js"
        );
        assert_eq!(join_remote_posix_path("/", "etc"), "/etc");
    }

    #[test]
    fn parses_legacy_meminfo_wrapped_df_single_stat_and_uptime_loadavg() {
        let raw = "\
===STAT1===
cpu  200 0 100 700 0 0 0 0 0 0
===MEMINFO===
MemTotal:        4096000 kB
MemFree:         1024000 kB
Buffers:          512000 kB
Cached:           512000 kB
===DISK===
Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/mapper/ubuntu--vg-ubuntu--lv
                  20971520   5242880  15728640      25% /
===UPTIME===
3665.00 1000.00
===LOADAVG===
 12:34:56 up 1:01, 1 user, load average: 1.25, 0.90, 0.75
===DOCKER===
";
        let m = parse_proc_metrics(raw).expect("parse legacy probe");
        assert!((m.cpu_percent - 30.0).abs() < 0.1);
        assert_eq!(m.mem_total_mb, 4000);
        assert_eq!(m.mem_used_mb, 2000);
        assert!((m.disk_total_gb - 20.0).abs() < 0.01);
        assert!((m.disk_used_gb - 5.0).abs() < 0.01);
        assert_eq!(m.uptime_human, "1h 1m");
        assert!((m.load_avg_1m - 1.25).abs() < 0.001);
        assert!((m.load_avg_5m - 0.90).abs() < 0.001);
        assert!((m.load_avg_15m - 0.75).abs() < 0.001);
        assert!(m.containers.is_empty());
    }

    #[tokio::test]
    async fn loopback_russh_server_exec_auth_fingerprint_logs_and_metrics() {
        use std::sync::Arc;

        use async_trait::async_trait;
        use russh::keys::ssh_key::{self, HashAlg, LineEnding};
        use russh::server::{self, Msg, Server as _, Session};
        use russh::{Channel, ChannelId, CryptoVec};
        use tokio::net::TcpListener;

        #[derive(Clone)]
        struct MockSshServer {
            expected_user: String,
            expected_password: String,
            authorized_pub_key: ssh_key::PublicKey,
        }

        impl server::Server for MockSshServer {
            type Handler = Self;
            fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
                self.clone()
            }
        }

        #[async_trait]
        impl server::Handler for MockSshServer {
            type Error = russh::Error;

            async fn auth_password(
                &mut self,
                user: &str,
                password: &str,
            ) -> Result<server::Auth, Self::Error> {
                if user == self.expected_user && password == self.expected_password {
                    Ok(server::Auth::Accept)
                } else {
                    Ok(server::Auth::Reject {
                        proceed_with_methods: None,
                    })
                }
            }

            async fn auth_publickey(
                &mut self,
                user: &str,
                public_key: &ssh_key::PublicKey,
            ) -> Result<server::Auth, Self::Error> {
                if user == self.expected_user && public_key == &self.authorized_pub_key {
                    Ok(server::Auth::Accept)
                } else {
                    Ok(server::Auth::Reject {
                        proceed_with_methods: None,
                    })
                }
            }

            async fn channel_open_session(
                &mut self,
                _channel: Channel<Msg>,
                _session: &mut Session,
            ) -> Result<bool, Self::Error> {
                Ok(true)
            }

            async fn exec_request(
                &mut self,
                channel: ChannelId,
                data: &[u8],
                session: &mut Session,
            ) -> Result<(), Self::Error> {
                let cmd = String::from_utf8_lossy(data);
                session.channel_success(channel)?;
                if cmd.contains("===STAT1===") {
                    let probe = "\
===STAT1===
cpu  100 0 100 800 0 0 0 0 0 0
===STAT2===
cpu  120 0 130 850 0 0 0 0 0 0
===MEMINFO===
MemTotal:        2048000 kB
MemAvailable:    1024000 kB
===DISK===
Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/vda1         10485760   2097152   8388608      20% /
===UPTIME===
90000.0 1000.0
===LOADAVG===
0.15 0.10 0.05 1/100 999
===DOCKER===
abc123\tcaddy\tcaddy:2\tUp 1 day\trunning\t80/tcp
";
                    session.data(channel, CryptoVec::from(probe))?;
                    session.exit_status_request(channel, 0)?;
                } else if cmd.starts_with("docker logs") {
                    let logs = "INFO started\nERR bind: address already in use\nINFO retry\n";
                    session.data(channel, CryptoVec::from(logs))?;
                    session.exit_status_request(channel, 0)?;
                } else {
                    session.data(channel, CryptoVec::from("hello-stdout\n"))?;
                    session.extended_data(channel, 1, CryptoVec::from("warn-stderr\n"))?;
                    session.exit_status_request(channel, 7)?;
                }
                session.eof(channel)?;
                session.close(channel)?;
                Ok(())
            }
        }

        let host_key = ssh_key::PrivateKey::random(
            &mut ssh_key::rand_core::OsRng,
            ssh_key::Algorithm::Ed25519,
        )
        .expect("generate ephemeral host key");
        let host_fingerprint = host_key
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string();

        let client_key = ssh_key::PrivateKey::random(
            &mut ssh_key::rand_core::OsRng,
            ssh_key::Algorithm::Ed25519,
        )
        .expect("generate ephemeral client key");
        let client_key_pem = client_key
            .to_openssh(LineEnding::LF)
            .expect("serialize client key")
            .to_string();

        let server_cfg = Arc::new(russh::server::Config {
            auth_rejection_time: std::time::Duration::from_millis(10),
            auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
            keys: vec![host_key],
            ..Default::default()
        });

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback ssh server");
        let addr = listener.local_addr().expect("ssh local addr");

        let mut mock = MockSshServer {
            expected_user: "riff".to_string(),
            expected_password: "test-password".to_string(),
            authorized_pub_key: client_key.public_key().clone(),
        };

        let server_task = tokio::spawn(async move {
            let _ = mock.run_on_socket(server_cfg, &listener).await;
        });

        // 1. Password auth + exact host key fingerprint verification + stdout/stderr/exit_code
        let pwd_host = HostProfile {
            id: "mock-1".to_string(),
            label: "mock-loopback".to_string(),
            address: "127.0.0.1".to_string(),
            port: addr.port(),
            username: "riff".to_string(),
            auth: AuthConfig::Password {
                password: "test-password".to_string(),
            },
            known_host_fingerprint: Some(host_fingerprint.clone()),
            tags: Vec::new(),
            notes: None,
            connect_timeout_secs: 5,
            ..HostProfile::default()
        };

        let out = exec_command(&pwd_host, "echo test", Some(5))
            .await
            .expect("password ssh exec succeeds");
        assert_eq!(out.stdout, "hello-stdout\n");
        assert_eq!(out.stderr, "warn-stderr\n");
        assert_eq!(out.exit_code, 7);

        // 2. Host key mismatch rejected cleanly
        let mut bad_fp_host = pwd_host.clone();
        bad_fp_host.known_host_fingerprint = Some("SHA256:wrongfingerprint".to_string());
        let err = exec_command(&bad_fp_host, "whoami", Some(5))
            .await
            .expect_err("mismatched fingerprint rejected");
        assert!(matches!(err, OpsError::HostKeyMismatch { .. }));

        // 3. Inline Ed25519 key auth + tail_service_logs + fetch_host_metrics
        let key_host = HostProfile {
            auth: AuthConfig::InlineKey {
                private_key_pem: client_key_pem,
                passphrase: None,
            },
            ..pwd_host
        };

        let logs = tail_service_logs(
            &key_host,
            &LogTailOptions {
                source: LogSource::DockerContainer {
                    container: "caddy".to_string(),
                },
                lines: 20,
                since: None,
                filter: None,
            },
        )
        .await
        .expect("tail_service_logs succeeds");
        assert_eq!(logs.lines.len(), 3);
        assert_eq!(logs.error_line_indices, vec![1]);

        let metrics = fetch_host_metrics(&key_host)
            .await
            .expect("fetch_host_metrics succeeds");
        assert!((metrics.cpu_percent - 50.0).abs() < 0.1);
        assert_eq!(metrics.mem_total_mb, 2000);
        assert_eq!(metrics.mem_used_mb, 1000);
        assert_eq!(metrics.containers.len(), 1);
        assert_eq!(metrics.containers[0].name, "caddy");

        server_task.abort();
    }

    #[test]
    fn secret_vault_encrypts_decrypts_migrates_legacy_and_rejects_corrupt_key() {
        let tmp = TempDir::new().expect("temp dir");
        let key_path = tmp.path().join("ops-secret.key");
        let vault = SecretVault::load_or_create(&key_path).expect("create vault");

        let enc = vault.encrypt("my-super-secret").expect("encrypt");
        assert!(enc.starts_with(ENC_PREFIX));
        assert_ne!(enc, "my-super-secret");
        assert_eq!(vault.decrypt(&enc).expect("decrypt"), "my-super-secret");
        assert_eq!(vault.encrypt("").expect("empty"), "");
        assert_eq!(vault.decrypt("legacy-plain").expect("legacy"), "legacy-plain");

        // Debug redaction on SecretString
        let secret = SecretString::new("do-not-log-this");
        assert_eq!(format!("{secret:?}"), "[REDACTED]");

        // Full store encrypted roundtrip
        let store_path = tmp.path().join("ops-store.json");
        let mut h = sample_host();
        h.auth = AuthConfig::Password {
            password: "root-password-123".to_string(),
        };
        h.proxy_url = Some("socks5://u:p@127.0.0.1:1080".to_string());
        let original = OpsStoreData {
            hosts: vec![h],
            recipes: vec![sample_recipe()],
            quick_commands: vec![QuickCommandItem {
                id: "qc-1".to_string(),
                name: "Disk".to_string(),
                command: "df -h".to_string(),
                group: String::new(),
                send_enter: true,
            }],
            ..OpsStoreData::default()
        };
        save_ops_store_encrypted(&store_path, &vault, &original).expect("save encrypted");
        let raw_disk = std::fs::read_to_string(&store_path).expect("read raw");
        assert!(!raw_disk.contains("root-password-123"));
        assert!(!raw_disk.contains("socks5://u:p@"));
        assert!(raw_disk.contains(ENC_PREFIX));

        let loaded = load_ops_store_decrypted(&store_path, &vault).expect("load decrypted");
        assert_eq!(loaded, original);

        // Corrupted key file is never overwritten
        let bad_key = tmp.path().join("bad.key");
        std::fs::write(&bad_key, b"short").expect("write bad key");
        assert!(SecretVault::load_or_create(&bad_key).is_err());
        assert_eq!(std::fs::read(&bad_key).expect("still intact"), b"short");
    }

    #[test]
    fn known_hosts_tofu_lifecycle_unknown_match_changed_remove() {
        use russh::keys::ssh_key;
        let tmp = TempDir::new().expect("temp dir");
        let store = KnownHostsStore::new(tmp.path().join("ops-known-hosts"));

        let k1 = ssh_key::PrivateKey::random(
            &mut ssh_key::rand_core::OsRng,
            ssh_key::Algorithm::Ed25519,
        )
        .expect("k1");
        let k2 = ssh_key::PrivateKey::random(
            &mut ssh_key::rand_core::OsRng,
            ssh_key::Algorithm::Ed25519,
        )
        .expect("k2");

        assert!(matches!(
            store.verify("example.com", 22, k1.public_key()),
            HostKeyStatus::Unknown { .. }
        ));

        let line1 = KnownHostsStore::openssh_line(k1.public_key());
        store.remember("example.com", 22, &line1).expect("remember");
        assert_eq!(
            store.verify("example.com", 22, k1.public_key()),
            HostKeyStatus::Match
        );

        assert!(matches!(
            store.verify("example.com", 22, k2.public_key()),
            HostKeyStatus::Changed { .. }
        ));
        assert_eq!(store.list().len(), 1);
        assert!(store.remove("example.com", 22).expect("remove"));
        assert!(store.list().is_empty());
    }

    #[test]
    fn jump_chain_resolution_and_cycle_rejection() {
        let mut outer = sample_host();
        outer.id = "bastion-outer".to_string();
        let mut inner = sample_host();
        inner.id = "bastion-inner".to_string();
        let mut target = sample_host();
        target.id = "prod-target".to_string();
        target.jump_host_ids = vec!["bastion-outer".to_string(), "bastion-inner".to_string()];

        let all = vec![outer.clone(), inner.clone(), target.clone()];
        let chain = resolve_jump_chain(&all, &target).expect("resolve");
        assert_eq!(
            chain.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(),
            vec!["bastion-outer", "bastion-inner"]
        );

        // Self-cycle rejected
        let mut self_cyc = target.clone();
        self_cyc.jump_host_ids = vec!["prod-target".to_string()];
        assert!(resolve_jump_chain(&all, &self_cyc).is_err());

        // Missing hop rejected
        let mut missing = target.clone();
        missing.jump_host_ids = vec!["does-not-exist".to_string()];
        assert!(resolve_jump_chain(&all, &missing).is_err());

        // Over limit rejected
        let mut too_deep = target.clone();
        too_deep.jump_host_ids = (0..=MAX_JUMP_HOPS).map(|i| format!("h{i}")).collect();
        assert!(resolve_jump_chain(&all, &too_deep).is_err());
    }

    #[test]
    fn ssh_config_parser_supports_includes_cycles_and_rejects_bad_hosts() {
        let tmp = TempDir::new().expect("temp dir");
        let ssh_dir = tmp.path().join(".ssh");
        let conf_d = ssh_dir.join("conf.d");
        std::fs::create_dir_all(&conf_d).expect("mkdir");
        std::fs::write(
            ssh_dir.join("config"),
            "Include conf.d/*\nHost web-main\n  HostName 203.0.113.5\n  User deploy\n  Port 2222\n  IdentityFile ~/.ssh/id_ed25519\n  ProxyJump bastion\n\nHost *\n  User ignored\n\nHost evil\n  HostName a;rm -rf /\n",
        )
        .expect("write config");
        std::fs::write(
            conf_d.join("10-bastion"),
            "Include ~/.ssh/config\nHost bastion\n  HostName bastion.example.com\n  User ops\n",
        )
        .expect("write include");

        let parsed = parse_ssh_config_file(&ssh_dir.join("config"), tmp.path());
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].alias, "bastion");
        assert_eq!(parsed[1].alias, "web-main");
        assert_eq!(parsed[1].port, 2222);
        assert_eq!(parsed[1].proxy_jump.as_deref(), Some("bastion"));
        assert!(parsed[1]
            .identity_file
            .as_deref()
            .is_some_and(|p| p.ends_with("/.ssh/id_ed25519")));
    }

    #[test]
    fn proxy_url_parsing_handles_socks5_and_http() {
        let s = parse_proxy_url("socks5://alice:s3cret@127.0.0.1:1080").expect("socks5");
        assert_eq!(s.kind, ProxyKind::Socks5);
        assert_eq!(s.host, "127.0.0.1");
        assert_eq!(s.port, 1080);
        assert_eq!(s.auth.as_ref().map(|(u, _)| u.as_str()), Some("alice"));

        let h = parse_proxy_url("http://proxy.internal:8080/").expect("http");
        assert_eq!(h.kind, ProxyKind::Http);
        assert_eq!(h.port, 8080);
        assert!(h.auth.is_none());

        assert!(parse_proxy_url("ftp://example.com:21").is_none());
    }

    #[test]
    fn audit_log_redacts_secrets_verifies_chain_and_detects_tampering() {
        let tmp = TempDir::new().expect("temp dir");
        let path = tmp.path().join("ops-audit.jsonl");

        append_audit_record(
            &path,
            NewAuditRecord {
                action: "ssh_exec",
                host_id: Some("h1"),
                host_label: Some("prod"),
                host_addr: Some("10.0.0.1:22"),
                summary: "mysql -u root password=my-pass-99 Authorization: Bearer abc.def.ghi",
                ok: true,
                detail: None,
                duration_ms: 42,
                known_secrets: &["secret-xyz"],
            },
        )
        .expect("append 1");
        append_audit_record(
            &path,
            NewAuditRecord {
                action: "sftp_upload",
                host_id: Some("h1"),
                host_label: Some("prod"),
                host_addr: Some("10.0.0.1:22"),
                summary: "upload with secret-xyz token",
                ok: true,
                detail: Some("2048 bytes"),
                duration_ms: 120,
                known_secrets: &["secret-xyz"],
            },
        )
        .expect("append 2");

        let res = query_audit_log(&path, &AuditQueryFilter::default()).expect("query");
        assert!(res.chain_valid);
        assert_eq!(res.total_records, 2);
        assert_eq!(res.entries.len(), 2);
        // Newest first
        assert_eq!(res.entries[0].action, "sftp_upload");
        assert!(!res.entries[0].summary.contains("secret-xyz"));
        assert!(!res.entries[1].summary.contains("my-pass-99"));
        assert!(!res.entries[1].summary.contains("abc.def.ghi"));

        // Tamper with first record and confirm chain fails
        let content = std::fs::read_to_string(&path).expect("read");
        let tampered = content.replace("sftp_upload", "sftp_delete");
        std::fs::write(&path, tampered).expect("write tampered");
        let broken = query_audit_log(&path, &AuditQueryFilter::default()).expect("query broken");
        assert!(!broken.chain_valid);
        assert_eq!(broken.broken_at_seq, Some(2));
    }

    #[test]
    fn cwd_tracker_parses_osc7_splits_and_ignores_ctrl_c_redraw() {
        let mut tracker = CwdTracker::new(true);
        assert_eq!(tracker.feed("\x1b]7;file://web01/srv/my"), None);
        assert_eq!(
            tracker.feed("%20app\x07").as_deref(),
            Some("/srv/my app")
        );
        // Ctrl+C redrawing same path should NOT snap back
        tracker.on_input(&[0x03]);
        assert_eq!(
            tracker.feed("\x1b]7;file://web01/srv/my%20app\x1b\\"),
            None
        );
        // Root title fallback works after submitted command for same host
        tracker.on_input(b"\r");
        assert_eq!(
            tracker.feed("\x1b]0;root@web01: /etc/nginx\x07").as_deref(),
            Some("/etc/nginx")
        );
        // Different host title is ignored
        tracker.on_input(b"\r");
        assert_eq!(tracker.feed("\x1b]0;root@otherhost: /tmp\x07"), None);
    }

    #[test]
    fn extended_metrics_and_process_list_parsers_work_cleanly() {
        let raw = "\
===STAT1===
cpu  1000 0 500 8500 0 0 0 0 0 0
===STAT2===
cpu  1050 0 550 8600 0 0 0 0 0 0
===MEMINFO===
MemTotal:        8192000 kB
MemAvailable:    6144000 kB
SwapTotal:       2048000 kB
SwapFree:        1536000 kB
===NET===
Inter-|   Receive | Transmit
  lo: 999 0 0 0 0 0 0 0 999 0 0 0 0 0 0 0
  eth0: 10000 10 0 0 0 0 0 0 20000 20 0 0 0 0 0 0
===DISK===
Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/vda1         41943040  10485760  31457280      25% /
tmpfs              4096000    102400   3993600       3% /run
/dev/vdb1        104857600  52428800  52428800      50% /data
===SYSINFO===
OS=Ubuntu 24.04 LTS
KERNEL=Linux 6.8.0 x86_64
ARCH=x86_64
HOSTNAME=prod-sg-01
IPS=10.0.0.5
CPU_CORES=6
CPU_MODEL=AMD EPYC 7B13
===DOCKER===
abc123\tweb\tnginx:1.27\tUp 3 days\trunning\t80/tcp
===DOCKER_STATS===
abc123\tweb\t1.25%\t42MiB / 512MiB
";
        let m = parse_proc_metrics(raw).expect("parse extended");
        assert_eq!(m.swap_total_mb, 2000);
        assert_eq!(m.swap_used_mb, 500);
        assert_eq!(m.net_rx_bytes, 10000);
        assert_eq!(m.net_tx_bytes, 20000);
        assert_eq!(m.disks.len(), 2);
        assert_eq!(m.disks[1].mount_point, "/data");
        assert_eq!(
            m.system_info.as_ref().map(|s| s.cpu_cores),
            Some(6)
        );
        assert_eq!(m.containers[0].cpu_percent.as_deref(), Some("1.25%"));
        assert_eq!(m.containers[0].mem_usage.as_deref(), Some("42MiB / 512MiB"));

        let ps_raw = "\
===PS===
  PID USER                             %CPU %MEM   RSS COMMAND
 1234 root                             12.5  3.1 65536 nginx: master process
 5678 app                               0.4  1.2 12288 node server.js
===PORTS===
tcp LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:((\"nginx\",pid=1234,fd=6))
";
        let procs = parse_process_list(ps_raw);
        assert_eq!(procs.len(), 2);
        assert_eq!(procs[0].pid, 1234);
        assert_eq!(procs[0].ports, vec!["tcp:80"]);
    }

    #[tokio::test]
    async fn loopback_local_port_forward_and_interactive_pty_shell() {
        use std::sync::Arc;
        use async_trait::async_trait;
        use russh::keys::ssh_key;
        use russh::server::{self, Msg, Server as _, Session};
        use russh::{Channel, ChannelId, CryptoVec};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::{TcpListener, TcpStream};

        // Simple echo TCP server to test `-L` forwarding through SSH.
        let echo_listener = TcpListener::bind("127.0.0.1:0").await.expect("echo bind");
        let echo_port = echo_listener.local_addr().expect("echo addr").port();
        let echo_task = tokio::spawn(async move {
            if let Ok((mut s, _)) = echo_listener.accept().await {
                let mut buf = [0u8; 64];
                if let Ok(n) = s.read(&mut buf).await {
                    let _ = s.write_all(&buf[..n]).await;
                }
            }
        });

        #[derive(Clone)]
        struct FullMockServer;
        impl server::Server for FullMockServer {
            type Handler = Self;
            fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
                self.clone()
            }
        }
        #[async_trait]
        impl server::Handler for FullMockServer {
            type Error = russh::Error;
            async fn auth_password(&mut self, u: &str, p: &str) -> Result<server::Auth, Self::Error> {
                if u == "ops" && p == "pw" {
                    Ok(server::Auth::Accept)
                } else {
                    Ok(server::Auth::Reject { proceed_with_methods: None })
                }
            }
            async fn channel_open_session(&mut self, _: Channel<Msg>, _: &mut Session) -> Result<bool, Self::Error> {
                Ok(true)
            }
            async fn pty_request(&mut self, ch: ChannelId, _: &str, _: u32, _: u32, _: u32, _: u32, _: &[(russh::Pty, u32)], session: &mut Session) -> Result<(), Self::Error> {
                session.channel_success(ch)
            }
            async fn shell_request(&mut self, ch: ChannelId, session: &mut Session) -> Result<(), Self::Error> {
                session.channel_success(ch)?;
                session.data(ch, CryptoVec::from("\x1b]7;file://mock/srv/app\x07$ "))
            }
            async fn data(&mut self, ch: ChannelId, data: &[u8], session: &mut Session) -> Result<(), Self::Error> {
                session.data(ch, CryptoVec::from(data))
            }
            async fn channel_open_direct_tcpip(&mut self, channel: Channel<Msg>, host: &str, port: u32, _: &str, _: u32, _: &mut Session) -> Result<bool, Self::Error> {
                let target = format!("{host}:{port}");
                if let Ok(mut downstream) = TcpStream::connect(target).await {
                    tokio::spawn(async move {
                        let mut upstream = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut upstream, &mut downstream).await;
                    });
                    Ok(true)
                } else {
                    Ok(false)
                }
            }
        }

        let host_key = ssh_key::PrivateKey::random(&mut ssh_key::rand_core::OsRng, ssh_key::Algorithm::Ed25519).unwrap();
        let cfg = Arc::new(russh::server::Config {
            auth_rejection_time: std::time::Duration::from_millis(5),
            auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
            keys: vec![host_key],
            ..Default::default()
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ssh_port = listener.local_addr().unwrap().port();
        let mut srv = FullMockServer;
        let srv_task = tokio::spawn(async move {
            let _ = srv.run_on_socket(cfg, &listener).await;
        });

        let host = HostProfile {
            id: "mock-full".to_string(),
            label: "mock".to_string(),
            address: "127.0.0.1".to_string(),
            port: ssh_port,
            username: "ops".to_string(),
            auth: AuthConfig::Password { password: "pw".to_string() },
            connect_timeout_secs: 5,
            ..HostProfile::default()
        };

        let sess = SshSession::connect(&host).await.expect("connect");

        // Test interactive PTY shell + CWD tracking
        let mut shell = sess
            .open_interactive_shell("xterm-256color", 80, 24, true)
            .await
            .expect("open shell");
        let mut saw_cwd = None;
        for _ in 0..4 {
            if let Some(ev) = shell.events.recv().await {
                if let ShellStreamEvent::CwdChanged(p) = ev {
                    saw_cwd = Some(p);
                    break;
                }
            }
        }
        assert_eq!(saw_cwd.as_deref(), Some("/srv/app"));
        shell.writer.write(b"ping".to_vec()).expect("write");
        let mut saw_ping = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(std::time::Duration::from_secs(1), shell.events.recv()).await {
                Ok(Some(ShellStreamEvent::Output(s))) if s.contains("ping") => {
                    saw_ping = true;
                    break;
                }
                Ok(Some(_)) => continue,
                _ => break,
            }
        }
        assert!(saw_ping, "expected echoed 'ping' from interactive PTY shell");
        shell.writer.close();

        // Test local port forward `-L`
        let rule = TunnelRule {
            id: "t1".to_string(),
            name: "echo".to_string(),
            kind: TunnelKind::Local,
            bind_addr: "127.0.0.1".to_string(),
            bind_port: 0,
            target_host: "127.0.0.1".to_string(),
            target_port: echo_port,
            auto_start: false,
        };
        let counters = Arc::new(TunnelCounters::default());
        let (bound_addr, fwd_task) = spawn_local_forward(sess.raw_handle(), &rule, Arc::clone(&counters))
            .await
            .expect("spawn local forward");
        let mut client = TcpStream::connect(bound_addr).await.expect("connect tunnel");
        client.write_all(b"hello-tunnel").await.expect("send");
        let mut reply = [0u8; 12];
        client.read_exact(&mut reply).await.expect("recv");
        assert_eq!(&reply, b"hello-tunnel");

        fwd_task.abort();
        let _ = sess.close().await;
        srv_task.abort();
        echo_task.abort();
    }

    #[tokio::test]
    async fn multi_hop_jump_chain_connects_outermost_to_innermost_in_order() {
        use std::sync::{Arc, Mutex};
        use async_trait::async_trait;
        use russh::keys::ssh_key;
        use russh::server::{self, Msg, Server as _, Session};
        use russh::{Channel, ChannelId, CryptoVec};
        use tokio::net::{TcpListener, TcpStream};

        #[derive(Clone)]
        struct HopServer {
            name: &'static str,
            visits: Arc<Mutex<Vec<&'static str>>>,
            is_target: bool,
        }

        impl server::Server for HopServer {
            type Handler = Self;
            fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
                self.clone()
            }
        }

        #[async_trait]
        impl server::Handler for HopServer {
            type Error = russh::Error;

            async fn auth_password(&mut self, u: &str, p: &str) -> Result<server::Auth, Self::Error> {
                if u == "ops" && p == "pw" {
                    self.visits.lock().unwrap().push(self.name);
                    Ok(server::Auth::Accept)
                } else {
                    Ok(server::Auth::Reject { proceed_with_methods: None })
                }
            }

            async fn channel_open_session(&mut self, _: Channel<Msg>, _: &mut Session) -> Result<bool, Self::Error> {
                Ok(self.is_target)
            }

            async fn exec_request(&mut self, ch: ChannelId, _: &[u8], session: &mut Session) -> Result<(), Self::Error> {
                session.channel_success(ch)?;
                session.data(ch, CryptoVec::from("reached-target"))?;
                session.exit_status_request(ch, 0)?;
                session.eof(ch)?;
                session.close(ch)?;
                Ok(())
            }

            async fn channel_open_direct_tcpip(&mut self, channel: Channel<Msg>, host: &str, port: u32, _: &str, _: u32, _: &mut Session) -> Result<bool, Self::Error> {
                if self.is_target {
                    return Ok(false);
                }
                if let Ok(mut downstream) = TcpStream::connect(format!("{host}:{port}")).await {
                    tokio::spawn(async move {
                        let mut upstream = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut upstream, &mut downstream).await;
                    });
                    Ok(true)
                } else {
                    Ok(false)
                }
            }
        }

        async fn spawn_hop(name: &'static str, visits: Arc<Mutex<Vec<&'static str>>>, is_target: bool) -> (u16, tokio::task::JoinHandle<()>) {
            let key = ssh_key::PrivateKey::random(&mut ssh_key::rand_core::OsRng, ssh_key::Algorithm::Ed25519).unwrap();
            let cfg = Arc::new(russh::server::Config {
                auth_rejection_time: std::time::Duration::from_millis(5),
                auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
                keys: vec![key],
                ..Default::default()
            });
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let mut srv = HopServer { name, visits, is_target };
            let task = tokio::spawn(async move {
                let _ = srv.run_on_socket(cfg, &listener).await;
            });
            (port, task)
        }

        let visits = Arc::new(Mutex::new(Vec::new()));
        let (port_a, task_a) = spawn_hop("jump-a", Arc::clone(&visits), false).await;
        let (port_b, task_b) = spawn_hop("jump-b", Arc::clone(&visits), false).await;
        let (port_t, task_t) = spawn_hop("target", Arc::clone(&visits), true).await;

        let make_host = |id: &str, port: u16, jumps: Vec<&str>| HostProfile {
            id: id.to_string(),
            label: id.to_string(),
            address: "127.0.0.1".to_string(),
            port,
            username: "ops".to_string(),
            auth: AuthConfig::Password { password: "pw".to_string() },
            jump_host_ids: jumps.into_iter().map(String::from).collect(),
            connect_timeout_secs: 5,
            ..HostProfile::default()
        };

        let host_a = make_host("jump-a", port_a, vec![]);
        let host_b = make_host("jump-b", port_b, vec![]);
        let target = make_host("target", port_t, vec!["jump-a", "jump-b"]);

        let chain = resolve_jump_chain(&[host_a, host_b, target.clone()], &target).expect("resolve 2-hop chain");
        let sess = SshSession::connect_with_options(
            &target,
            &SshConnectOptions {
                jump_chain: chain,
                host_key_policy: HostKeyPolicy::AcceptAny,
            },
        )
        .await
        .expect("connect via 2-hop jump chain");

        let out = sess.exec("hostname", Some(5)).await.expect("exec on target");
        assert_eq!(out.stdout, "reached-target");
        assert_eq!(
            *visits.lock().unwrap(),
            vec!["jump-a", "jump-b", "target"]
        );

        let _ = sess.close().await;
        task_t.abort();
        task_b.abort();
        task_a.abort();
    }

    #[tokio::test]
    async fn loopback_ppk_v3_ed25519_authenticates_inline() {
        use std::sync::Arc;
        use async_trait::async_trait;
        use russh::keys::ssh_key;
        use russh::server::{self, Msg, Server as _, Session};
        use russh::Channel;
        use tokio::net::TcpListener;

        let ppk_str = crate::ppk::test_vectors::PPK_V3_ED25519;
        let expected_pub = decode_ppk(ppk_str.as_bytes(), "")
            .expect("decode ppk")
            .public_key()
            .clone();

        #[derive(Clone)]
        struct PpkServer {
            expected_pub: ssh_key::PublicKey,
        }

        impl server::Server for PpkServer {
            type Handler = Self;
            fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
                self.clone()
            }
        }

        #[async_trait]
        impl server::Handler for PpkServer {
            type Error = russh::Error;

            async fn auth_publickey(
                &mut self,
                user: &str,
                public_key: &ssh_key::PublicKey,
            ) -> Result<server::Auth, Self::Error> {
                if user == "ops" && public_key.key_data() == self.expected_pub.key_data() {
                    Ok(server::Auth::Accept)
                } else {
                    Ok(server::Auth::Reject { proceed_with_methods: None })
                }
            }

            async fn channel_open_session(&mut self, _: Channel<Msg>, _: &mut Session) -> Result<bool, Self::Error> {
                Ok(true)
            }
        }

        let host_key = ssh_key::PrivateKey::random(&mut ssh_key::rand_core::OsRng, ssh_key::Algorithm::Ed25519).unwrap();
        let cfg = Arc::new(russh::server::Config {
            auth_rejection_time: std::time::Duration::from_millis(5),
            auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
            keys: vec![host_key],
            ..Default::default()
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut srv = PpkServer { expected_pub };
        let srv_task = tokio::spawn(async move {
            let _ = srv.run_on_socket(cfg, &listener).await;
        });

        let host = HostProfile {
            id: "ppk-host".to_string(),
            label: "ppk-test".to_string(),
            address: "127.0.0.1".to_string(),
            port,
            username: "ops".to_string(),
            auth: AuthConfig::InlineKey {
                private_key_pem: ppk_str.to_string(),
                passphrase: None,
            },
            connect_timeout_secs: 5,
            ..HostProfile::default()
        };

        let sess = SshSession::connect(&host).await.expect("ppk v3 ssh login");
        let _ = sess.close().await;
        srv_task.abort();
    }
}
