import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Download,
  Keyboard,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useKeymap } from "@/context/KeymapContext";
import { useI18n } from "@/lib/i18n";
import {
  DOUBLE_SHIFT_CHORD,
  DOUBLE_SHIFT_WINDOW_MS,
  KEYMAP_ACTION_MAP,
  KEYMAP_ACTIONS,
  KEYMAP_PRESETS,
  eventToStroke,
  formatChord,
  type KeymapActionId,
  type KeymapCategory,
  type KeymapImportResult,
  type KeymapPresetId,
} from "@/lib/keymap";

type RecorderTarget =
  | { kind: "action"; actionId: KeymapActionId; mode: "replace" | "add" }
  | { kind: "filter" }
  | null;

const CATEGORIES: ("全部" | KeymapCategory)[] = ["全部", "工作台", "导航与搜索", "编辑与差异"];

const CATEGORY_EN: Record<"全部" | KeymapCategory, string> = {
  "全部": "All",
  "工作台": "Workbench",
  "导航与搜索": "Navigation & Search",
  "编辑与差异": "Editing & Diff",
};

const PRESET_COPY_EN: Record<KeymapPresetId, { name: string; description: string }> = {
  idea: {
    name: "IntelliJ IDEA",
    description: "JetBrains defaults (Double Shift Search Everywhere, Ctrl+B Definition, Alt+F7 Usages, Alt+1 Sidebar)",
  },
  vscode: {
    name: "VS Code",
    description: "VS Code classics (Ctrl+Shift+P Palette, Ctrl+P Quick Open, F12 Definition, Ctrl+K Ctrl+S Keymap)",
  },
  riffwave: {
    name: "RiffWave Classic",
    description: "RiffWave classic bindings (Ctrl+K Palette, Alt+1..5 Modules, Ctrl+B Sidebar, Ctrl+P Quick Open)",
  },
  eclipse: {
    name: "Eclipse",
    description: "Eclipse defaults (Ctrl+3 Quick Access, Ctrl+Shift+R Open Resource, F3 Definition, Ctrl+H Search)",
  },
};

const ACTION_COPY_EN: Record<KeymapActionId, { title: string; description: string }> = {
  "workbench.commandPalette": {
    title: "Command Palette / Search Everywhere",
    description: "Quickly search modules, actions, themes, and global commands",
  },
  "workbench.settings": {
    title: "Open Settings",
    description: "Configure appearance, modules, editor, terminal, Git, and updates",
  },
  "workbench.keymapSettings": {
    title: "Open Keymap Settings",
    description: "Switch presets, customize bindings, and import/export keymaps",
  },
  "workbench.modelHub": {
    title: "Model Providers & Gateway Hub",
    description: "Manage model configs, local gateway, and CLI detection",
  },
  "workbench.toggleSidebar": {
    title: "Toggle Left Sidebar",
    description: "Show or hide the left thread list or file explorer",
  },
  "workbench.toggleInspector": {
    title: "Toggle Right Inspector",
    description: "Show or hide the right context & tool inspector drawer",
  },
  "workbench.toggleTerminal": {
    title: "Toggle Bottom Terminal & Console",
    description: "Open system shell, Git console, and output logs from any module",
  },
  "workbench.navAi": {
    title: "Go to AI Studio",
    description: "Switch to chat & multi-protocol orchestration workspace",
  },
  "workbench.navCode": {
    title: "Go to Code & Diff",
    description: "Switch to code browsing, editing, and diff workspace",
  },
  "workbench.navGit": {
    title: "Go to Git Pro",
    description: "Switch to commit graph & 3-way merge workspace",
  },
  "workbench.navApi": {
    title: "Go to API Lab",
    description: "Switch to native HTTP client & route testing workspace",
  },
  "workbench.navOps": {
    title: "Go to Deploy & Ops",
    description: "Switch to server operations & SFTP workspace",
  },
  "workbench.navDb": {
    title: "Go to DB Studio",
    description: "Switch to database manager, query console & MCP workspace",
  },
  "code.findInFiles": {
    title: "Find in Files",
    description: "Open project-wide search (supports regex and path filters)",
  },
  "code.replaceInFiles": {
    title: "Replace in Files",
    description: "Open project-wide find and batch replace",
  },
  "code.quickOpen": {
    title: "Quick Open File",
    description: "Jump by filename, :line, or @symbol",
  },
  "code.find": {
    title: "Find in File",
    description: "Search text inside the active file",
  },
  "code.replace": {
    title: "Replace in File",
    description: "Find and replace text inside the active file",
  },
  "code.goToLine": {
    title: "Go to Line",
    description: "Jump to a specific line number in the active file",
  },
  "code.goToDefinition": {
    title: "Go to Definition",
    description: "Find and jump to the definition of the symbol at cursor",
  },
  "code.findUsages": {
    title: "Find Usages",
    description: "Search all references to the symbol at cursor across workspace",
  },
  "code.fileOutline": {
    title: "File Structure / Outline",
    description: "List and jump to functions, types, and symbols in the active file",
  },
  "code.formatDocument": {
    title: "Format Document",
    description: "Format the active file using the configured formatter",
  },
  "code.save": {
    title: "Save File",
    description: "Write active editor changes to disk",
  },
  "code.closeTab": {
    title: "Close Active Tab",
    description: "Close the currently active file or diff tab",
  },
  "code.reopenClosedTab": {
    title: "Reopen Closed Tab",
    description: "Restore the most recently closed code or diff tab",
  },
  "code.splitEditor": {
    title: "Split Editor Right",
    description: "Open or toggle side-by-side split editor view",
  },
  "code.compareDiff": {
    title: "Compare Diff",
    description: "Run word-level diff against Git HEAD or saved file",
  },
  "code.nextDiff": {
    title: "Next Diff Hunk",
    description: "Jump to the next changed hunk in diff view",
  },
  "code.prevDiff": {
    title: "Previous Diff Hunk",
    description: "Jump to the previous changed hunk in diff view",
  },
};

function formatImportFormatLabel(
  format: KeymapImportResult["format"],
  tr: (zh: string, en: string) => string
): string {
  if (format === "idea-xml") return "IntelliJ IDEA XML";
  if (format === "vscode-json") return "VS Code keybindings.json";
  if (format === "riffwave-json") return "RiffWave JSON";
  return tr("未知格式", "Unknown format");
}

export function KeymapSettingsModal() {
  const {
    presetId,
    setPresetId,
    overrides,
    bindings,
    conflicts,
    isCustomized,
    setOverride,
    resetAction,
    resetAll,
    keymapModalOpen,
    closeKeymapModal,
    exportJson,
    importBindings,
  } = useKeymap();
  const { isEn, tr } = useI18n();

  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Map<KeymapActionId, HTMLDivElement>>(new Map());
  const shiftRef = useRef<{ cleanDown: boolean; downAt: number; lastTapAt: number }>({
    cleanDown: false,
    downAt: 0,
    lastTapAt: 0,
  });

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<"全部" | KeymapCategory>("全部");
  const [chordFilter, setChordFilter] = useState<string | null>(null);
  const [showConflictsOnly, setShowConflictsOnly] = useState(false);

  const [recorder, setRecorder] = useState<RecorderTarget>(null);
  const [pendingStrokes, setPendingStrokes] = useState<string[]>([]);
  const [highlightActionId, setHighlightActionId] = useState<KeymapActionId | null>(null);

  const [importPanelOpen, setImportPanelOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importMode, setImportMode] = useState<"merge" | "replace">("merge");
  const [importFeedback, setImportFeedback] = useState<KeymapImportResult | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);

  const overrideCount = Object.keys(overrides).length;

  // Map each actionId to the conflicts it participates in
  const actionConflicts = useMemo(() => {
    const map = new Map<KeymapActionId, { chord: string; others: KeymapActionId[] }[]>();
    for (const conflict of conflicts) {
      for (const actionId of conflict.actionIds) {
        const others = conflict.actionIds.filter((id) => id !== actionId);
        const list = map.get(actionId) ?? [];
        list.push({ chord: conflict.chord, others });
        map.set(actionId, list);
      }
    }
    return map;
  }, [conflicts]);

  const filteredActions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return KEYMAP_ACTIONS.filter((action) => {
      if (category !== "全部" && action.category !== category) return false;
      if (showConflictsOnly && !actionConflicts.has(action.id)) return false;
      if (chordFilter) {
        const list = bindings[action.id] ?? [];
        if (!list.some((c) => c === chordFilter || c.includes(chordFilter))) return false;
      }
      if (!q) return true;
      const chordsText = (bindings[action.id] ?? [])
        .map((c) => `${c} ${formatChord(c)}`)
        .join(" ")
        .toLowerCase();
      const enCopy = ACTION_COPY_EN[action.id];
      const catEn = CATEGORY_EN[action.category];
      return (
        action.title.toLowerCase().includes(q) ||
        action.description.toLowerCase().includes(q) ||
        action.category.toLowerCase().includes(q) ||
        enCopy.title.toLowerCase().includes(q) ||
        enCopy.description.toLowerCase().includes(q) ||
        catEn.toLowerCase().includes(q) ||
        action.id.toLowerCase().includes(q) ||
        chordsText.includes(q)
      );
    });
  }, [actionConflicts, bindings, category, chordFilter, query, showConflictsOnly]);

  // Open/close native <dialog>
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (keymapModalOpen && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => searchInputRef.current?.focus());
    } else if (!keymapModalOpen && dialog.open) {
      setRecorder(null);
      setPendingStrokes([]);
      dialog.close();
    }
  }, [keymapModalOpen]);

  // Clear highlight flash after 1.6s
  useEffect(() => {
    if (!highlightActionId) return;
    const t = window.setTimeout(() => setHighlightActionId(null), 1600);
    return () => window.clearTimeout(t);
  }, [highlightActionId]);

  const commitChord = (target: RecorderTarget, chord: string) => {
    if (!target) return;
    if (target.kind === "filter") {
      setChordFilter(chord);
      setQuery("");
      setRecorder(null);
      setPendingStrokes([]);
      return;
    }
    const existing = bindings[target.actionId] ?? [];
    if (target.mode === "add") {
      const next = existing.includes(chord) ? existing : [...existing, chord];
      setOverride(target.actionId, next);
    } else {
      setOverride(target.actionId, [chord]);
    }
    setRecorder(null);
    setPendingStrokes([]);
  };

  // Interactive keystroke recorder (supports combos, 2-step sequences, and Double-Shift)
  useEffect(() => {
    if (!recorder || !keymapModalOpen) return;
    shiftRef.current = { cleanDown: false, downAt: 0, lastTapAt: 0 };

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.isComposing || e.keyCode === 229) return;

      if (e.key === "Escape") {
        setRecorder(null);
        setPendingStrokes([]);
        return;
      }

      if (
        (e.key === "Backspace" || e.key === "Delete") &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        pendingStrokes.length === 0
      ) {
        if (recorder.kind === "action") {
          setOverride(recorder.actionId, []);
        } else {
          setChordFilter(null);
        }
        setRecorder(null);
        return;
      }

      // If user has 1 pending stroke (e.g. Ctrl+K) and hits Enter alone, commit single stroke
      if (
        e.key === "Enter" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        pendingStrokes.length === 1
      ) {
        commitChord(recorder, pendingStrokes[0]);
        return;
      }

      // Track clean Shift press for Double-Shift
      if (e.key === "Shift") {
        if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) {
          shiftRef.current.cleanDown = false;
          return;
        }
        shiftRef.current.cleanDown = true;
        shiftRef.current.downAt = performance.now();
        return;
      }

      shiftRef.current.cleanDown = false;
      shiftRef.current.lastTapAt = 0;

      const stroke = eventToStroke(e);
      if (!stroke) return;

      if (pendingStrokes.length === 1) {
        commitChord(recorder, `${pendingStrokes[0]} ${stroke}`);
      } else {
        // Commit immediately for non-prefix-style strokes, or wait for optional 2nd stroke if Ctrl+K
        if (stroke === "Ctrl+K" && recorder.kind === "action") {
          setPendingStrokes([stroke]);
        } else {
          commitChord(recorder, stroke);
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== "Shift") return;
      const st = shiftRef.current;
      if (!st.cleanDown) return;
      st.cleanDown = false;
      const now = performance.now();
      if (now - st.downAt > 350) {
        st.lastTapAt = 0;
        return;
      }
      if (st.lastTapAt > 0 && now - st.lastTapAt <= DOUBLE_SHIFT_WINDOW_MS) {
        e.preventDefault();
        e.stopPropagation();
        st.lastTapAt = 0;
        commitChord(recorder, DOUBLE_SHIFT_CHORD);
      } else {
        st.lastTapAt = now;
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recorder, keymapModalOpen, pendingStrokes, bindings]);

  const jumpToAction = (actionId: KeymapActionId) => {
    setCategory("全部");
    setQuery("");
    setChordFilter(null);
    setShowConflictsOnly(false);
    setHighlightActionId(actionId);
    requestAnimationFrame(() => {
      const el = rowRefs.current.get(actionId);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  };

  const handleCopyExport = async () => {
    const json = exportJson();
    try {
      await navigator.clipboard.writeText(json);
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      handleDownloadExport();
    }
  };

  const handleDownloadExport = () => {
    const json = exportJson();
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `riffwave-keymap-${presetId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleRunImport = (rawText: string) => {
    const res = importBindings(rawText, importMode);
    setImportFeedback(res);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      setImportText(text);
      setImportPanelOpen(true);
      handleRunImport(text);
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[860px] h-[640px]"
      aria-label={tr("快捷键与键位方案设置", "Keymap & Shortcuts Settings")}
      onCancel={(e) => {
        e.preventDefault();
        if (recorder) {
          setRecorder(null);
          setPendingStrokes([]);
          return;
        }
        closeKeymapModal();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) {
          setRecorder(null);
          setPendingStrokes([]);
          closeKeymapModal();
        }
      }}
    >
      {/* Header */}
      <div
        className="shrink-0 flex items-center justify-between gap-3 px-4 py-3 border-b"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-7 h-7 rounded-[var(--radius-sm)] border flex items-center justify-center shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
          >
            <Keyboard className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
          </div>
          <div className="min-w-0">
            <h2 className="text-body font-semibold text-[var(--text-primary)] m-0 leading-tight">
              {tr("快捷键与键位方案", "Keymap & Shortcuts")}
            </h2>
            <p className="text-caption text-[var(--text-muted)] m-0">
              {tr(
                "默认 IntelliJ IDEA 键位，支持按键录制、冲突检测及 IDEA XML / VS Code JSON 导入",
                "IntelliJ IDEA defaults with live keystroke recording, conflict detection, and IDEA XML / VS Code JSON import"
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => void handleCopyExport()}
            className="rw-btn text-footnote py-1 px-2.5"
            title={tr("复制当前键位配置 JSON", "Copy current keymap JSON")}
          >
            {copiedJson ? <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" /> : <Download className="w-3.5 h-3.5" />}
            <span>{copiedJson ? tr("已复制 JSON", "Copied JSON") : tr("复制 JSON", "Copy JSON")}</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadExport}
            className="rw-btn text-footnote py-1 px-2.5"
            title={tr("导出为 JSON 文件", "Export as JSON file")}
          >
            {tr("导出", "Export")}
          </button>
          <button
            type="button"
            onClick={() => {
              setImportPanelOpen((v) => !v);
              setImportFeedback(null);
            }}
            className="rw-btn text-footnote py-1 px-2.5"
            style={
              importPanelOpen
                ? { backgroundColor: "var(--accent-primary-soft)", borderColor: "var(--accent-primary)", color: "var(--text-primary)" }
                : undefined
            }
          >
            <Upload className="w-3.5 h-3.5" />
            {tr("导入", "Import")}
          </button>
          <button
            type="button"
            onClick={closeKeymapModal}
            className="rw-btn rw-btn-ghost p-1.5"
            aria-label={tr("关闭快捷键设置", "Close keymap settings")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Preset Switcher + Conflict Summary */}
      <div
        className="shrink-0 px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-caption font-medium text-[var(--text-muted)] mr-1">
            {tr("方案：", "Preset:")}
          </span>
          {KEYMAP_PRESETS.map((preset) => {
            const active = preset.id === presetId;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  setPresetId(preset.id);
                  setRecorder(null);
                  setPendingStrokes([]);
                }}
                title={isEn ? PRESET_COPY_EN[preset.id].description : preset.description}
                className="px-2.5 py-1 rounded-[var(--radius-sm)] border text-footnote font-medium transition-colors cursor-pointer"
                style={
                  active
                    ? {
                        backgroundColor: "var(--bg-elevated)",
                        borderColor: "var(--accent-primary)",
                        color: "var(--text-primary)",
                      }
                    : {
                        backgroundColor: "transparent",
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-secondary)",
                      }
                }
              >
                {preset.shortName}
                {preset.isDefault && (
                  <span className="ml-1 text-micro text-[var(--text-muted)]">
                    {tr("(默认)", "(Default)")}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          {conflicts.length > 0 ? (
            <button
              type="button"
              onClick={() => setShowConflictsOnly((v) => !v)}
              className="rw-badge cursor-pointer border"
              style={{
                backgroundColor: "var(--status-warn-soft)",
                color: "var(--status-warn)",
                borderColor: showConflictsOnly ? "var(--status-warn)" : "transparent",
              }}
            >
              <AlertTriangle className="w-3 h-3" />
              <span>{tr(`${conflicts.length} 处冲突`, `${conflicts.length} conflict(s)`)}</span>
            </button>
          ) : (
            <span
              className="rw-badge"
              style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
            >
              {tr("无冲突", "No Conflicts")}
            </span>
          )}

          {overrideCount > 0 && (
            <button
              type="button"
              onClick={resetAll}
              className="rw-btn rw-btn-ghost text-caption py-1 px-2"
              title={tr("清除全部自定义覆盖，恢复当前方案默认键位", "Clear all custom overrides and restore preset defaults")}
            >
              <RotateCcw className="w-3 h-3" />
              {tr(`重置全部 (${overrideCount})`, `Reset All (${overrideCount})`)}
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Import Panel */}
      {importPanelOpen && (
        <div
          className="shrink-0 px-4 py-3 border-b space-y-2"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-footnote font-medium text-[var(--text-primary)]">
              {tr(
                "粘贴或选择文件导入（自动识别 RiffWave JSON / IDEA XML / VS Code keybindings.json）",
                "Paste or choose a file to import (auto-detects RiffWave JSON / IDEA XML / VS Code keybindings.json)"
              )}
            </div>
            <div className="flex items-center gap-2">
              <select
                value={importMode}
                onChange={(e) => setImportMode(e.target.value as "merge" | "replace")}
                className="rw-input text-footnote py-1 px-2"
                aria-label={tr("导入合并方式", "Import merge mode")}
              >
                <option value="merge">{tr("合并到当前覆盖", "Merge with current overrides")}</option>
                <option value="replace">{tr("替换全部覆盖", "Replace all overrides")}</option>
              </select>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.xml,.jsonc,.txt"
                className="hidden"
                onChange={handleFileChange}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="rw-btn text-footnote py-1 px-2.5"
              >
                {tr("选择文件", "Choose File")}
              </button>
            </div>
          </div>

          <textarea
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            rows={4}
            placeholder={tr(
              '粘贴 IDEA keymap XML（<keymap parent="$default">...）、VS Code keybindings.json 或 RiffWave JSON...',
              'Paste IDEA keymap XML (<keymap parent="$default">...), VS Code keybindings.json, or RiffWave JSON...'
            )}
            className="rw-input w-full font-mono-code text-footnote resize-none selectable"
          />

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-footnote min-w-0">
              {importFeedback && (
                <span
                  style={{
                    color: importFeedback.ok ? "var(--status-ok)" : "var(--status-err)",
                  }}
                >
                  {importFeedback.ok
                    ? tr(
                        `已导入 ${formatImportFormatLabel(importFeedback.format, tr)}：应用 ${importFeedback.appliedCount} 项` +
                          (importFeedback.skippedItems.length > 0
                            ? `，跳过 ${importFeedback.skippedItems.length} 项未映射或不支持的条目`
                            : ""),
                        `Imported ${formatImportFormatLabel(importFeedback.format, tr)}: applied ${importFeedback.appliedCount} item(s)` +
                          (importFeedback.skippedItems.length > 0
                            ? `, skipped ${importFeedback.skippedItems.length} unmapped/unsupported item(s)`
                            : "")
                      )
                    : importFeedback.error || tr("导入失败", "Import failed")}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setImportPanelOpen(false);
                  setImportFeedback(null);
                }}
                className="rw-btn rw-btn-ghost text-footnote py-1 px-2.5"
              >
                {tr("收起", "Collapse")}
              </button>
              <button
                type="button"
                onClick={() => handleRunImport(importText)}
                disabled={!importText.trim()}
                className="rw-btn rw-btn-primary text-footnote py-1 px-3"
              >
                {tr("解析并应用", "Parse & Apply")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Search & Reverse Key Filter Bar */}
      <div
        className="shrink-0 px-4 py-2.5 border-b flex items-center gap-2 flex-wrap"
        style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
      >
        <div
          className="flex-1 min-w-[200px] flex items-center gap-2 px-2.5 h-8 rounded-[var(--radius-sm)] border"
          style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-default)" }}
        >
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (e.target.value) setChordFilter(null);
            }}
            placeholder={tr("搜索命令名称、分类或快捷键...", "Search action name, category, or shortcut...")}
            className="flex-1 bg-transparent border-0 text-footnote text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label={tr("清空搜索", "Clear search")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            if (recorder?.kind === "filter") {
              setRecorder(null);
              setPendingStrokes([]);
            } else {
              setRecorder({ kind: "filter" });
              setPendingStrokes([]);
            }
          }}
          className="rw-btn h-8 text-footnote px-2.5"
          style={
            recorder?.kind === "filter" || chordFilter
              ? {
                  backgroundColor: "var(--accent-primary-soft)",
                  borderColor: "var(--accent-primary)",
                  color: "var(--text-primary)",
                }
              : undefined
          }
          title={tr("按下组合键或连按两次 Shift 反查绑定命令", "Press a key combo or Double Shift to find bound actions")}
        >
          <Keyboard className="w-3.5 h-3.5" />
          <span>
            {recorder?.kind === "filter"
              ? tr("请按下要反查的按键...", "Press keys to look up...")
              : chordFilter
                ? tr(`反查：${formatChord(chordFilter)}`, `Filter: ${formatChord(chordFilter)}`)
                : tr("按按键反查", "Find by Shortcut")}
          </span>
        </button>

        {chordFilter && (
          <button
            type="button"
            onClick={() => setChordFilter(null)}
            className="rw-btn rw-btn-ghost h-8 text-caption px-2"
          >
            {tr("清除筛选", "Clear Filter")}
          </button>
        )}

        <div className="flex items-center gap-1">
          {CATEGORIES.map((cat) => {
            const active = category === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className="px-2 py-1 rounded-[var(--radius-sm)] text-caption font-medium cursor-pointer transition-colors"
                style={
                  active
                    ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                    : { color: "var(--text-muted)" }
                }
              >
                {tr(cat, CATEGORY_EN[cat])}
              </button>
            );
          })}
        </div>
      </div>

      {/* Action List */}
      <div className="flex-1 min-h-0 overflow-y-auto rw-scroll px-3 py-2 space-y-1">
        {filteredActions.map((action) => {
          const chords = bindings[action.id] ?? [];
          const customized = isCustomized(action.id);
          const itemConflicts = actionConflicts.get(action.id) ?? [];
          const isRecordingThis = recorder?.kind === "action" && recorder.actionId === action.id;
          const isHighlighted = highlightActionId === action.id;

          return (
            <div
              key={action.id}
              ref={(el) => {
                if (el) rowRefs.current.set(action.id, el);
                else rowRefs.current.delete(action.id);
              }}
              className="flex items-center justify-between gap-3 px-3 py-2 rounded-[var(--radius-sm)] border transition-colors"
              style={{
                backgroundColor: isHighlighted
                  ? "var(--accent-primary-soft)"
                  : isRecordingThis
                    ? "var(--bg-selected)"
                    : "transparent",
                borderColor: isRecordingThis
                  ? "var(--accent-primary)"
                  : itemConflicts.length > 0
                    ? "var(--status-warn)"
                    : "var(--border-subtle)",
              }}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-body-sm font-medium text-[var(--text-primary)] truncate">
                    {tr(action.title, ACTION_COPY_EN[action.id].title)}
                  </span>
                  <span
                    className="text-micro px-1.5 py-0.5 rounded-[var(--radius-xs)] shrink-0"
                    style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                  >
                    {tr(action.category, CATEGORY_EN[action.category])}
                  </span>
                  {customized && (
                    <span
                      className="text-micro px-1.5 py-0.5 rounded-[var(--radius-xs)] shrink-0"
                      style={{ backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }}
                    >
                      {tr("已自定义", "Customized")}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                  <span className="text-caption text-[var(--text-muted)] truncate">
                    {tr(action.description, ACTION_COPY_EN[action.id].description)}
                  </span>
                  {itemConflicts.map((c, idx) => {
                    const otherId = c.others[0];
                    const otherTitle = otherId
                      ? tr(KEYMAP_ACTION_MAP[otherId]?.title ?? otherId, ACTION_COPY_EN[otherId]?.title ?? otherId)
                      : "";
                    return (
                      <button
                        key={`${c.chord}-${idx}`}
                        type="button"
                        onClick={() => {
                          if (otherId) jumpToAction(otherId);
                        }}
                        className="inline-flex items-center gap-1 text-caption px-1.5 py-0.5 rounded-[var(--radius-xs)] cursor-pointer hover:underline"
                        style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
                        title={tr("点击跳转到冲突命令", "Click to jump to conflicting action")}
                      >
                        <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                        <span>
                          {tr(
                            `与「${otherTitle}」冲突 (${formatChord(c.chord)})`,
                            `Conflicts with "${otherTitle}" (${formatChord(c.chord)})`
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Shortcut pills + record / clear / reset controls */}
              <div className="flex items-center gap-1.5 shrink-0">
                {isRecordingThis ? (
                  <div
                    className="px-2.5 py-1 rounded-[var(--radius-sm)] border text-caption font-mono-code"
                    style={{
                      backgroundColor: "var(--bg-inset)",
                      borderColor: "var(--accent-primary)",
                      color: "var(--accent-primary)",
                    }}
                  >
                    {pendingStrokes.length > 0
                      ? tr(
                          `${formatChord(pendingStrokes[0])} … (再按第二键或 Enter)`,
                          `${formatChord(pendingStrokes[0])} … (press 2nd key or Enter)`
                        )
                      : tr(
                          "按下快捷键或双击 Shift · Esc 取消 · Backspace 清空",
                          "Press shortcut or Double Shift · Esc cancel · Backspace clear"
                        )}
                  </div>
                ) : (
                  <>
                    {chords.length > 0 ? (
                      chords.map((chord) => (
                        <button
                          key={chord}
                          type="button"
                          onClick={() => {
                            setRecorder({ kind: "action", actionId: action.id, mode: "replace" });
                            setPendingStrokes([]);
                          }}
                          className="text-caption font-mono-code px-2 py-0.5 rounded-[var(--radius-xs)] border cursor-pointer hover:border-[var(--accent-primary)] transition-colors"
                          style={{
                            backgroundColor: "var(--bg-inset)",
                            borderColor: "var(--border-default)",
                            color: "var(--text-primary)",
                          }}
                          title={tr("点击重新录制此快捷键", "Click to re-record shortcut")}
                        >
                          {formatChord(chord)}
                        </button>
                      ))
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setRecorder({ kind: "action", actionId: action.id, mode: "replace" });
                          setPendingStrokes([]);
                        }}
                        className="text-caption px-2 py-0.5 rounded-[var(--radius-xs)] border cursor-pointer hover:border-[var(--accent-primary)] transition-colors"
                        style={{
                          backgroundColor: "transparent",
                          borderColor: "var(--border-subtle)",
                          color: "var(--text-muted)",
                        }}
                      >
                        {tr("未绑定", "Unbound")}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        setRecorder({
                          kind: "action",
                          actionId: action.id,
                          mode: chords.length > 0 ? "add" : "replace",
                        });
                        setPendingStrokes([]);
                      }}
                      className="rw-btn rw-btn-ghost text-caption px-1.5 py-0.5"
                      title={chords.length > 0 ? tr("添加备选快捷键", "Add alternate shortcut") : tr("录制快捷键", "Record shortcut")}
                    >
                      +
                    </button>

                    {chords.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setOverride(action.id, [])}
                        className="rw-btn rw-btn-ghost p-1"
                        title={tr("清空绑定", "Clear shortcut")}
                        aria-label={tr(
                          `清空 ${action.title} 的快捷键`,
                          `Clear shortcut for ${ACTION_COPY_EN[action.id].title}`
                        )}
                      >
                        <Trash2 className="w-3 h-3 text-[var(--text-muted)]" />
                      </button>
                    )}

                    {customized && (
                      <button
                        type="button"
                        onClick={() => resetAction(action.id)}
                        className="rw-btn rw-btn-ghost p-1"
                        title={tr("恢复方案默认值", "Restore preset default")}
                        aria-label={tr(
                          `重置 ${action.title} 为默认快捷键`,
                          `Reset ${ACTION_COPY_EN[action.id].title} to default`
                        )}
                      >
                        <RotateCcw className="w-3 h-3 text-[var(--accent-primary)]" />
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          );
        })}

        {filteredActions.length === 0 && (
          <div className="py-12 text-center text-body-sm text-[var(--text-muted)]">
            {tr("没有找到匹配的快捷键命令", "No matching actions found")}
          </div>
        )}
      </div>

      {/* Footer */}
      <div
        className="shrink-0 flex items-center justify-between px-4 py-2 border-t text-caption text-[var(--text-muted)]"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <span>
          {tr(
            `共 ${filteredActions.length} / ${KEYMAP_ACTIONS.length} 条命令${overrideCount > 0 ? ` · ${overrideCount} 项已自定义` : ""}`,
            `${filteredActions.length} / ${KEYMAP_ACTIONS.length} commands${overrideCount > 0 ? ` · ${overrideCount} customized` : ""}`
          )}
        </span>
        <span className="font-mono-code">
          {tr("点击按键胶囊即可重录 · Esc 关闭", "Click any key pill to rebind · Esc to close")}
        </span>
      </div>
    </dialog>
  );
}
