//! Pure-Rust SSH/SFTP engine, one-click deploy recipes, and agentless server monitoring.
//!
//! Built on `russh` + `russh-sftp` with zero C/OpenSSL dependencies so Windows MSVC,
//! macOS, and Linux builds stay clean and portable.

pub mod deploy;
pub mod diagnostic;
pub mod error;
pub mod metrics;
pub mod models;
pub mod sftp;
pub mod ssh;
pub mod store;

pub use deploy::{build_deploy_plan, execute_deploy_recipe, run_local_command, validate_recipe};
pub use diagnostic::{
    deploy_failure_to_diagnostic, log_error_to_diagnostic, log_error_to_diagnostic_by_label,
};
pub use error::OpsError;
pub use metrics::{
    fetch_host_metrics, format_uptime_human, parse_docker_ps, parse_proc_metrics,
    METRICS_PROBE_COMMAND,
};
pub use models::{
    AuthConfig, CommandOutput, ContainerSummary, DeployPlan, DeployRecipe, DeployRunReport,
    DeployStepKind, DeployStepPlan, DeployStepResult, HostMetrics, HostProfile, HostProfileSummary,
    LogSource, LogTailOptions, LogTailResult, OpsStoreData, RemoteDirEntry, RemoteEntryKind,
    StepStatus, TransferSummary, DEFAULT_CONNECT_TIMEOUT_SECS, DEFAULT_SSH_PORT,
    DEFAULT_TAIL_LINES,
};
pub use sftp::{
    download_file, format_unix_permissions, join_remote_posix_path, list_remote_dir, mkdir_remote,
    open_sftp_session, remove_remote_path, upload_directory_via_session, upload_file,
};
pub use ssh::{
    build_log_tail_command, detect_error_lines, exec_command, shell_escape_single_quoted,
    tail_service_logs, SshSession,
};
pub use store::{
    load_hosts_json, load_hosts_toml, load_ops_store_json, load_ops_store_toml, load_recipes_json,
    load_recipes_toml, save_hosts_json, save_hosts_toml, save_ops_store_json, save_ops_store_toml,
    save_recipes_json, save_recipes_toml,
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
            "docker logs --tail 200 --since '15m' 'my-api; rm -rf /' 2>&1"
        );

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
        assert_eq!(file_cmd, "tail -n 120 '/var/log/caddy/access'\\''s.log' 2>&1");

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
}
