//! Standalone headless RiffWave DB MCP server CLI (`stdio`, local `--http`, or `--http-config`).

use std::net::SocketAddr;
use std::path::PathBuf;

use core_db::mcp::{
    run_standalone_http_config, run_stdio, start_mcp_http_server, DbMcpEngine,
    DbMcpHttpStartOptions, DbMcpStoreSource,
};
use core_db::{
    generate_mcp_bearer_token, load_db_store_decrypted, save_db_store_encrypted, SecretVault,
    DEFAULT_DB_MCP_BIND,
};

fn default_data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("RIFFWAVE_DATA_DIR").filter(|s| !s.is_empty()) {
        return PathBuf::from(dir);
    }
    let base = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("RiffWave")
}

fn print_help() {
    eprintln!(
        "\
RiffWave DB MCP Server ({})

USAGE:
  riffwave-db-mcp --stdio [--data-dir <DIR>]
  riffwave-db-mcp --http [--bind <ADDR>] [--data-dir <DIR>]
  riffwave-db-mcp --http-config <FILE> --data-dir <DIR>

OPTIONS:
  --stdio                 Run line-delimited JSON-RPC 2.0 MCP over stdin/stdout (default)
  --http                  Run local Streamable HTTP MCP using saved bearer token
  --http-config <FILE>    Run authenticated OAuth 2.1 RS256 HTTP MCP behind HTTPS proxy
  --bind <ADDR>           Override bind address for --http (default: {DEFAULT_DB_MCP_BIND})
  --data-dir <DIR>        Explicit RiffWave data directory (mandatory for --http-config)
  -h, --help              Show this help message
",
        env!("CARGO_PKG_VERSION")
    );
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut mode = "stdio";
    let mut data_dir: Option<PathBuf> = None;
    let mut bind_override: Option<SocketAddr> = None;
    let mut http_config: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                print_help();
                return;
            }
            "--stdio" => mode = "stdio",
            "--http" => mode = "http",
            "--data-dir" => {
                i += 1;
                let Some(val) = args.get(i) else {
                    eprintln!("error: --data-dir requires a path");
                    std::process::exit(2);
                };
                data_dir = Some(PathBuf::from(val));
            }
            "--bind" => {
                i += 1;
                let Some(val) = args.get(i) else {
                    eprintln!("error: --bind requires a socket address");
                    std::process::exit(2);
                };
                match val.parse::<SocketAddr>() {
                    Ok(addr) => bind_override = Some(addr),
                    Err(e) => {
                        eprintln!("error: invalid --bind address '{val}': {e}");
                        std::process::exit(2);
                    }
                }
            }
            "--http-config" => {
                i += 1;
                let Some(val) = args.get(i) else {
                    eprintln!("error: --http-config requires a file path");
                    std::process::exit(2);
                };
                mode = "http-config";
                http_config = Some(PathBuf::from(val));
            }
            other => {
                eprintln!("error: unknown argument '{other}' (run with --help)");
                std::process::exit(2);
            }
        }
        i += 1;
    }

    if mode == "http-config" && data_dir.is_none() {
        eprintln!("error: --http-config requires an explicit --data-dir <DIR>");
        std::process::exit(2);
    }

    let resolved_dir = data_dir.unwrap_or_else(default_data_dir);
    let _ = std::fs::create_dir_all(&resolved_dir);
    let engine = DbMcpEngine::new(
        DbMcpStoreSource::DiskPaths {
            data_dir: resolved_dir.clone(),
        },
        None,
    );

    let res = match mode {
        "stdio" => run_stdio(engine).await,
        "http" => {
            let key_path = resolved_dir.join("db-secret.key");
            let store_path = resolved_dir.join("db-store.json");
            let vault = match SecretVault::load_or_create(&key_path) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("error: {e}");
                    std::process::exit(1);
                }
            };
            let mut store = load_db_store_decrypted(&store_path, &vault).unwrap_or_default();
            if store.mcp_settings.bearer_token.trim().is_empty() {
                store.mcp_settings.bearer_token = generate_mcp_bearer_token();
                let _ = save_db_store_encrypted(&store_path, &vault, &store);
                eprintln!(
                    "Generated new DB MCP bearer token in {} (never printed to stdout).",
                    store_path.display()
                );
            }
            let bind = bind_override.unwrap_or_else(|| {
                store
                    .mcp_settings
                    .http_bind
                    .parse()
                    .unwrap_or_else(|_| DEFAULT_DB_MCP_BIND.parse().expect("valid bind"))
            });
            match start_mcp_http_server(
                engine,
                DbMcpHttpStartOptions {
                    bind,
                    oauth_base_dir: &resolved_dir,
                    oauth_override: None,
                    allowed_origins_override: None,
                },
            )
            .await
            {
                Ok(mut handle) => {
                    eprintln!("RiffWave DB MCP HTTP listening on {}", handle.endpoint_url);
                    let _ = tokio::signal::ctrl_c().await;
                    handle.stop().await;
                    Ok(())
                }
                Err(e) => Err(e),
            }
        }
        "http-config" => {
            let cfg_path = http_config.expect("checked above");
            run_standalone_http_config(engine, &cfg_path).await
        }
        _ => unreachable!(),
    };

    if let Err(err) = res {
        eprintln!("riffwave-db-mcp error: {err}");
        std::process::exit(1);
    }
}
