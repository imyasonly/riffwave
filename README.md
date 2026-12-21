# RiffWave

> **Riff with AI. Ship with precision.**
> 面向 Vibe Coder 与现代开发者的原生轻量 Rust + Tauri v2 开发发布工作台。

- 官网：[riffwave.top](https://riffwave.top)
- 技术连载：[blog.riffwave.top](https://blog.riffwave.top)

## 六大核心 Rust Crates

| Crate | 职责 |
| :--- | :--- |
| `crates/core-harness` | 本地多协议路由网关 + `Claude Code` / `Codex` / `WorkBuddy` CLI 与 SDK 适配器 |
| `crates/core-git` | Rebased / GitButler 级 Git 引擎（Commit Graph、3-Way Merge、Interactive Rebase、AI Shadow Checkpoint） |
| `crates/core-code` | 高性能文件树索引、大文件窗口分片与词级 Diff |
| `crates/core-http` | Git 友好的本地 HTTP / GraphQL / SSE / WebSocket 调试器 |
| `crates/core-ops` | 纯 Rust `russh` SSH/SFTP、一键发布配方与无侵入 VPS 监控探针 |
| `crates/core-bridge` | 统一诊断上下文总线（Git 冲突 / HTTP 异常 / 线上报错日志 → 一键回传 AI 修复） |

## 开发验证

```bash
cargo check --workspace
cargo test --workspace
```
