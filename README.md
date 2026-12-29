<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/hero-banner-dark.svg">
  <img alt="RiffWave — Riff with AI. Ship with precision." src="./.github/assets/hero-banner-light.svg" width="900">
</picture>

<br>

<p>
  <strong>简体中文</strong> &nbsp;·&nbsp; <a href="./README.en.md">English</a> &nbsp;|&nbsp;
  <a href="https://riffwave.top">官网 Website</a> &nbsp;·&nbsp;
  <a href="https://riffwave.top/#download">下载 Download</a> &nbsp;·&nbsp;
  <a href="https://github.com/imyasonly/riffwave/releases">Releases</a> &nbsp;·&nbsp;
  <a href="https://blog.riffwave.top">技术博客 Blog</a>
</p>

<p>
  <a href="https://github.com/imyasonly/riffwave/releases/latest"><img alt="Release" src="https://img.shields.io/badge/Release-v0.2.0-e56b24?style=flat-square"></a>
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/License-GPL--3.0--or--later-2563eb?style=flat-square"></a>
  <img alt="Safe Rust" src="https://img.shields.io/badge/Rust-0%20unsafe-b7410e?style=flat-square&logo=rust&logoColor=white">
  <img alt="Tauri v2" src="https://img.shields.io/badge/Tauri-v2-24c8db?style=flat-square&logo=tauri&logoColor=white">
  <img alt="Platforms" src="https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-52525b?style=flat-square">
</p>

<p>
  <a href="https://riffwave.top/#download">
    <img alt="下载 RiffWave v0.2.0" src="./.github/assets/download-zh.svg" height="46">
  </a>
</p>

<br>

<img src="./.github/assets/screenshots/ai-studio.png" width="880" alt="RiffWave AI Studio 实机界面">

</div>

<br>

## 为什么选择 RiffWave？

现代开发者的日常往往被切碎在五六个笨重客户端之间：编辑器、Git GUI、数据库工具、API 客户端、SSH 终端与 AI 代理各自为政，报错还要来回复制粘贴。

**RiffWave** 用 **Tauri v2 + 7 个完全解耦的纯 Safe Rust Core（`unsafe_code = "forbid"`）** 将开发、调试、查库、发布与 AI 协作收拢进一个原生、克制、轻量的桌面工作台：

| 痛点场景 | 传统拼接工作流 | RiffWave 一体化工作台 |
| :--- | :--- | :--- |
| **AI 协作与隐私** | 多工具各自配 Key，敏感凭证直接裸发上游 | 内置 **Native Agent** + 本地多协议网关，Key 级熔断与 `{{RW_SECRET_*}}` 跨 SSE 可逆脱敏 |
| **代码审阅与比对** | 通用 Diff 组件卡顿，不能顺手改代码 | 自研 **RiffDiffView**：右侧直接编辑、不等高 Hunk 对齐、块级暂存/应用与防闪渲染 |
| **查库与远程运维** | 装两个数百 MB 客户端，报错手动贴给 AI | 纯 Rust **8 引擎 DB Studio** + **`russh` SSH/SFTP**，均自带独立 **MCP Server** 与哈希链审计 |
| **故障定位闭环** | 在终端、浏览器、IDE 之间来回复制堆栈 | **`core-bridge` 统一诊断总线**：冲突 / 5xx / SQL 报错 / 线上日志一键直达 AI 自动修复 |

---

## 实机界面预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./.github/assets/screenshots/ai-studio.png" alt="AI Studio"><br>
      <sub><b>AI Studio</b> · Native Agent、ACP 切换与智能安全护盾</sub>
    </td>
    <td width="50%" align="center">
      <img src="./.github/assets/screenshots/code-diff.png" alt="Code & Diff"><br>
      <sub><b>Code &amp; Diff</b> · Monaco 编辑、RiffDiffView 与大文件分块索引</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./.github/assets/screenshots/git-pro.png" alt="Git Pro"><br>
      <sub><b>Git Pro</b> · 多仓库分支图谱、分栏 Diff 与零污染安全快照</sub>
    </td>
    <td width="50%" align="center">
      <img src="./.github/assets/screenshots/deploy-ops.png" alt="Deploy & Ops"><br>
      <sub><b>Deploy &amp; Ops</b> · 纯 Rust SSH/SFTP、监控探针与 Ops MCP</sub>
    </td>
  </tr>
</table>

<div align="center">
  <br>
  <p><sub><b>6 套自定义品牌图标</b> — 一键实时同步至窗口、任务栏、托盘与快捷方式</sub></p>
  <img src="./public/icons/blonde.png" width="52" alt="Blonde">&nbsp;&nbsp;
  <img src="./public/icons/obsidian.png" width="52" alt="Obsidian">&nbsp;&nbsp;
  <img src="./public/icons/cream.png" width="52" alt="Cream">&nbsp;&nbsp;
  <img src="./public/icons/sakura.png" width="52" alt="Sakura">&nbsp;&nbsp;
  <img src="./public/icons/sage.png" width="52" alt="Sage">&nbsp;&nbsp;
  <img src="./public/icons/cobalt.png" width="52" alt="Cobalt">
  <br><br>
</div>

---

## 七大 Safe Rust 内核架构

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/architecture-dark.svg">
    <img alt="RiffWave 架构图" src="./.github/assets/architecture-light.svg" width="900">
  </picture>
</div>

<details>
<summary><b>展开查看 7 个 Core Crate 详细职责</b></summary>

| Crate | 核心职责 |
| :--- | :--- |
| `crates/core-harness` | 本地多协议路由网关、Native Agent、ACP、MCP / Skills / Connectors、FNV-1a Key 级熔断与跨 SSE 可逆隐私脱敏 |
| `crates/core-code` | 高性能文件树索引、64KB 分块大文件阅读、全文检索替换、无 LSP 符号提取与自研 `RiffDiffView` 词级 Diff |
| `crates/core-git` | 多仓库自动发现、分支图谱、3-Way Merge、Interactive Rebase、Worktree 与零污染 Shadow Checkpoints |
| `crates/core-db` | 纯 Rust 覆盖 PostgreSQL / MySQL / MariaDB / SQLite / MSSQL / ClickHouse / Redis / MongoDB，内置审计与 DB MCP Server |
| `crates/core-ops` | 纯 Rust `russh` SSH/SFTP、跳板机与隧道、PPK v2/v3、`/proc` + Docker 监控、发布配方与 Ops MCP Server |
| `crates/core-http` | Git 友好的本地 HTTP / GraphQL / SSE / WebSocket 调试器（`.riffwave/api/*.toml`）、路由自动发现与断言 |
| `crates/core-bridge` | 强类型 `DiagnosticContext` 统一诊断总线（Git 冲突 / HTTP 5xx / 数据库报错 / 线上日志 → 一键回传 AI） |

</details>

---

## 下载与自动升级

| 安装包 | 体积 | 适用场景 | 下载链接 |
| :--- | :--- | :--- | :--- |
| **Windows x64 NSIS（推荐）** | **18.09 MiB** | 零 UAC 当前用户安装 · 简中/英/繁中自动识别 · 文件夹右键菜单 · 一键应用内升级 | [高速直链](https://riffwave.top/releases/v0.2.0/RiffWave_0.2.0_x64-setup.exe) · [GitHub](https://github.com/imyasonly/riffwave/releases/download/v0.2.0/RiffWave_0.2.0_x64-setup.exe) |
| **Windows x64 MSI（企业版）** | **23.94 MiB** | 标准 WiX Windows Installer · 固定 `UpgradeCode` · 组策略分发 | [高速直链](https://riffwave.top/releases/v0.2.0/RiffWave_0.2.0_x64_en-US.msi) · [GitHub](https://github.com/imyasonly/riffwave/releases/download/v0.2.0/RiffWave_0.2.0_x64_en-US.msi) |
| **macOS / Linux / 源码** | — | 查看历史版本、`SHA256SUMS.txt` 或本地编译 | [Releases](https://github.com/imyasonly/riffwave/releases) |

> **安全应用内更新**：客户端优先拉取 `https://riffwave.top/releases/latest.json`（自动回退 GitHub Releases，支持稳定版/测试版通道），流式下载实时校验字节数与 `SHA-256`，Windows 端由独立辅助脚本以共享读锁二次校验后优雅关闭会话并静默升级重启。

---

## 本地开发与构建

<details>
<summary><b>展开查看开发、测试与打包命令</b></summary>

```bash
# 安装前端依赖
pnpm install

# 校验 141 种右键「打开方式」扩展清单同步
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

</details>

---

## 开源许可（License）

RiffWave 采用 **[GNU General Public License v3.0 or later](LICENSE)**（`GPL-3.0-or-later`）开源协议。

Copyright © 2026 RiffWave Contributors.

---

## 致谢与参考开源项目（Acknowledgements）

RiffWave 的交互设计、工程架构与部分工作流灵感汲取自以下优秀开源项目，特此致谢：

- [Winc](https://github.com/DEEIX-AI/Winc) — 轻量原生编辑器体验、布局层次、主题与安装更新流程参考
- [Rebased](https://github.com/DetachHead/rebased) — Git 提交图谱、分支筛选与历史操作交互参考
- [MeatShell](https://github.com/yituorou/meatshell) — 纯 Rust SSH/SFTP 运维交互、终端体验与安全更新设计参考
- [DBX](https://github.com/t8y2/dbx) — 多引擎数据库工作台与 MCP Server 架构参考
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — Agent 执行流与 Harness 协议编排参考
- [dsh-ccgui](https://github.com/zhukunpenglinyutong/dsh-ccgui) — 多 CLI 编程代理图形化编排交互参考
- [Magpie](https://github.com/yetone/magpie) — 本地多协议模型网关与用量遥测设计参考
