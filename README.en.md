<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/hero-banner-dark.svg">
  <img alt="RiffWave — Riff with AI. Ship with precision." src="./.github/assets/hero-banner-light.svg" width="900">
</picture>

<br>

<p>
  <a href="./README.md">简体中文</a> &nbsp;·&nbsp; <strong>English</strong> &nbsp;|&nbsp;
  <a href="https://riffwave.top">Website</a> &nbsp;·&nbsp;
  <a href="https://riffwave.top/#download">Download</a> &nbsp;·&nbsp;
  <a href="https://github.com/imyasonly/riffwave/releases">Releases</a> &nbsp;·&nbsp;
  <a href="https://blog.riffwave.top">Tech Blog</a>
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
    <img alt="Download RiffWave v0.2.0" src="./.github/assets/download-en.svg" height="46">
  </a>
</p>

<br>

<img src="./.github/assets/screenshots/ai-studio.png" width="880" alt="RiffWave AI Studio screenshot">

</div>

<br>

## Why RiffWave?

Modern engineering workflows are fragmented across too many heavy apps—code editor, Git client, database GUI, API tester, SSH terminal, and AI agents—forcing constant context switching and copy-pasting stack traces.

**RiffWave** unifies the full loop inside one crisp, lightweight native workbench built with **Tauri v2 + 7 decoupled Safe Rust crates (`unsafe_code = "forbid"`)**:

| Workflow | Scattered Tools | Unified RiffWave Workbench |
| :--- | :--- | :--- |
| **AI Coding & Privacy** | Siloed configs & raw secrets sent upstream | **Native Agent** + local protocol gateway with key circuit breakers & reversible `{{RW_SECRET_*}}` SSE redaction |
| **Code Review & Diff** | Sluggish read-only diff viewers | Custom **RiffDiffView**: editable right pane, uneven-hunk alignment, per-hunk staging & flicker-free rendering |
| **Database & Ops** | Multiple 500MB+ desktop clients | Pure-Rust **8-engine DB Studio** + **`russh` SSH/SFTP**, both with built-in **MCP Servers** & hash-chain audit logs |
| **Diagnostics Loop** | Manual copy-paste across 4–5 windows | **`core-bridge` Context Bus**: Git conflicts, HTTP 5xx, SQL errors & remote logs routed straight to AI |

---

## Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./.github/assets/screenshots/ai-studio.png" alt="AI Studio"><br>
      <sub><b>AI Studio</b> · Native Agent, ACP switching &amp; Guard Shield</sub>
    </td>
    <td width="50%" align="center">
      <img src="./.github/assets/screenshots/code-diff.png" alt="Code & Diff"><br>
      <sub><b>Code &amp; Diff</b> · Monaco, RiffDiffView &amp; 64KB chunked file reader</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./.github/assets/screenshots/git-pro.png" alt="Git Pro"><br>
      <sub><b>Git Pro</b> · Multi-repo graph, split diff &amp; Shadow Checkpoints</sub>
    </td>
    <td width="50%" align="center">
      <img src="./.github/assets/screenshots/deploy-ops.png" alt="Deploy & Ops"><br>
      <sub><b>Deploy &amp; Ops</b> · Pure-Rust SSH/SFTP, probes &amp; Ops MCP</sub>
    </td>
  </tr>
</table>

<div align="center">
  <br>
  <p><sub><b>6 Custom App Icons</b> — live-synced across windows, taskbar, system tray &amp; shortcuts</sub></p>
  <img src="./public/icons/blonde.png" width="52" alt="Blonde">&nbsp;&nbsp;
  <img src="./public/icons/obsidian.png" width="52" alt="Obsidian">&nbsp;&nbsp;
  <img src="./public/icons/cream.png" width="52" alt="Cream">&nbsp;&nbsp;
  <img src="./public/icons/sakura.png" width="52" alt="Sakura">&nbsp;&nbsp;
  <img src="./public/icons/sage.png" width="52" alt="Sage">&nbsp;&nbsp;
  <img src="./public/icons/cobalt.png" width="52" alt="Cobalt">
  <br><br>
</div>

---

## Architecture · 7 Safe Rust Crates

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/architecture-dark.svg">
    <img alt="RiffWave Architecture" src="./.github/assets/architecture-light.svg" width="900">
  </picture>
</div>

<details>
<summary><b>Expand crate breakdown</b></summary>

| Crate | Responsibility |
| :--- | :--- |
| `crates/core-harness` | Local multi-protocol gateway, Native Agent, ACP, MCP/Skills/Connectors, FNV-1a key cooldown & reversible SSE secret redaction |
| `crates/core-code` | Fast file-tree index, 64KB chunked large-file viewer, workspace search/replace, LSP-free symbols & `RiffDiffView` word-level diff |
| `crates/core-git` | Multi-repo discovery, commit graph, 3-way merge, interactive rebase, worktrees & zero-pollution Shadow Checkpoints |
| `crates/core-db` | Pure-Rust PostgreSQL, MySQL, MariaDB, SQLite, MSSQL, ClickHouse, Redis & MongoDB client with audit logs & DB MCP Server |
| `crates/core-ops` | Pure-Rust `russh` SSH/SFTP, jump hosts, tunnels, PPK v2/v3, `/proc` + Docker telemetry, deploy recipes & Ops MCP Server |
| `crates/core-http` | Git-friendly HTTP / GraphQL / SSE / WebSocket debugger (`.riffwave/api/*.toml`), route discovery & assertions |
| `crates/core-bridge` | Strongly-typed `DiagnosticContext` bus connecting Git, HTTP, DB & Ops failures directly to AI Studio |

</details>

---

## Download & In-App Updates

| Package | Size | Notes | Links |
| :--- | :--- | :--- | :--- |
| **Windows x64 NSIS (Recommended)** | **18.09 MiB** | Per-user zero-UAC · Auto-localized (zh-CN / EN / zh-TW) · Folder context menu · In-app upgrades | [Direct CDN](https://riffwave.top/releases/v0.2.0/RiffWave_0.2.0_x64-setup.exe) · [GitHub](https://github.com/imyasonly/riffwave/releases/download/v0.2.0/RiffWave_0.2.0_x64-setup.exe) |
| **Windows x64 MSI (Enterprise)** | **23.94 MiB** | Standard WiX Windows Installer · Fixed `UpgradeCode` · GPO-friendly | [Direct CDN](https://riffwave.top/releases/v0.2.0/RiffWave_0.2.0_x64_en-US.msi) · [GitHub](https://github.com/imyasonly/riffwave/releases/download/v0.2.0/RiffWave_0.2.0_x64_en-US.msi) |
| **macOS / Linux / Source** | — | Browse releases, `SHA256SUMS.txt`, or build from source | [Releases](https://github.com/imyasonly/riffwave/releases) |

> **Verified Auto-Updater**: Checks `https://riffwave.top/releases/latest.json` with automatic GitHub Releases fallback (Stable/Beta channels), streams downloads with exact size & `SHA-256` checks, and upgrades cleanly via a TOCTOU-locked helper process on Windows.

---

## Build from Source

<details>
<summary><b>Development & packaging commands</b></summary>

```bash
pnpm install
pnpm check:extensions
pnpm typecheck
cargo test --workspace
pnpm gen:installer-assets
pnpm tauri build
pnpm release:manifest
```

</details>

---

## License

RiffWave is licensed under the **[GNU General Public License v3.0 or later](LICENSE)** (`GPL-3.0-or-later`).

Copyright © 2026 RiffWave Contributors.

---

## Acknowledgements

RiffWave draws design and engineering inspiration from the following open-source projects:

- [Winc](https://github.com/DEEIX-AI/Winc) — Lightweight native editor ergonomics, layout hierarchy, theming & updater patterns
- [Rebased](https://github.com/DetachHead/rebased) — Git commit graph, branch filtering & history operation UX
- [MeatShell](https://github.com/yituorou/meatshell) — Pure-Rust SSH/SFTP workflows, terminal UX & safe update helper design
- [DBX](https://github.com/t8y2/dbx) — Multi-engine database workbench & MCP Server architecture
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — Agent execution loop & harness orchestration
- [dsh-ccgui](https://github.com/zhukunpenglinyutong/dsh-ccgui) — Multi-CLI coding agent desktop orchestration UX
- [Magpie](https://github.com/yetone/magpie) — Local multi-protocol model gateway & usage telemetry
