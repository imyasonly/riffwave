//! Pro-grade, Git-friendly API debugging engine for RiffWave API Lab.
//!
//! Provides:
//! - Pure-Rustls HTTP execution (`reqwest`) supporting all standard HTTP verbs,
//!   query params, headers, JSON/raw/form bodies, timeouts, and redirect toggles.
//! - `{{VAR}}` template interpolation against named [`EnvironmentProfile`]s.
//! - Git-friendly `.riffwave/api/*.toml` collection & environment persistence.
//! - Workspace API route auto-discovery (Rust Axum/Actix, JS/TS Express/Fastify/Next/Astro,
//!   Python FastAPI/Flask).
//! - Bounded request history ring buffer with optional JSON persistence.
//! - Seamless `core_bridge::DiagnosticContext` handoff on 4xx/5xx or transport failures.

pub mod collections;
pub mod discovery;
pub mod error;
pub mod executor;
pub mod history;
pub mod interpolate;
pub mod models;

pub use collections::{
    api_dir, delete_request_spec, load_collections, load_environments, sanitize_collection_slug,
    save_environments, save_request_spec,
};
pub use discovery::discover_workspace_routes;
pub use error::HttpError;
pub use executor::{
    execute_request, execute_request_capturing_errors, format_response_body, into_diagnostic,
    transport_error_to_diagnostic, HttpExecutor, MAX_RESPONSE_BODY_BYTES,
};
pub use history::{RequestHistory, DEFAULT_HISTORY_CAPACITY};
pub use interpolate::{interpolate_str, resolve_request};
pub use models::{
    ApiCollection, DiscoveredRoute, EnvironmentProfile, HistoryEntry, HttpMethod, KeyValue,
    RequestBody, RequestSpec, ResolvedRequest, ResponseHeader, ResponseSnapshot, RouteFramework,
    DEFAULT_TIMEOUT_MS,
};

#[cfg(test)]
mod tests {
    use std::fs;
    use std::net::SocketAddr;

    use chrono::Utc;
    use core_bridge::{DiagnosticContext, PromptLocale};
    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    /// Lightweight local HTTP/1.1 test server built on `tokio::net::TcpListener`.
    async fn spawn_mock_http_server() -> (SocketAddr, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback test server");
        let addr = listener.local_addr().expect("local addr");

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 16 * 1024];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req_text = String::from_utf8_lossy(&buf[..n]);
                    let mut parts = req_text.splitn(2, "\r\n\r\n");
                    let head = parts.next().unwrap_or("");
                    let body = parts.next().unwrap_or("");
                    let first_line = head.lines().next().unwrap_or("GET / HTTP/1.1");
                    let mut fl_parts = first_line.split_whitespace();
                    let method = fl_parts.next().unwrap_or("GET");
                    let target = fl_parts.next().unwrap_or("/");

                    let mut header_map = serde_json::Map::new();
                    for line in head.lines().skip(1) {
                        if let Some((k, v)) = line.split_once(':') {
                            header_map.insert(
                                k.trim().to_ascii_lowercase(),
                                serde_json::Value::String(v.trim().to_string()),
                            );
                        }
                    }

                    let (status_line, extra_headers, resp_body, content_type) =
                        if target.starts_with("/redirect") {
                            (
                                "HTTP/1.1 302 Found",
                                "Location: /echo\r\n".to_string(),
                                String::new(),
                                "text/plain",
                            )
                        } else if target.starts_with("/error500") {
                            (
                                "HTTP/1.1 500 Internal Server Error",
                                String::new(),
                                r#"{"error":"database connection refused","code":"DB_DOWN"}"#
                                    .to_string(),
                                "application/json",
                            )
                        } else if target.starts_with("/slow") {
                            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                            (
                                "HTTP/1.1 200 OK",
                                String::new(),
                                r#"{"ok":true}"#.to_string(),
                                "application/json",
                            )
                        } else if target.starts_with("/oversized") {
                            let body = "A".repeat(MAX_RESPONSE_BODY_BYTES + 128 * 1024);
                            (
                                "HTTP/1.1 200 OK",
                                String::new(),
                                body,
                                "text/plain",
                            )
                        } else if method == "HEAD" {
                            (
                                "HTTP/1.1 200 OK",
                                "X-Head-Check: ok\r\n".to_string(),
                                String::new(),
                                "application/json",
                            )
                        } else {
                            let payload = serde_json::json!({
                                "method": method,
                                "target": target,
                                "headers": header_map,
                                "body": body,
                            });
                            (
                                "HTTP/1.1 200 OK",
                                "X-Mock-Server: riffwave\r\n".to_string(),
                                payload.to_string(),
                                "application/json",
                            )
                        };

                    let response = format!(
                        "{status_line}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n{extra_headers}Connection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        (addr, handle)
    }

    #[test]
    fn variable_interpolation_resolves_and_reports_missing() {
        let env = EnvironmentProfile::new("dev", Some("http://127.0.0.1:8080".to_string()))
            .with_var("API_TOKEN", "secret-token")
            .with_var("USER_ID", "42");

        let mut req = RequestSpec::new(
            "Get User",
            HttpMethod::Post,
            "{{BASE_URL}}/api/users/{{ USER_ID }}/{{MISSING_SEG}}",
        );
        req.query_params.push(KeyValue::new("expand", "{{MISSING_Q}}"));
        req.query_params.push(KeyValue::disabled("ignored", "{{IGNORED_VAR}}"));
        req.headers
            .push(KeyValue::new("Authorization", "Bearer {{API_TOKEN}}"));
        req.body = RequestBody::Json {
            content: r#"{"id":"{{USER_ID}}","env":"{{ENV_NAME}}"}"#.to_string(),
        };

        let resolved = resolve_request(&req, Some(&env));
        assert_eq!(
            resolved.spec.url,
            "http://127.0.0.1:8080/api/users/42/{{MISSING_SEG}}"
        );
        assert_eq!(resolved.spec.headers[0].value, "Bearer secret-token");
        match &resolved.spec.body {
            RequestBody::Json { content } => {
                assert_eq!(content, r#"{"id":"42","env":"{{ENV_NAME}}"}"#);
            }
            other => panic!("expected json body, got {other:?}"),
        }
        assert_eq!(
            resolved.unresolved_variables,
            vec!["ENV_NAME", "MISSING_Q", "MISSING_SEG"]
        );
    }

    #[tokio::test]
    async fn executes_http_methods_json_form_redirects_timeout_and_diagnostics() {
        let (addr, server_handle) = spawn_mock_http_server().await;
        let env = EnvironmentProfile::new("dev", Some(format!("http://{addr}")))
            .with_var("TOKEN", "abc123");

        // 1. POST JSON with query params, headers, interpolation, and pretty JSON response
        let mut post_req = RequestSpec::new("Create Item", HttpMethod::Post, "{{BASE_URL}}/items");
        post_req.query_params.push(KeyValue::new("dry_run", "true"));
        post_req.query_params.push(KeyValue::disabled("skip", "1"));
        post_req
            .headers
            .push(KeyValue::new("Authorization", "Bearer {{TOKEN}}"));
        post_req.body = RequestBody::Json {
            content: r#"{"name":"riffwave"}"#.to_string(),
        };

        let res = execute_request(&post_req, Some(&env))
            .await
            .expect("POST request succeeds");
        assert_eq!(res.status_code, 200);
        assert_eq!(res.status_text, "OK");
        assert!(res.is_json);
        assert!(res.size_bytes > 0);
        assert!(res.pretty_body.contains('\n'));
        assert!(into_diagnostic(&post_req, &res).is_none());

        let parsed: serde_json::Value =
            serde_json::from_str(&res.raw_body).expect("valid echo JSON");
        assert_eq!(parsed["method"], "POST");
        assert_eq!(parsed["target"], "/items?dry_run=true");
        assert_eq!(parsed["headers"]["authorization"], "Bearer abc123");
        assert_eq!(parsed["headers"]["content-type"], "application/json");
        assert_eq!(parsed["body"], r#"{"name":"riffwave"}"#);

        // 2. PATCH FormUrlEncoded
        let mut form_req = RequestSpec::new("Patch Form", HttpMethod::Patch, "{{BASE_URL}}/form");
        form_req.body = RequestBody::FormUrlEncoded {
            fields: vec![
                KeyValue::new("role", "admin"),
                KeyValue::disabled("unused", "nope"),
            ],
        };
        let form_res = execute_request(&form_req, Some(&env))
            .await
            .expect("PATCH form succeeds");
        let form_json: serde_json::Value =
            serde_json::from_str(&form_res.raw_body).expect("valid form echo");
        assert_eq!(form_json["method"], "PATCH");
        assert_eq!(form_json["body"], "role=admin");

        // 3. Follow redirects toggle (false -> 302, true -> 200 /echo)
        let mut no_redir = RequestSpec::new("No Redir", HttpMethod::Get, "{{BASE_URL}}/redirect");
        no_redir.follow_redirects = false;
        let no_redir_res = execute_request(&no_redir, Some(&env))
            .await
            .expect("302 response");
        assert_eq!(no_redir_res.status_code, 302);

        let mut with_redir = no_redir.clone();
        with_redir.follow_redirects = true;
        let with_redir_res = execute_request(&with_redir, Some(&env))
            .await
            .expect("followed redirect");
        assert_eq!(with_redir_res.status_code, 200);
        assert!(with_redir_res.final_url.ends_with("/echo"));

        // 4. HEAD & OPTIONS support
        let head_req = RequestSpec::new("Head", HttpMethod::Head, "{{BASE_URL}}/ping");
        let head_res = execute_request(&head_req, Some(&env))
            .await
            .expect("HEAD succeeds");
        assert_eq!(head_res.status_code, 200);
        assert!(head_res
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("x-head-check")));

        let opt_req = RequestSpec::new("Options", HttpMethod::Options, "{{BASE_URL}}/ping");
        let opt_res = execute_request(&opt_req, Some(&env))
            .await
            .expect("OPTIONS succeeds");
        assert_eq!(opt_res.status_code, 200);

        // 5. 500 error produces DiagnosticContext::HttpFailure
        let err_req = RequestSpec::new("Broken Endpoint", HttpMethod::Get, "{{BASE_URL}}/error500");
        let err_res = execute_request(&err_req, Some(&env))
            .await
            .expect("500 response returned as snapshot");
        assert_eq!(err_res.status_code, 500);
        let diag = into_diagnostic(&err_req, &err_res).expect("500 yields diagnostic");
        match &diag {
            DiagnosticContext::HttpFailure(ctx) => {
                assert_eq!(ctx.method, "GET");
                assert_eq!(ctx.status_code, 500);
                assert!(ctx.response_excerpt.contains("DB_DOWN"));
            }
            other => panic!("unexpected diagnostic: {other:?}"),
        }
        assert!(diag
            .to_agent_prompt_localized(PromptLocale::ZhCn)
            .contains("状态码 500"));

        // 6. Timeout captured into ResponseSnapshot -> DiagnosticContext (status_code == 0)
        let mut slow_req = RequestSpec::new("Slow", HttpMethod::Get, "{{BASE_URL}}/slow");
        slow_req.timeout_ms = 60;
        let timeout_snap = execute_request_capturing_errors(&slow_req, Some(&env))
            .await
            .expect("timeout captured into snapshot");
        assert_eq!(timeout_snap.status_code, 0);
        assert!(timeout_snap.transport_error.is_some());
        let timeout_diag =
            into_diagnostic(&slow_req, &timeout_snap).expect("transport error yields diagnostic");
        match timeout_diag {
            DiagnosticContext::HttpFailure(ctx) => {
                assert_eq!(ctx.status_code, 0);
                assert!(ctx.response_excerpt.contains("timed out"));
            }
            other => panic!("unexpected diagnostic: {other:?}"),
        }

        server_handle.abort();
    }

    #[test]
    fn toml_collections_and_environments_roundtrip_and_path_guard() {
        let tmp = TempDir::new().expect("temp dir");

        let mut req1 = RequestSpec::new("List Users", HttpMethod::Get, "{{BASE_URL}}/api/users");
        req1.id = "list-users".to_string();
        req1.collection = "Users API".to_string();
        req1.headers.push(KeyValue::new("Accept", "application/json"));

        let mut req2 = RequestSpec::new("Create User", HttpMethod::Post, "{{BASE_URL}}/api/users");
        req2.id = "create-user".to_string();
        req2.collection = "Users API".to_string();
        req2.body = RequestBody::Json {
            content: r#"{"name":"Alice"}"#.to_string(),
        };

        let saved_path = save_request_spec(tmp.path(), &req1).expect("save req1");
        assert!(saved_path.exists());
        assert_eq!(
            saved_path.file_name().and_then(|s| s.to_str()),
            Some("users-api.toml")
        );
        save_request_spec(tmp.path(), &req2).expect("save req2");

        // Update existing request in place
        let mut req1_updated = req1.clone();
        req1_updated.url = "{{BASE_URL}}/api/v2/users".to_string();
        save_request_spec(tmp.path(), &req1_updated).expect("update req1");

        // Save environments (must not show up as a collection)
        let envs = vec![
            EnvironmentProfile::new("dev", Some("http://localhost:8080".to_string()))
                .with_var("API_KEY", "dev-key"),
            EnvironmentProfile::new("prod", Some("https://api.riffwave.top".to_string())),
        ];
        save_environments(tmp.path(), &envs).expect("save envs");
        let loaded_envs = load_environments(tmp.path()).expect("load envs");
        assert_eq!(loaded_envs, envs);

        let collections = load_collections(tmp.path()).expect("load collections");
        assert_eq!(collections.len(), 1);
        assert_eq!(collections[0].requests.len(), 2);
        assert_eq!(collections[0].requests[0].url, "{{BASE_URL}}/api/v2/users");

        // Delete one request
        assert!(delete_request_spec(tmp.path(), "Users API", "create-user").expect("delete"));
        assert!(!delete_request_spec(tmp.path(), "Users API", "nonexistent").expect("delete missing"));
        let collections_after = load_collections(tmp.path()).expect("reload collections");
        assert_eq!(collections_after[0].requests.len(), 1);

        // Path traversal rejected
        let mut bad = RequestSpec::new("Evil", HttpMethod::Get, "http://localhost");
        bad.collection = "../../outside".to_string();
        assert!(save_request_spec(tmp.path(), &bad).is_err());
    }

    #[test]
    fn discovers_routes_across_rust_ts_nextjs_astro_and_python() {
        let tmp = TempDir::new().expect("temp dir");
        let root = tmp.path();

        // Axum
        fs::create_dir_all(root.join("backend/src")).unwrap();
        fs::write(
            root.join("backend/src/axum_routes.rs"),
            r#"
            use axum::{Router, routing::get};
            pub fn router() -> Router {
                Router::new()
                    .route("/api/health", get(health_check))
                    .route(
                        "/api/projects/:id",
                        get(get_project).patch(update_project).delete(delete_project),
                    )
            }
            "#,
        )
        .unwrap();

        // Actix-web
        fs::write(
            root.join("backend/src/actix_routes.rs"),
            r#"
            #[get("/api/actix/ping")]
            async fn ping() -> &'static str { "pong" }

            #[route("/api/actix/orders", method = "POST")]
            pub async fn create_order() {}
            "#,
        )
        .unwrap();

        // Express & Fastify
        fs::create_dir_all(root.join("node-api/src")).unwrap();
        fs::write(
            root.join("node-api/src/express.ts"),
            r#"
            import express from 'express';
            const router = express.Router();
            router.get('/api/v1/todos', listTodos);
            router.post('/api/v1/todos', createTodo);
            "#,
        )
        .unwrap();
        fs::write(
            root.join("node-api/src/fastify.ts"),
            r#"
            import Fastify from 'fastify';
            const fastify = Fastify();
            fastify.put('/api/v1/settings', updateSettings);
            fastify.route({ method: 'DELETE', url: '/api/v1/cache', handler: clearCache });
            "#,
        )
        .unwrap();

        // Next.js App Router
        fs::create_dir_all(root.join("web/src/app/api/users/[id]")).unwrap();
        fs::write(
            root.join("web/src/app/api/users/[id]/route.ts"),
            r#"
            export async function GET() { return Response.json({}); }
            export const DELETE = async () => Response.json({});
            "#,
        )
        .unwrap();

        // Astro API route
        fs::create_dir_all(root.join("site/src/pages/api")).unwrap();
        fs::write(
            root.join("site/src/pages/api/subscribe.ts"),
            r#"
            import type { APIRoute } from 'astro';
            export const POST: APIRoute = async () => new Response('ok');
            "#,
        )
        .unwrap();

        // Python FastAPI & Flask
        fs::create_dir_all(root.join("py-api")).unwrap();
        fs::write(
            root.join("py-api/fastapi_app.py"),
            r#"
            from fastapi import FastAPI
            app = FastAPI()

            @app.get("/api/py/status")
            async def get_status():
                return {"ok": True}

            @app.post("/api/py/predict")
            def run_predict():
                return {}
            "#,
        )
        .unwrap();
        fs::write(
            root.join("py-api/flask_app.py"),
            r#"
            from flask import Flask
            app = Flask(__name__)

            @app.route("/api/flask/reports", methods=["GET", "POST"])
            def reports():
                return "ok"
            "#,
        )
        .unwrap();

        // Ignored node_modules file should NOT be discovered
        fs::create_dir_all(root.join("node_modules/fake-lib")).unwrap();
        fs::write(
            root.join("node_modules/fake-lib/index.js"),
            "app.get('/should-be-ignored', () => {});",
        )
        .unwrap();

        let routes = discover_workspace_routes(root).expect("discover routes");

        let has = |fw: RouteFramework, method: HttpMethod, path: &str| {
            routes
                .iter()
                .any(|r| r.framework == fw && r.method == method && r.path == path)
        };

        assert!(has(RouteFramework::Axum, HttpMethod::Get, "/api/health"));
        assert!(has(RouteFramework::Axum, HttpMethod::Get, "/api/projects/:id"));
        assert!(has(RouteFramework::Axum, HttpMethod::Patch, "/api/projects/:id"));
        assert!(has(RouteFramework::Axum, HttpMethod::Delete, "/api/projects/:id"));
        assert!(has(RouteFramework::Actix, HttpMethod::Get, "/api/actix/ping"));
        assert!(has(RouteFramework::Actix, HttpMethod::Post, "/api/actix/orders"));
        assert!(has(RouteFramework::Express, HttpMethod::Get, "/api/v1/todos"));
        assert!(has(RouteFramework::Express, HttpMethod::Post, "/api/v1/todos"));
        assert!(has(RouteFramework::Fastify, HttpMethod::Put, "/api/v1/settings"));
        assert!(has(RouteFramework::Fastify, HttpMethod::Delete, "/api/v1/cache"));
        assert!(has(RouteFramework::NextJs, HttpMethod::Get, "/api/users/:id"));
        assert!(has(RouteFramework::NextJs, HttpMethod::Delete, "/api/users/:id"));
        assert!(has(RouteFramework::Astro, HttpMethod::Post, "/api/subscribe"));
        assert!(has(RouteFramework::FastApi, HttpMethod::Get, "/api/py/status"));
        assert!(has(RouteFramework::FastApi, HttpMethod::Post, "/api/py/predict"));
        assert!(has(RouteFramework::Flask, HttpMethod::Get, "/api/flask/reports"));
        assert!(has(RouteFramework::Flask, HttpMethod::Post, "/api/flask/reports"));
        assert!(!routes.iter().any(|r| r.path == "/should-be-ignored"));

        // Verify 1-click conversion into RequestSpec
        let sample = routes
            .iter()
            .find(|r| r.path == "/api/py/status")
            .expect("fastapi route");
        assert_eq!(sample.handler_name.as_deref(), Some("get_status"));
        let spec = sample.to_request_spec("{{BASE_URL}}", "discovered");
        assert_eq!(spec.url, "{{BASE_URL}}/api/py/status");
        assert_eq!(spec.method, HttpMethod::Get);
    }

    #[test]
    fn history_ring_buffer_evicts_oldest_and_persists_json() {
        let tmp = TempDir::new().expect("temp dir");
        let path = tmp.path().join("history.json");

        let mut hist = RequestHistory::new(2);
        let mk_snap = |code: u16, url: &str| ResponseSnapshot {
            status_code: code,
            status_text: "OK".to_string(),
            duration_ms: 12,
            size_bytes: 2,
            headers: Vec::new(),
            content_type: Some("application/json".to_string()),
            raw_body: "{}".to_string(),
            pretty_body: "{}".to_string(),
            is_json: true,
            final_url: url.to_string(),
            transport_error: None,
            timestamp: Utc::now(),
        };

        hist.record(
            RequestSpec::new("Req 1", HttpMethod::Get, "http://localhost/1"),
            mk_snap(200, "http://localhost/1"),
            Some("dev".to_string()),
        );
        hist.record(
            RequestSpec::new("Req 2", HttpMethod::Get, "http://localhost/2"),
            mk_snap(201, "http://localhost/2"),
            Some("dev".to_string()),
        );
        let third = hist.record(
            RequestSpec::new("Req 3", HttpMethod::Get, "http://localhost/3"),
            mk_snap(404, "http://localhost/3"),
            Some("staging".to_string()),
        );

        assert_eq!(hist.len(), 2);
        let listed = hist.list();
        assert_eq!(listed[0].request.name, "Req 3");
        assert_eq!(listed[1].request.name, "Req 2");
        assert!(hist.get(&third.id).is_some());

        hist.save_to_file(&path).expect("save history");
        let reloaded = RequestHistory::load_from_file(&path, 2).expect("load history");
        assert_eq!(reloaded.len(), 2);
        assert_eq!(reloaded.list()[0].request.name, "Req 3");
    }

    #[tokio::test]
    async fn handles_raw_put_delete_invalid_url_and_non_json_formatting() {
        let (addr, server_handle) = spawn_mock_http_server().await;
        let env = EnvironmentProfile::new("dev", Some(format!("http://{addr}")));

        let mut put_req = RequestSpec::new("Put Raw", HttpMethod::Put, "{{BASE_URL}}/raw");
        put_req.body = RequestBody::Raw {
            content: "plain text payload".to_string(),
            content_type: Some("text/plain".to_string()),
        };
        let put_res = execute_request(&put_req, Some(&env))
            .await
            .expect("PUT raw succeeds");
        let put_json: serde_json::Value = serde_json::from_str(&put_res.raw_body).unwrap();
        assert_eq!(put_json["method"], "PUT");
        assert_eq!(put_json["body"], "plain text payload");
        assert_eq!(put_json["headers"]["content-type"], "text/plain");

        let del_req = RequestSpec::new("Delete Item", HttpMethod::Delete, "{{BASE_URL}}/items/9");
        let del_res = execute_request(&del_req, Some(&env))
            .await
            .expect("DELETE succeeds");
        let del_json: serde_json::Value = serde_json::from_str(&del_res.raw_body).unwrap();
        assert_eq!(del_json["method"], "DELETE");

        // Invalid URL returns structured error and converts to diagnostic cleanly
        let bad_req = RequestSpec::new("Bad URL", HttpMethod::Get, "ftp://invalid.example");
        let err = execute_request(&bad_req, None)
            .await
            .expect_err("ftp rejected");
        let diag = transport_error_to_diagnostic(&bad_req, &err);
        match diag {
            DiagnosticContext::HttpFailure(ctx) => {
                assert_eq!(ctx.status_code, 0);
                assert!(ctx.response_excerpt.contains("unsupported URL scheme"));
            }
            other => panic!("unexpected diagnostic: {other:?}"),
        }

        // Non-JSON body gracefully returns is_json = false
        let (pretty, is_json) = format_response_body("<html>502 Bad Gateway</html>");
        assert!(!is_json);
        assert_eq!(pretty, "<html>502 Bad Gateway</html>");

        server_handle.abort();
    }

    #[test]
    fn route_discovery_is_utf8_safe_with_long_chinese_comments() {
        let tmp = TempDir::new().expect("temp dir");
        let long_cn = "中文注释用于测试多字节边界安全性".repeat(20);
        fs::write(
            tmp.path().join("cn_actix.rs"),
            format!("#[get(\"/api/cn\")]\n// {long_cn}\nasync fn cn_handler() {{}}\n"),
        )
        .unwrap();
        fs::write(
            tmp.path().join("cn_fastapi.py"),
            format!("from fastapi import FastAPI\n@app.post('/api/cn-py')\n# {long_cn}\nasync def cn_py():\n    pass\n"),
        )
        .unwrap();

        let routes = discover_workspace_routes(tmp.path()).expect("discover routes with utf8");
        assert!(routes.iter().any(|r| r.path == "/api/cn" && r.framework == RouteFramework::Actix));
        assert!(routes.iter().any(|r| r.path == "/api/cn-py" && r.framework == RouteFramework::FastApi));
    }

    #[test]
    fn route_discovery_ignores_outer_gitignore_and_respects_non_git_workspace_gitignore() {
        let outer = TempDir::new().expect("outer temp dir");
        // Outer catch-all .gitignore must NOT hide routes inside the child workspace.
        fs::write(outer.path().join(".gitignore"), "*\n").unwrap();

        let workspace = outer.path().join("workspace");
        fs::create_dir_all(workspace.join("src")).unwrap();
        fs::create_dir_all(workspace.join("ignored_dir")).unwrap();
        // Workspace itself is NOT a git repo, yet its own .gitignore must still apply.
        fs::write(workspace.join(".gitignore"), "ignored_dir/\n").unwrap();
        fs::write(
            workspace.join("src/routes.rs"),
            r#"Router::new().route("/api/visible", get(visible_handler))"#,
        )
        .unwrap();
        fs::write(
            workspace.join("ignored_dir/hidden.rs"),
            r#"Router::new().route("/api/hidden", get(hidden_handler))"#,
        )
        .unwrap();

        let routes = discover_workspace_routes(&workspace).expect("discover routes");
        assert!(routes.iter().any(|r| r.path == "/api/visible"));
        assert!(!routes.iter().any(|r| r.path == "/api/hidden"));
    }

    #[test]
    fn request_history_truncates_oversized_bodies_safely() {
        let mut history = RequestHistory::new(4);
        let huge = "中".repeat(70 * 1024);
        let req = RequestSpec::new("Huge", HttpMethod::Get, "http://127.0.0.1/huge");
        let resp = ResponseSnapshot {
            status_code: 200,
            status_text: "OK".to_string(),
            duration_ms: 10,
            size_bytes: huge.len(),
            headers: Vec::new(),
            content_type: Some("text/plain".to_string()),
            raw_body: huge.clone(),
            pretty_body: huge,
            is_json: false,
            final_url: "http://127.0.0.1/huge".to_string(),
            transport_error: None,
            timestamp: Utc::now(),
        };
        let entry = history.record(req, resp, None);
        assert!(entry.response.raw_body.contains("历史记录体已截断"));
        assert!(entry.response.pretty_body.contains("历史记录体已截断"));
        assert!(entry.response.raw_body.chars().count() < 66 * 1024);
    }

    #[tokio::test]
    async fn execute_request_caps_oversized_response_body() {
        let (addr, server_handle) = spawn_mock_http_server().await;
        let req = RequestSpec::new(
            "Oversized",
            HttpMethod::Get,
            format!("http://{addr}/oversized"),
        );
        let res = execute_request(&req, None)
            .await
            .expect("oversized response is truncated cleanly");
        assert_eq!(res.size_bytes, MAX_RESPONSE_BODY_BYTES);
        assert!(!res.is_json);
        assert!(res.raw_body.contains("已安全截断"));
        server_handle.abort();
    }
}
