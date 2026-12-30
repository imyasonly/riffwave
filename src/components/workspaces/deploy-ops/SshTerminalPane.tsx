import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  ArrowDown,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FolderSync,
  History,
  Play,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Terminal,
  TerminalSquare,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { buildXtermTheme, resolveComputedMonoFont } from "@/lib/theme-colors";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { HostProfileDto, QuickCommandDto, SshShellSessionDto } from "@/types/riffwave";
import {
  filterCommandHistory,
  formatCommandPreview,
  loadCommandHistory,
  pushCommandHistory,
  removeCommandHistoryItem,
  saveCommandHistory,
} from "./commandHistory";

export interface SshTerminalPaneHandle {
  syncCd: (path: string, force?: boolean) => Promise<boolean>;
  getActiveCwd: () => string | null;
  hasLiveShell: () => boolean;
}

interface SshTerminalPaneProps {
  host: HostProfileDto;
  validHostIds?: string[];
  isTauri: boolean;
  quickCommands: QuickCommandDto[];
  onSaveQuickCommand: (item: QuickCommandDto) => Promise<void>;
  onDeleteQuickCommand: (id: string) => Promise<void>;
  onSyncCwdToSftp: (cwd: string) => void;
  onCwdDetected?: (cwd: string) => void;
  onSendExcerptToAi: (excerpt: string) => Promise<void>;
  onMaybeHostKeyError: (err: unknown, retry: () => Promise<void>) => boolean;
}

interface ShellTabState extends SshShellSessionDto {
  exited: boolean;
  exitCode: number | null;
  cwd: string | null;
}

export const SshTerminalPane = forwardRef<SshTerminalPaneHandle, SshTerminalPaneProps>(function SshTerminalPane({
  host,
  validHostIds,
  isTauri,
  quickCommands,
  onSaveQuickCommand,
  onDeleteQuickCommand,
  onSyncCwdToSftp,
  onCwdDetected,
  onSendExcerptToAi,
  onMaybeHostKeyError,
}, ref) {
  const { tr } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;
  const { theme, themePreset, preferences, notify } = useWorkbench();
  const [tabsByHost, setTabsByHost] = useState<Record<string, ShellTabState[]>>({});
  const [activeTabIdByHost, setActiveTabIdByHost] = useState<Record<string, string>>({});
  const tabsByHostRef = useRef<Record<string, ShellTabState[]>>({});
  tabsByHostRef.current = tabsByHost;
  const hostIdRef = useRef(host.id);
  hostIdRef.current = host.id;
  const tabs = useMemo(() => tabsByHost[host.id] ?? [], [tabsByHost, host.id]);
  const activeTabId = activeTabIdByHost[host.id] ?? "";
  const setTabsForHost = (targetHostId: string, updater: (prev: ShellTabState[]) => ShellTabState[]) => {
    setTabsByHost((prev) => ({
      ...prev,
      [targetHostId]: updater(prev[targetHostId] ?? []),
    }));
  };
  const setActiveTabId = (nextId: string) => {
    const hid = hostIdRef.current;
    setActiveTabIdByHost((prev) => ({ ...prev, [hid]: nextId }));
  };
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [scrolledUp, setScrolledUp] = useState(false);
  const [pendingPaste, setPendingPaste] = useState("");

  // Bottom command bar + upward Quick Commands & History popovers
  const [cmdBarVisible, setCmdBarVisible] = useState(true);
  const [cmdInput, setCmdInput] = useState("");
  const [sendToAll, setSendToAll] = useState(false);
  const [cmdHistory, setCmdHistory] = useState<string[]>(() => loadCommandHistory());
  const [historyCursor, setHistoryCursor] = useState(-1);
  const historyDraftRef = useRef("");

  const [quickOpen, setQuickOpen] = useState(false);
  const [qcCreateOpen, setQcCreateOpen] = useState(false);
  const [qcName, setQcName] = useState("");
  const [qcCmd, setQcCmd] = useState("");
  const [qcGroup, setQcGroup] = useState("");
  const [qcEnter, setQcEnter] = useState(true);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historySearch, setHistorySearch] = useState("");
  const [historySelectedIdx, setHistorySelectedIdx] = useState(0);

  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const cmdBarRef = useRef<HTMLDivElement>(null);
  const cmdInputRef = useRef<HTMLInputElement>(null);
  const historySearchRef = useRef<HTMLInputElement>(null);
  const historyListRef = useRef<HTMLDivElement>(null);
  const rafFitRef = useRef<number | null>(null);
  const activeTabRef = useRef<ShellTabState | null>(null);
  const onCwdDetectedRef = useRef(onCwdDetected);
  onCwdDetectedRef.current = onCwdDetected;

  const activeTab = tabs.find((t) => t.sessionId === activeTabId) ?? tabs[0] ?? null;
  activeTabRef.current = activeTab;
  const liveTabs = useMemo(() => tabs.filter((t) => !t.exited), [tabs]);

  useImperativeHandle(
    ref,
    () => ({
      syncCd: async (path: string, force = false) => {
        const cur = activeTabRef.current;
        if (!isTauri || !cur || cur.exited) return false;
        try {
          return await riffwaveApi.opsShellSyncCd(cur.sessionId, path, force);
        } catch {
          return false;
        }
      },
      getActiveCwd: () => activeTabRef.current?.cwd ?? null,
      hasLiveShell: () => Boolean(activeTabRef.current && !activeTabRef.current.exited),
    }),
    [isTauri]
  );

  // When switching between open shell tabs on the same host, sync SFTP to that tab's CWD immediately.
  useEffect(() => {
    if (activeTab?.cwd) {
      onCwdDetectedRef.current?.(activeTab.cwd);
    }
  }, [activeTab?.sessionId, activeTab?.cwd]);

  const filteredHistory = useMemo(
    () => filterCommandHistory(cmdHistory, historySearch),
    [cmdHistory, historySearch]
  );

  const groupedQuickCommands = useMemo(() => {
    const map = new Map<string, QuickCommandDto[]>();
    for (const qc of quickCommands) {
      const g = qc.group?.trim() || "__ungrouped__";
      const list = map.get(g) ?? [];
      list.push(qc);
      map.set(g, list);
    }
    return Array.from(map.entries());
  }, [quickCommands]);

  const recordHistory = (raw: string) => {
    setCmdHistory((prev) => {
      const next = pushCommandHistory(prev, raw);
      saveCommandHistory(next);
      return next;
    });
  };

  const scheduleFit = () => {
    const el = hostRef.current;
    const fit = fitRef.current;
    const term = termRef.current;
    if (!el || !fit || !term) return;
    if (rafFitRef.current !== null) cancelAnimationFrame(rafFitRef.current);
    rafFitRef.current = requestAnimationFrame(() => {
      rafFitRef.current = null;
      if (el.clientWidth < 24 || el.clientHeight < 24) return;
      try {
        fit.fit();
        const cur = activeTabRef.current;
        if (isTauri && cur && !cur.exited) {
          void riffwaveApi.opsShellResize(cur.sessionId, term.cols, term.rows);
        }
      } catch {
        // ignore transient layout errors
      }
    });
  };

  const openNewShell = async () => {
    if (!isTauri || connecting) return;
    const targetHostId = host.id;
    setConnecting(true);
    setConnectError(null);
    const cols = termRef.current?.cols ?? 100;
    const rows = termRef.current?.rows ?? 28;
    try {
      const sess = await riffwaveApi.opsShellOpen(targetHostId, cols, rows);
      const next: ShellTabState = { ...sess, exited: false, exitCode: null, cwd: null };
      setTabsForHost(targetHostId, (prev) => [...prev, next]);
      setActiveTabIdByHost((prev) => ({ ...prev, [targetHostId]: sess.sessionId }));
    } catch (err) {
      if (onMaybeHostKeyError(err, openNewShell)) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      setConnectError(msg);
      notify("warn", tr("打开 SSH 交互终端失败", "Failed to open SSH terminal"), msg);
    } finally {
      setConnecting(false);
    }
  };

  const closeShellTab = (sessionId: string) => {
    const targetHostId = host.id;
    if (isTauri) {
      void riffwaveApi.opsShellClose(sessionId);
    }
    setTabsByHost((prev) => {
      const curList = prev[targetHostId] ?? [];
      const next = curList.filter((t) => t.sessionId !== sessionId);
      setActiveTabIdByHost((curMap) => ({
        ...curMap,
        [targetHostId]:
          curMap[targetHostId] === sessionId ? (next[next.length - 1]?.sessionId ?? "") : (curMap[targetHostId] ?? ""),
      }));
      return { ...prev, [targetHostId]: next };
    });
  };

  // Mount xterm for the active SSH shell tab with race-free attach replay.
  useEffect(() => {
    const el = hostRef.current;
    const sessionId = activeTab?.sessionId;
    const tabHostId = host.id;
    if (!el || !sessionId) return;

    const term = new XTerm({
      fontFamily: resolveComputedMonoFont(),
      fontSize: preferences.codeFontSize,
      lineHeight: Math.min(1.5, Math.max(1.15, preferences.codeLineHeight - 0.25)),
      fontWeight: String(preferences.codeFontWeight) as "300" | "400" | "500",
      cursorBlink: true,
      cursorStyle: "bar",
      cursorInactiveStyle: "outline",
      scrollback: 15000,
      convertEol: false,
      allowProposedApi: true,
      theme: buildXtermTheme(theme, themePreset),
    });

    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(new WebLinksAddon());
    term.open(el);

    termRef.current = term;
    fitRef.current = fitAddon;
    searchRef.current = searchAddon;

    let aboveBottom = false;
    const scrollDisp = term.onScroll(() => {
      const buf = term.buffer.active;
      const above = buf.baseY > buf.viewportY;
      if (above !== aboveBottom) {
        aboveBottom = above;
        setScrolledUp(above);
      }
    });

    const copySelection = async () => {
      const text = term.getSelection();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        term.clearSelection();
      } catch {
        notify("warn", trRef.current("复制失败，请检查剪贴板权限", "Copy failed — check clipboard permissions"));
      }
    };

    const pasteText = (text: string) => {
      if (!text || !isTauri || activeTabRef.current?.exited) return;
      if (/[\x00-\x08\x0a-\x1f\x7f]/.test(text)) {
        setPendingPaste(text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ""));
      } else {
        term.paste(text);
      }
    };

    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      pasteText(e.clipboardData?.getData("text/plain") ?? "");
    };
    el.addEventListener("paste", onPaste, true);

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      const ctrl = ev.ctrlKey || ev.metaKey;
      const key = ev.key.toLowerCase();
      if (ctrl && key === "f") {
        ev.preventDefault();
        ev.stopPropagation();
        setFindOpen(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
        return false;
      }
      if (ctrl && key === "c" && (ev.shiftKey || term.hasSelection())) {
        ev.preventDefault();
        void copySelection();
        return false;
      }
      if (ctrl && key === "v") {
        ev.preventDefault();
        void navigator.clipboard.readText().then(pasteText).catch(() => {});
        return false;
      }
      if (ctrl && !ev.shiftKey && key === "l") {
        ev.preventDefault();
        term.clear();
        void riffwaveApi.opsShellClear(sessionId);
        void riffwaveApi.opsShellWrite(sessionId, "\x0c");
        return false;
      }
      return true;
    });

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      if (term.hasSelection()) void copySelection();
      else void navigator.clipboard.readText().then(pasteText).catch(() => {});
    };
    el.addEventListener("contextmenu", onContextMenu);

    const dataDisp = term.onData((data) => {
      if (isTauri && !activeTabRef.current?.exited) {
        void riffwaveApi.opsShellWrite(sessionId, data);
      }
    });

    const resizeDisp = term.onResize(({ cols, rows }) => {
      if (isTauri && !activeTabRef.current?.exited) {
        void riffwaveApi.opsShellResize(sessionId, cols, rows);
      }
    });

    let mounted = true;
    let attached = false;
    let unOut: (() => void) | null = null;
    let unCwd: (() => void) | null = null;
    let unExit: (() => void) | null = null;
    const pendingOut: Array<{ seq: number; data: string }> = [];

    if (isTauri) {
      void (async () => {
        const [f1, f2, f3] = await Promise.all([
          listen<{ sessionId: string; data: string; seq: number }>(
            "riffwave:ops-shell-output",
            (ev) => {
              if (!mounted || ev.payload.sessionId !== sessionId) return;
              if (!attached) {
                pendingOut.push({ seq: ev.payload.seq, data: ev.payload.data });
                return;
              }
              term.write(ev.payload.data);
            }
          ),
          listen<{ sessionId: string; hostId: string; cwd: string }>(
            "riffwave:ops-shell-cwd",
            (ev) => {
              if (!mounted || ev.payload.sessionId !== sessionId) return;
              setTabsForHost(tabHostId, (prev) =>
                prev.map((t) =>
                  t.sessionId === sessionId ? { ...t, cwd: ev.payload.cwd } : t
                )
              );
              onCwdDetectedRef.current?.(ev.payload.cwd);
            }
          ),
          listen<{ sessionId: string; exitCode: number | null }>(
            "riffwave:ops-shell-exit",
            (ev) => {
              if (!mounted || ev.payload.sessionId !== sessionId) return;
              const exitSuffix =
                ev.payload.exitCode !== null
                  ? trRef.current(`，退出码 ${ev.payload.exitCode}`, `, exit code ${ev.payload.exitCode}`)
                  : "";
              term.writeln(
                `\r\n\x1b[90m[${trRef.current("SSH 会话已结束", "SSH session ended")}${exitSuffix}]\x1b[0m`
              );
              setTabsForHost(tabHostId, (prev) =>
                prev.map((t) =>
                  t.sessionId === sessionId
                    ? { ...t, exited: true, exitCode: ev.payload.exitCode }
                    : t
                )
              );
            }
          ),
        ]);

        if (!mounted) {
          f1();
          f2();
          f3();
          return;
        }
        unOut = f1;
        unCwd = f2;
        unExit = f3;

        try {
          const snap = await riffwaveApi.opsShellAttach(sessionId);
          if (!mounted) return;
          if (snap.backlog) term.write(snap.backlog);
          for (const p of pendingOut) {
            if (p.seq > snap.seq) term.write(p.data);
          }
          pendingOut.length = 0;
          attached = true;
          if (snap.cwd) {
            setTabsForHost(tabHostId, (prev) =>
              prev.map((t) => (t.sessionId === sessionId ? { ...t, cwd: snap.cwd } : t))
            );
            onCwdDetectedRef.current?.(snap.cwd);
          }
          if (snap.exited) {
            setTabsForHost(tabHostId, (prev) =>
              prev.map((t) =>
                t.sessionId === sessionId ? { ...t, exited: true, exitCode: snap.exitCode } : t
              )
            );
          }
        } catch {
          attached = true;
        }
      })();
    }

    const ro = new ResizeObserver(() => scheduleFit());
    ro.observe(el);
    scheduleFit();
    requestAnimationFrame(() => term.focus());

    return () => {
      mounted = false;
      if (rafFitRef.current !== null) cancelAnimationFrame(rafFitRef.current);
      ro.disconnect();
      el.removeEventListener("paste", onPaste, true);
      el.removeEventListener("contextmenu", onContextMenu);
      scrollDisp.dispose();
      dataDisp.dispose();
      resizeDisp.dispose();
      unOut?.();
      unCwd?.();
      unExit?.();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab?.sessionId, isTauri]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = buildXtermTheme(theme, themePreset);
    const onThemeApplied = (ev: Event) => {
      if (!termRef.current) return;
      const detail = (ev as CustomEvent<{ mode?: "dark" | "light"; preset?: typeof themePreset }>).detail;
      termRef.current.options.theme = buildXtermTheme(detail?.mode ?? theme, detail?.preset ?? themePreset);
    };
    window.addEventListener("riffwave:theme-applied", onThemeApplied);
    return () => window.removeEventListener("riffwave:theme-applied", onThemeApplied);
  }, [theme, themePreset]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = resolveComputedMonoFont();
    term.options.fontSize = preferences.codeFontSize;
    term.options.fontWeight = String(preferences.codeFontWeight) as "300" | "400" | "500";
    scheduleFit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preferences.codeFont, preferences.cjkFont, preferences.codeFontSize, preferences.codeFontWeight]);

  // Reset transient UI state when switching hosts while preserving open SSH shell tabs per host
  useEffect(() => {
    setConnectError(null);
    setFindOpen(false);
    setPendingPaste("");
    setQuickOpen(false);
    setHistoryOpen(false);
    setSendToAll(false);
  }, [host.id]);

  // Close & prune cached SSH shell sessions belonging to deleted hosts
  useEffect(() => {
    if (!validHostIds) return;
    const validSet = new Set(validHostIds);
    const current = tabsByHostRef.current;
    const removedHostIds = Object.keys(current).filter((hid) => !validSet.has(hid));
    if (removedHostIds.length === 0) return;
    if (isTauri) {
      for (const hid of removedHostIds) {
        for (const tab of current[hid] ?? []) {
          if (!tab.exited) void riffwaveApi.opsShellClose(tab.sessionId);
        }
      }
    }
    setTabsByHost((prev) => {
      const next = { ...prev };
      for (const hid of removedHostIds) delete next[hid];
      return next;
    });
    setActiveTabIdByHost((prev) => {
      const next = { ...prev };
      for (const hid of removedHostIds) delete next[hid];
      return next;
    });
  }, [validHostIds, isTauri]);

  // Close all remaining SSH PTY sessions on unmount
  useEffect(() => {
    return () => {
      if (!isTauri) return;
      for (const list of Object.values(tabsByHostRef.current)) {
        for (const tab of list) {
          if (!tab.exited) void riffwaveApi.opsShellClose(tab.sessionId);
        }
      }
    };
  }, [isTauri]);

  // Keep bottom command bar popovers mutually exclusive & dismiss on outside click
  useEffect(() => {
    if (!quickOpen && !historyOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (cmdBarRef.current && !cmdBarRef.current.contains(e.target as Node)) {
        setQuickOpen(false);
        setHistoryOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setQuickOpen(false);
        setHistoryOpen(false);
        cmdInputRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [quickOpen, historyOpen]);

  // Auto-scroll history list to newest (bottom) right above search box 
  useEffect(() => {
    if (!historyOpen) return;
    setHistorySelectedIdx(Math.max(0, filteredHistory.length - 1));
    requestAnimationFrame(() => {
      if (historyListRef.current) {
        historyListRef.current.scrollTop = historyListRef.current.scrollHeight;
      }
    });
  }, [historyOpen, filteredHistory.length]);

  useEffect(() => {
    if (historyOpen) {
      requestAnimationFrame(() => historySearchRef.current?.focus());
    }
  }, [historyOpen]);

  useEffect(() => {
    if (liveTabs.length <= 1 && sendToAll) {
      setSendToAll(false);
    }
  }, [liveTabs.length, sendToAll]);

  const dispatchCommand = (rawCommand: string, sendEnter: boolean, broadcast = sendToAll) => {
    const targets = broadcast && liveTabs.length > 1 ? liveTabs : activeTab && !activeTab.exited ? [activeTab] : [];
    if (targets.length === 0) {
      notify("info", tr("请先打开一个活跃的 SSH 终端标签", "Open an active SSH terminal tab first"));
      return false;
    }
    const payload = sendEnter ? `${rawCommand}\r` : rawCommand;
    for (const target of targets) {
      void riffwaveApi.opsShellWrite(target.sessionId, payload);
    }
    if (sendEnter && rawCommand.trim()) {
      recordHistory(rawCommand);
    }
    termRef.current?.focus();
    return true;
  };

  const handleSubmitCommandBar = () => {
    const cmd = cmdInput;
    if (!cmd.trim()) {
      if (activeTab && !activeTab.exited) {
        void riffwaveApi.opsShellWrite(activeTab.sessionId, "\r");
        termRef.current?.focus();
      }
      return;
    }
    if (dispatchCommand(cmd, true, sendToAll)) {
      setCmdInput("");
      setHistoryCursor(-1);
      historyDraftRef.current = "";
    }
  };

  const sendQuickCommand = (qc: QuickCommandDto) => {
    if (qc.sendEnter) {
      dispatchCommand(qc.command, true, sendToAll);
      setQuickOpen(false);
    } else {
      setCmdInput(qc.command);
      setQuickOpen(false);
      requestAnimationFrame(() => cmdInputRef.current?.focus());
    }
  };

  const handleSendToAi = () => {
    const term = termRef.current;
    if (!term) return;
    const sel = term.getSelection().trim();
    let excerpt = sel;
    if (!excerpt) {
      const buf = term.buffer.active;
      const start = Math.max(0, buf.length - 60);
      const lines: string[] = [];
      for (let i = start; i < buf.length; i++) {
        const l = buf.getLine(i);
        if (l) lines.push(l.translateToString(true));
      }
      excerpt = lines.join("\n").trim();
    }
    if (!excerpt) {
      notify("warn", tr("终端暂无可回传的输出内容", "No terminal output to send"));
      return;
    }
    void onSendExcerptToAi(excerpt);
  };

  const handleCreateQuickCmd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!qcName.trim() || !qcCmd.trim()) return;
    await onSaveQuickCommand({
      id: `qc-${Date.now()}`,
      name: qcName.trim(),
      command: qcCmd.trim(),
      group: qcGroup.trim(),
      sendEnter: qcEnter,
    });
    setQcName("");
    setQcCmd("");
    setQcGroup("");
    setQcCreateOpen(false);
  };

  const handleClearHistory = () => {
    setCmdHistory([]);
    saveCommandHistory([]);
    setHistoryCursor(-1);
    setHistorySelectedIdx(0);
  };

  const handleDeleteHistory = (cmd: string) => {
    setCmdHistory((prev) => {
      const next = removeCommandHistoryItem(prev, cmd);
      saveCommandHistory(next);
      return next;
    });
  };

  return (
    <div className="flex flex-col min-h-0 min-w-0 h-full" style={{ backgroundColor: "var(--bg-canvas)" }}>
      {/* SSH Shell Tab Bar */}
      <div
        className="px-2.5 py-1.5 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1 min-w-0 overflow-x-auto rw-scroll-x">
          {tabs.map((t) => {
            const active = t.sessionId === activeTab?.sessionId;
            return (
              <div
                key={t.sessionId}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-xs)] border text-caption shrink-0"
                style={{
                  backgroundColor: active ? "var(--bg-selected)" : "transparent",
                  borderColor: active ? "var(--border-default)" : "transparent",
                  color: active ? "var(--text-primary)" : "var(--text-muted)",
                }}
              >
                <button
                  type="button"
                  onClick={() => setActiveTabId(t.sessionId)}
                  className="inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <span
                    className="w-1.5 h-1.5 rounded-full"
                    style={{ backgroundColor: t.exited ? "var(--text-muted)" : "var(--status-ok)" }}
                  />
                  <span className="font-mono-code">{t.title}</span>
                </button>
                <button
                  type="button"
                  onClick={() => closeShellTab(t.sessionId)}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  aria-label={tr(`关闭终端 ${t.title}`, `Close terminal ${t.title}`)}
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}

          <button
            type="button"
            disabled={!isTauri || connecting}
            onClick={() => void openNewShell()}
            className="rw-btn py-1 px-2 text-caption shrink-0"
            title={tr("新建交互式 SSH PTY 终端", "New SSH PTY terminal")}
          >
            <Plus className="w-3 h-3" />
            <span>{connecting ? tr("连接中...", "Connecting...") : tr("新建终端", "New Tab")}</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {activeTab?.cwd && (
            <button
              type="button"
              onClick={() => onSyncCwdToSftp(activeTab.cwd!)}
              className="rw-btn py-0.5 px-2 text-caption font-mono-code max-w-[160px]"
              title={tr(`当前终端目录 ${activeTab.cwd}，点击同步至 SFTP 文件面板`, `CWD ${activeTab.cwd} — click to sync SFTP`)}
            >
              <FolderSync className="w-3 h-3 text-[var(--accent-cyan)] shrink-0" />
              <span className="truncate">{activeTab.cwd}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setCmdBarVisible((v) => !v)}
            className="rw-btn rw-btn-ghost p-1"
            style={cmdBarVisible ? { color: "var(--accent-primary)" } : undefined}
            title={tr("显示/隐藏底部命令栏", "Toggle command bar")}
            aria-label={tr("显示/隐藏底部命令栏", "Toggle command bar")}
          >
            <TerminalSquare className="w-3.5 h-3.5" />
          </button>
          {activeTab && (
            <>
              <button
                type="button"
                onClick={() => {
                  setFindOpen((v) => !v);
                  requestAnimationFrame(() => findInputRef.current?.focus());
                }}
                className="rw-btn rw-btn-ghost p-1"
                title={tr("搜索终端输出 (Ctrl+F)", "Find in terminal (Ctrl+F)")}
                aria-label={tr("搜索终端输出", "Find in terminal")}
              >
                <Search className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={handleSendToAi}
                className="rw-btn py-0.5 px-2 text-caption"
                title={tr("将选区或最近输出发送至 AI Studio 诊断", "Send selection or recent output to AI Studio")}
              >
                <Sparkles className="w-3 h-3 text-[var(--accent-primary)]" />
                <span className="hidden xl:inline">{tr("AI 诊断", "Ask AI")}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Terminal Find Bar */}
      {findOpen && activeTab && (
        <div
          className="px-3 py-1.5 border-b flex items-center gap-1.5 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            onChange={(e) => {
              const q = e.target.value;
              setFindQuery(q);
              if (q) searchRef.current?.findNext(q, { incremental: true });
              else searchRef.current?.clearDecorations();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setFindOpen(false);
                searchRef.current?.clearDecorations();
                termRef.current?.focus();
              } else if (e.key === "Enter" && !isImeComposing(e) && findQuery) {
                if (e.shiftKey) searchRef.current?.findPrevious(findQuery);
                else searchRef.current?.findNext(findQuery);
              }
            }}
            placeholder={tr("在终端缓冲中搜索...", "Search terminal buffer...")}
            className="rw-input py-0.5 px-2 text-caption flex-1"
          />
          <button type="button" onClick={() => findQuery && searchRef.current?.findPrevious(findQuery)} className="rw-btn rw-btn-ghost p-1" aria-label={tr("上一个", "Previous")}>
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button type="button" onClick={() => findQuery && searchRef.current?.findNext(findQuery)} className="rw-btn rw-btn-ghost p-1" aria-label={tr("下一个", "Next")}>
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              setFindOpen(false);
              searchRef.current?.clearDecorations();
              termRef.current?.focus();
            }}
            className="rw-btn rw-btn-ghost p-1"
            aria-label={tr("关闭搜索栏", "Close search")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main xterm Canvas or Honest Empty/Connect State */}
      <div
        className="relative flex-1 min-h-0 min-w-0 overflow-hidden"
        style={{ backgroundColor: activeTab ? "var(--code-bg)" : "var(--bg-canvas)" }}
      >
        {activeTab ? (
          <>
            <div ref={hostRef} className="w-full h-full px-2 pt-1.5 pb-1" />
            {scrolledUp && !pendingPaste && (
              <button
                type="button"
                onClick={() => {
                  termRef.current?.scrollToBottom();
                  termRef.current?.focus();
                }}
                className="rw-btn absolute z-10 bottom-3 right-5 text-caption"
              >
                <ArrowDown className="w-3 h-3" />
                {tr("回到最新输出", "Scroll to bottom")}
              </button>
            )}
            {activeTab.exited && (
              <div
                className="absolute bottom-3 left-3 z-10 rounded-[var(--radius-sm)] border px-3 py-1.5 flex items-center gap-2 text-caption"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
              >
                <span className="text-[var(--text-secondary)]">{tr("连接已断开", "Disconnected")}</span>
                <button
                  type="button"
                  onClick={() => void openNewShell()}
                  className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
                >
                  <RotateCcw className="w-3 h-3" />
                  {tr("重新连接", "Reconnect")}
                </button>
              </div>
            )}
            {pendingPaste && (
              <div
                className="absolute inset-0 z-20 flex items-center justify-center p-3"
                style={{ backgroundColor: "var(--backdrop-color)" }}
                onPointerDown={(e) => {
                  if (e.target === e.currentTarget) setPendingPaste("");
                }}
              >
                <div
                  className="w-[500px] max-w-full rounded-[var(--radius-md)] border p-4 space-y-3"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
                >
                  <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                    {tr("剪贴板包含多行或控制字符，确认粘贴？", "Clipboard contains newlines or control chars. Paste?")}
                  </div>
                  <pre
                    className="max-h-28 overflow-auto rw-scroll p-2 rounded-[var(--radius-xs)] font-mono-code text-caption m-0 whitespace-pre-wrap break-all"
                    style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
                  >
                    {pendingPaste}
                  </pre>
                  <div className="flex items-center justify-end gap-2">
                    <button type="button" className="rw-btn text-footnote" onClick={() => setPendingPaste("")}>
                      {tr("取消", "Cancel")}
                    </button>
                    <button
                      type="button"
                      className="rw-btn text-footnote"
                      onClick={() => {
                        termRef.current?.paste(pendingPaste.replace(/[\r\n]+/g, " ").trimEnd());
                        setPendingPaste("");
                        termRef.current?.focus();
                      }}
                    >
                      {tr("合并为单行", "Paste as single line")}
                    </button>
                    <button
                      type="button"
                      className="rw-btn rw-btn-primary text-footnote"
                      onClick={() => {
                        termRef.current?.paste(pendingPaste);
                        setPendingPaste("");
                        termRef.current?.focus();
                      }}
                    >
                      {tr("保留换行粘贴", "Paste as-is")}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="w-full h-full flex items-center justify-center p-6">
            <div className="max-w-[400px] text-center space-y-3">
              <div
                className="w-10 h-10 rounded-[var(--radius-md)] border mx-auto flex items-center justify-center"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
              >
                <Terminal className="w-5 h-5 text-[var(--accent-primary)]" />
              </div>
              <div className="space-y-1">
                <h3 className="text-body font-semibold text-[var(--text-primary)] m-0">
                  {isTauri
                    ? tr(`连接 ${host.name} 交互式终端`, `Connect to ${host.name}`)
                    : tr("交互式 SSH PTY 终端", "Interactive SSH PTY Terminal")}
                </h3>
                <p className="text-footnote text-[var(--text-muted)] m-0 leading-relaxed">
                  {connectError
                    ? connectError
                    : isTauri
                      ? tr(
                          "完整 VT / xterm-256color 终端（支持 vim / htop / btop 全屏渲染），支持多标签并发、Ctrl+F 搜索与 OSC 7 目录联动 SFTP。",
                          "Full VT / xterm-256color terminal (vim / htop / btop) with multi-tab support, Ctrl+F search, and OSC 7 SFTP sync."
                        )
                      : tr(
                          "运行 pnpm tauri dev 启动桌面端即可直连纯 Rust russh 交互式 PTY 终端。",
                          "Run pnpm tauri dev to connect via the pure Rust russh PTY terminal."
                        )}
                </p>
              </div>
              {isTauri && (
                <button
                  type="button"
                  disabled={connecting}
                  onClick={() => void openNewShell()}
                  className="rw-btn rw-btn-primary px-4 py-1.5"
                >
                  <Terminal className="w-3.5 h-3.5" />
                  {connecting ? tr("正在建立 SSH 会话...", "Connecting SSH session...") : tr("打开交互式终端", "Open Terminal")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Command Bar + Upward Popovers */}
      {cmdBarVisible && (
        <div
          ref={cmdBarRef}
          className="relative shrink-0 border-t px-2.5 py-1.5 flex items-center gap-1.5"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          {/* Quick Commands Upward Popover */}
          {quickOpen && (
            <div
              className="absolute bottom-full left-2.5 mb-1.5 z-30 w-[420px] max-w-[calc(100%-20px)] rounded-[var(--radius-md)] border overflow-hidden rw-popover"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-default)",
                boxShadow: "var(--shadow-popover)",
              }}
            >
              <div className="px-3 py-1.5 border-b flex items-center justify-between text-caption font-semibold text-[var(--text-secondary)]" style={{ borderColor: "var(--border-subtle)" }}>
                <span className="inline-flex items-center gap-1.5">
                  <Zap className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                  {tr("快捷命令", "Quick Commands")}
                  <span className="font-mono-code tabular-nums text-micro font-normal text-[var(--text-muted)]">({quickCommands.length})</span>
                </span>
                <button
                  type="button"
                  onClick={() => setQuickOpen(false)}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  aria-label={tr("关闭快捷命令", "Close quick commands")}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="max-h-[240px] overflow-y-auto rw-scroll p-1.5 space-y-1">
                {quickCommands.length === 0 ? (
                  <div className="py-6 text-center text-caption text-[var(--text-muted)]">
                    {tr("暂无快捷命令，点击下方按钮添加。", "No quick commands yet. Add one below.")}
                  </div>
                ) : (
                  groupedQuickCommands.map(([groupName, items]) => {
                    const showHeader = groupedQuickCommands.length > 1;
                    const isCollapsed = showHeader && Boolean(collapsedGroups[groupName]);
                    const groupLabel = groupName === "__ungrouped__" ? tr("常用命令", "General") : groupName;
                    return (
                      <div key={groupName} className="space-y-0.5">
                        {showHeader && (
                          <button
                            type="button"
                            onClick={() => setCollapsedGroups((prev) => ({ ...prev, [groupName]: !prev[groupName] }))}
                            className="w-full px-2 py-1 rounded-[var(--radius-xs)] flex items-center gap-1 text-micro font-semibold text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                          >
                            {isCollapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                            <span>{groupLabel}</span>
                            <span className="font-mono-code tabular-nums font-normal">({items.length})</span>
                          </button>
                        )}
                        {!isCollapsed &&
                          items.map((qc) => (
                            <div
                              key={qc.id}
                              className="group flex items-center gap-1.5 px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)]"
                            >
                              <button
                                type="button"
                                onClick={() => sendQuickCommand(qc)}
                                className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer"
                                title={qc.command}
                              >
                                <span className="text-caption font-medium text-[var(--text-primary)] truncate max-w-[44%]">
                                  {qc.name}
                                </span>
                                <span className="text-micro font-mono-code text-[var(--text-muted)] truncate flex-1 text-right">
                                  {formatCommandPreview(qc.command)}
                                </span>
                              </button>
                              <span
                                className="px-1 py-0 rounded text-micro shrink-0"
                                style={{
                                  backgroundColor: qc.sendEnter ? "var(--accent-primary-soft)" : "var(--bg-inset)",
                                  color: qc.sendEnter ? "var(--accent-primary)" : "var(--text-muted)",
                                }}
                              >
                                {qc.sendEnter ? tr("直发", "Run") : tr("填入", "Fill")}
                              </span>
                              <button
                                type="button"
                                onClick={() => void onDeleteQuickCommand(qc.id)}
                                className="opacity-0 group-hover:opacity-100 p-0.5 text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer shrink-0"
                                aria-label={tr(`删除快捷命令 ${qc.name}`, `Delete quick command ${qc.name}`)}
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          ))}
                      </div>
                    );
                  })
                )}
              </div>

              <div className="border-t p-2" style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}>
                {qcCreateOpen ? (
                  <form onSubmit={(e) => void handleCreateQuickCmd(e)} className="space-y-1.5">
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={qcName}
                        onChange={(e) => setQcName(e.target.value)}
                        placeholder={tr("名称，如：Nginx 状态", "Name, e.g. Nginx status")}
                        className="rw-input py-1 px-2 text-caption flex-1"
                        autoFocus
                      />
                      <input
                        type="text"
                        value={qcGroup}
                        onChange={(e) => setQcGroup(e.target.value)}
                        placeholder={tr("分组（可选）", "Group (optional)")}
                        className="rw-input py-1 px-2 text-caption w-[110px]"
                      />
                    </div>
                    <input
                      type="text"
                      value={qcCmd}
                      onChange={(e) => setQcCmd(e.target.value)}
                      placeholder={tr("命令内容，如：systemctl status nginx --no-pager", "Command, e.g. systemctl status nginx --no-pager")}
                      className="rw-input py-1 px-2 text-caption font-mono-code w-full"
                    />
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <label className="inline-flex items-center gap-1.5 text-caption text-[var(--text-secondary)] cursor-pointer">
                        <input type="checkbox" checked={qcEnter} onChange={(e) => setQcEnter(e.target.checked)} />
                        {tr("点击直接执行", "Run immediately on click")}
                      </label>
                      <div className="flex items-center gap-1.5">
                        <button type="button" onClick={() => setQcCreateOpen(false)} className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption">{tr("取消", "Cancel")}</button>
                        <button type="submit" disabled={!qcName.trim() || !qcCmd.trim()} className="rw-btn rw-btn-primary py-0.5 px-2.5 text-caption">{tr("保存", "Save")}</button>
                      </div>
                    </div>
                  </form>
                ) : (
                  <button
                    type="button"
                    onClick={() => setQcCreateOpen(true)}
                    className="w-full rw-btn py-1 text-caption justify-center"
                  >
                    <Plus className="w-3 h-3" />
                    {tr("添加快捷命令", "Add Quick Command")}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Command History Upward Popover (list top, search bottom) */}
          {historyOpen && (
            <div
              className="absolute bottom-full right-2.5 mb-1.5 z-30 w-[400px] max-w-[calc(100%-20px)] rounded-[var(--radius-md)] border overflow-hidden rw-popover-right"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-default)",
                boxShadow: "var(--shadow-popover)",
              }}
            >
              <div
                ref={historyListRef}
                className="max-h-[240px] overflow-y-auto rw-scroll p-1.5 space-y-0.5"
              >
                {filteredHistory.length === 0 ? (
                  <div className="py-6 text-center text-caption text-[var(--text-muted)]">
                    {cmdHistory.length === 0 ? tr("暂无历史命令", "No command history") : tr("无匹配的历史命令", "No matching commands")}
                  </div>
                ) : (
                  filteredHistory.map((item, idx) => {
                    const selected = idx === historySelectedIdx;
                    return (
                      <div
                        key={`${item}-${idx}`}
                        onMouseEnter={() => setHistorySelectedIdx(idx)}
                        className="group flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)]"
                        style={{
                          backgroundColor: selected ? "var(--bg-selected)" : "transparent",
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setCmdInput(item);
                            setHistoryOpen(false);
                            setHistoryCursor(-1);
                            requestAnimationFrame(() => cmdInputRef.current?.focus());
                          }}
                          className="flex-1 min-w-0 text-left font-mono-code text-caption text-[var(--text-primary)] truncate cursor-pointer"
                          title={item}
                        >
                          {formatCommandPreview(item)}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            dispatchCommand(item, true, sendToAll);
                            setHistoryOpen(false);
                          }}
                          className="p-1 rounded hover:bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] cursor-pointer shrink-0"
                          title={tr("立即执行", "Run now")}
                          aria-label={tr("立即执行", "Run now")}
                        >
                          <Play className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(item);
                            notify("info", tr("已复制命令", "Copied command"));
                          }}
                          className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                          title={tr("复制命令", "Copy command")}
                          aria-label={tr("复制命令", "Copy command")}
                        >
                          <Copy className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteHistory(item)}
                          className="p-1 rounded hover:bg-[var(--status-err-soft)] text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer shrink-0"
                          title={tr("删除此历史", "Delete entry")}
                          aria-label={tr("删除此历史", "Delete entry")}
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="border-t p-1.5 flex items-center gap-1.5" style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}>
                <div className="relative flex-1 min-w-0">
                  <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    ref={historySearchRef}
                    type="text"
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setHistoryOpen(false);
                        cmdInputRef.current?.focus();
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        if (filteredHistory.length > 0) {
                          setHistorySelectedIdx((i) => (i <= 0 ? filteredHistory.length - 1 : i - 1));
                        }
                      } else if (e.key === "ArrowDown") {
                        e.preventDefault();
                        if (filteredHistory.length > 0) {
                          setHistorySelectedIdx((i) => (i >= filteredHistory.length - 1 ? 0 : i + 1));
                        }
                      } else if (e.key === "Enter" && !isImeComposing(e)) {
                        e.preventDefault();
                        const hit = filteredHistory[historySelectedIdx];
                        if (hit) {
                          dispatchCommand(hit, true, sendToAll);
                          setHistoryOpen(false);
                        }
                      }
                    }}
                    placeholder={tr("搜索历史命令...", "Search history...")}
                    className="rw-input pl-6 pr-2 py-1 text-caption font-mono-code w-full"
                  />
                </div>
                {cmdHistory.length > 0 && (
                  <button
                    type="button"
                    onClick={handleClearHistory}
                    className="rw-btn rw-btn-ghost py-1 px-2 text-caption text-[var(--text-muted)] hover:text-[var(--status-err)] shrink-0"
                  >
                    {tr("清空", "Clear")}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Bottom Bar Controls */}
          <button
            type="button"
            onClick={() => {
              setHistoryOpen(false);
              setQuickOpen((v) => !v);
            }}
            className="rw-btn py-1 px-2 text-caption shrink-0"
            style={quickOpen ? { backgroundColor: "var(--bg-selected)", borderColor: "var(--border-default)", color: "var(--text-primary)" } : undefined}
            title={tr("打开快捷命令", "Quick commands")}
          >
            <Zap className="w-3 h-3 text-[var(--accent-primary)]" />
            <span>{tr("快捷", "Snippets")}</span>
            {quickOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronUp className="w-3 h-3" />}
          </button>

          <input
            ref={cmdInputRef}
            type="text"
            value={cmdInput}
            onChange={(e) => {
              setCmdInput(e.target.value);
              setHistoryCursor(-1);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                handleSubmitCommandBar();
              } else if (e.key === "ArrowUp") {
                if (cmdHistory.length === 0) return;
                e.preventDefault();
                if (historyCursor === -1) {
                  historyDraftRef.current = cmdInput;
                  const nextIdx = cmdHistory.length - 1;
                  setHistoryCursor(nextIdx);
                  setCmdInput(cmdHistory[nextIdx]);
                } else if (historyCursor > 0) {
                  const nextIdx = historyCursor - 1;
                  setHistoryCursor(nextIdx);
                  setCmdInput(cmdHistory[nextIdx]);
                }
              } else if (e.key === "ArrowDown") {
                if (historyCursor === -1) return;
                e.preventDefault();
                if (historyCursor < cmdHistory.length - 1) {
                  const nextIdx = historyCursor + 1;
                  setHistoryCursor(nextIdx);
                  setCmdInput(cmdHistory[nextIdx]);
                } else {
                  setHistoryCursor(-1);
                  setCmdInput(historyDraftRef.current);
                }
              } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r") {
                e.preventDefault();
                setQuickOpen(false);
                setHistorySearch("");
                setHistoryOpen(true);
              }
            }}
            placeholder={tr("输入命令，回车发送（↑↓ 翻阅历史，Ctrl+R 搜索历史）...", "Type a command, Enter to send (↑↓ history, Ctrl+R search)...")}
            className="rw-input flex-1 min-w-0 py-1 px-2.5 text-footnote font-mono-code"
          />

          <button
            type="button"
            onClick={() => {
              setQuickOpen(false);
              setHistorySearch("");
              setHistoryOpen((v) => !v);
            }}
            className="rw-btn py-1 px-2 text-caption shrink-0"
            style={historyOpen ? { backgroundColor: "var(--bg-selected)", borderColor: "var(--border-default)", color: "var(--text-primary)" } : undefined}
            title={tr("打开历史命令 (Ctrl+R)", "Command history (Ctrl+R)")}
          >
            <History className="w-3 h-3 text-[var(--accent-cyan)]" />
            <span>{tr("历史", "History")}</span>
            {historyOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronUp className="w-3 h-3" />}
          </button>

          {liveTabs.length > 1 && (
            <button
              type="button"
              onClick={() => setSendToAll((v) => !v)}
              className="rw-btn py-1 px-2 text-caption shrink-0"
              style={
                sendToAll
                  ? {
                      backgroundColor: "var(--accent-primary-soft)",
                      borderColor: "var(--accent-primary)",
                      color: "var(--accent-primary)",
                    }
                  : undefined
              }
              title={tr("将命令广播发送到当前主机的所有活跃 SSH 会话", "Broadcast command to all active sessions on this host")}
            >
              {tr("所有会话", "All Tabs")}
            </button>
          )}

          <button
            type="button"
            disabled={liveTabs.length === 0}
            onClick={handleSubmitCommandBar}
            className="rw-btn rw-btn-primary py-1 px-3 text-caption shrink-0"
          >
            {tr("发送", "Send")}
          </button>
        </div>
      )}
    </div>
  );
});
