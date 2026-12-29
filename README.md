# RiffWave

[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/Version-v0.2.0-orange.svg)](https://github.com/imyasonly/riffwave/releases)
[![Built with Rust & Tauri v2](https://img.shields.io/badge/Stack-Rust%20%2B%20Tauri%20v2-0b0c0e.svg)](https://tauri.app)

> **Riff with AI. Ship with precision.**
> 面向 Vibe Coder 与现代开发者的开源原生轻量 Rust + Tauri v2 开发、数据库与发布工作台。

- **官网与下载**：[riffwave.top](https://riffwave.top) · [立即下载 v0.2.0](https://riffwave.top/#download)
- **GitHub Releases**：[github.com/imyasonly/riffwave/releases](https://github.com/imyasonly/riffwave/releases)
- **技术连载**：[blog.riffwave.top](https://blog.riffwave.top)

## 七大核心 Safe Rust Crates

所有重型核心逻辑均沉淀为可独立编译、可测试的纯 Safe Rust Workspace（`unsafe_code = "forbid"`）：

| Crate | 职责 |
| :--- | :--- |
| `crates/core-harness` | 本地多协议路由网关、Native Agent、ACP、MCP/Skills/Connectors、Key 级熔断与跨 SSE 可逆隐私脱敏护盾 |
| `crates/core-git` | 专业级 Git 引擎（多仓库发现、分支图谱、3-Way Merge、Interactive Rebase、AI Shadow Checkpoints） |
| `crates/core-code` | 高性能文件树索引、64KB 分块大文件阅读、全文检索替换、符号提取与自研 `RiffDiffView` 词级 Diff |
| `crates/core-http` | Git 友好的本地 HTTP / GraphQL / SSE / WebSocket 调试器与多语言路由自动发现 |
| `crates/core-ops` | 纯 Rust `russh` SSH/SFTP、跳板机与隧道、容器监控、一键发布配方与企业级 Ops MCP Server |
| `crates/core-db` | 纯 Rust 多数据库工作台（PostgreSQL / MySQL / MariaDB / SQLite / MSSQL / ClickHouse / Redis / MongoDB）与 DB MCP Server |
| `crates/core-bridge` | 统一诊断上下文总线（Git 冲突 / HTTP 异常 / 数据库报错 / 线上日志 → 一键回传 AI 修复） |

## 核心特性

- **Native Agent 与安全护盾**：内置读写改执行循环、Claude Code / Codex / WorkBuddy 多 CLI 编排、Key 指纹熔断冷却与 `{{RW_SECRET_*}}` 隐私脱敏。
- **自研 `RiffDiffView` 与一体化编辑器**：支持右侧直接编辑、不等高 Hunk 对齐、块级暂存/应用与 Shiki 同步回退防闪渲染；默认 IDEA 风格快捷键并全面支持自定义。
- **系统级右键「打开方式」与文件夹菜单**：141 种格式单一事实源（`src-tauri/open-with-extensions.json`），零侵入 `HKCU` 注册表，绝不抢占默认文件关联。
- **应用内自动更新**：支持 `riffwave.top/releases/latest.json` 主通道与 GitHub Releases 备选源、Semver 版本比较、流式 SHA-256 校验与 Windows 静默/受控升级重启（`update-helper.ps1`）。
- **四套原生主题与六套定制图标**：玄曜石墨 / 暖纸编辑 / 精密白瓷 / 战术终端，搭配浅金奶黄 Blonde 等 6 套自定义品牌图标与中英双语界面。
- **优化后的 Windows 安装器**：NSIS 简体中文 / English / 繁體中文自动识别、品牌化高清安装图、Per-User 零 UAC 安装、Fixed UpgradeCode WiX MSI 企业安装包。

## 本地开发与构建

```bash
# 安装前端依赖
pnpm install

# 检查 141 种右键关联扩展清单是否同步
pnpm check:extensions

# 前端类型检查
pnpm typecheck

# 运行 Rust 工作区全部测试
cargo test --workspace

# 重新生成 NSIS / WiX 品牌化安装器 BMP 资源
pnpm gen:installer-assets

# 构建生产安装包（NSIS + MSI）
pnpm tauri build

# 生成发布清单 latest.json 与 SHA256SUMS.txt
pnpm release:manifest
```

## 开源许可（License）

RiffWave 采用 **[GNU General Public License v3.0 or later](LICENSE)**（`GPL-3.0-or-later`）开源协议。

Copyright © 2026 RiffWave Contributors.

## 致谢与参考开源项目（Acknowledgements）

RiffWave 的交互设计、工程架构与部分工作流灵感汲取自以下优秀开源项目，特此致谢：

- [Winc](https://github.com/DEEIX-AI/Winc) — 轻量原生编辑器体验、布局层次、主题与安装更新流程参考
- [Rebased](https://github.com/DetachHead/rebased) — Git 提交图谱、分支筛选与历史操作交互参考
- [MeatShell](https://github.com/yituorou/meatshell) — 纯 Rust SSH/SFTP 运维交互、终端体验与安全更新设计参考
- [DBX](https://github.com/t8y2/dbx) — 多引擎数据库工作台与 MCP Server 架构参考
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — Agent 执行流与 Harness 协议编排参考
- [dsh-ccgui](https://github.com/zhukunpenglinyutong/dsh-ccgui) — 多 CLI 编程代理图形化编排交互参考
- [Magpie](https://github.com/yetone/magpie) — 本地多协议模型网关与用量遥测设计参考
