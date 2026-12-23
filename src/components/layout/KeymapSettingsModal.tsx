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
} from "@/lib/keymap";

type RecorderTarget =
  | { kind: "action"; actionId: KeymapActionId; mode: "replace" | "add" }
  | { kind: "filter" }
  | null;

const CATEGORIES: ("全部" | KeymapCategory)[] = ["全部", "工作台", "导航与搜索", "编辑与差异"];

function formatImportFormatLabel(format: KeymapImportResult["format"]): string {
  if (format === "idea-xml") return "IntelliJ IDEA XML";
  if (format === "vscode-json") return "VS Code keybindings.json";
  if (format === "riffwave-json") return "RiffWave JSON";
  return "未知格式";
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
      return (
        action.title.toLowerCase().includes(q) ||
        action.description.toLowerCase().includes(q) ||
        action.category.toLowerCase().includes(q) ||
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
      aria-label="快捷键与键位方案设置"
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
              快捷键与键位方案
            </h2>
            <p className="text-caption text-[var(--text-muted)] m-0">
              默认 IntelliJ IDEA 键位，支持按键录制、冲突检测及 IDEA XML / VS Code JSON 导入
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => void handleCopyExport()}
            className="rw-btn text-footnote py-1 px-2.5"
            title="复制当前键位配置 JSON"
          >
            {copiedJson ? <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" /> : <Download className="w-3.5 h-3.5" />}
            <span>{copiedJson ? "已复制 JSON" : "复制 JSON"}</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadExport}
            className="rw-btn text-footnote py-1 px-2.5"
            title="导出为 JSON 文件"
          >
            导出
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
            导入
          </button>
          <button
            type="button"
            onClick={closeKeymapModal}
            className="rw-btn rw-btn-ghost p-1.5"
            aria-label="关闭快捷键设置"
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
          <span className="text-caption font-medium text-[var(--text-muted)] mr-1">方案：</span>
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
                title={preset.description}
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
                  <span className="ml-1 text-micro text-[var(--text-muted)]">(默认)</span>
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
              <span>{conflicts.length} 处冲突</span>
            </button>
          ) : (
            <span
              className="rw-badge"
              style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
            >
              无冲突
            </span>
          )}

          {overrideCount > 0 && (
            <button
              type="button"
              onClick={resetAll}
              className="rw-btn rw-btn-ghost text-caption py-1 px-2"
              title="清除全部自定义覆盖，恢复当前方案默认键位"
            >
              <RotateCcw className="w-3 h-3" />
              重置全部 ({overrideCount})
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
              粘贴或选择文件导入（自动识别 RiffWave JSON / IDEA XML / VS Code keybindings.json）
            </div>
            <div className="flex items-center gap-2">
              <select
                value={importMode}
                onChange={(e) => setImportMode(e.target.value as "merge" | "replace")}
                className="rw-input text-footnote py-1 px-2"
                aria-label="导入合并方式"
              >
                <option value="merge">合并到当前覆盖</option>
                <option value="replace">替换全部覆盖</option>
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
                选择文件
              </button>
            </div>
          </div>

          <textarea
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            rows={4}
            placeholder='粘贴 IDEA keymap XML（<keymap parent="$default">...）、VS Code keybindings.json 或 RiffWave JSON...'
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
                    ? `已导入 ${formatImportFormatLabel(importFeedback.format)}：应用 ${importFeedback.appliedCount} 项` +
                      (importFeedback.skippedItems.length > 0
                        ? `，跳过 ${importFeedback.skippedItems.length} 项未映射或不支持的条目`
                        : "")
                    : importFeedback.error || "导入失败"}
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
                收起
              </button>
              <button
                type="button"
                onClick={() => handleRunImport(importText)}
                disabled={!importText.trim()}
                className="rw-btn rw-btn-primary text-footnote py-1 px-3"
              >
                解析并应用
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
            placeholder="搜索命令名称、分类或快捷键..."
            className="flex-1 bg-transparent border-0 text-footnote text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label="清空搜索"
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
          title="按下组合键或连按两次 Shift 反查绑定命令"
        >
          <Keyboard className="w-3.5 h-3.5" />
          <span>
            {recorder?.kind === "filter"
              ? "请按下要反查的按键..."
              : chordFilter
                ? `反查：${formatChord(chordFilter)}`
                : "按按键反查"}
          </span>
        </button>

        {chordFilter && (
          <button
            type="button"
            onClick={() => setChordFilter(null)}
            className="rw-btn rw-btn-ghost h-8 text-caption px-2"
          >
            清除筛选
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
                {cat}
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
                    {action.title}
                  </span>
                  <span
                    className="text-micro px-1.5 py-0.5 rounded-[var(--radius-xs)] shrink-0"
                    style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                  >
                    {action.category}
                  </span>
                  {customized && (
                    <span
                      className="text-micro px-1.5 py-0.5 rounded-[var(--radius-xs)] shrink-0"
                      style={{ backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }}
                    >
                      已自定义
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                  <span className="text-caption text-[var(--text-muted)] truncate">
                    {action.description}
                  </span>
                  {itemConflicts.map((c, idx) => (
                    <button
                      key={`${c.chord}-${idx}`}
                      type="button"
                      onClick={() => {
                        const target = c.others[0];
                        if (target) jumpToAction(target);
                      }}
                      className="inline-flex items-center gap-1 text-caption px-1.5 py-0.5 rounded-[var(--radius-xs)] cursor-pointer hover:underline"
                      style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
                      title="点击跳转到冲突命令"
                    >
                      <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                      <span>
                        与「{KEYMAP_ACTION_MAP[c.others[0]]?.title ?? c.others[0]}」冲突 ({formatChord(c.chord)})
                      </span>
                    </button>
                  ))}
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
                      ? `${formatChord(pendingStrokes[0])} … (再按第二键或 Enter)`
                      : "按下快捷键或双击 Shift · Esc 取消 · Backspace 清空"}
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
                          title="点击重新录制此快捷键"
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
                        未绑定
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
                      title={chords.length > 0 ? "添加备选快捷键" : "录制快捷键"}
                    >
                      +
                    </button>

                    {chords.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setOverride(action.id, [])}
                        className="rw-btn rw-btn-ghost p-1"
                        title="清空绑定"
                        aria-label={`清空 ${action.title} 的快捷键`}
                      >
                        <Trash2 className="w-3 h-3 text-[var(--text-muted)]" />
                      </button>
                    )}

                    {customized && (
                      <button
                        type="button"
                        onClick={() => resetAction(action.id)}
                        className="rw-btn rw-btn-ghost p-1"
                        title="恢复方案默认值"
                        aria-label={`重置 ${action.title} 为默认快捷键`}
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
            没有找到匹配的快捷键命令
          </div>
        )}
      </div>

      {/* Footer */}
      <div
        className="shrink-0 flex items-center justify-between px-4 py-2 border-t text-caption text-[var(--text-muted)]"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <span>
          共 {filteredActions.length} / {KEYMAP_ACTIONS.length} 条命令
          {overrideCount > 0 ? ` · ${overrideCount} 项已自定义` : ""}
        </span>
        <span className="font-mono-code">点击按键胶囊即可重录 · Esc 关闭</span>
      </div>
    </dialog>
  );
}
