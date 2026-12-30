import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  History,
  ChevronDown,
  ChevronUp,
  Columns2,
  Info,
  Maximize2,
  Minimize2,
  Play,
  Plus,
  RotateCcw,
  ScrollText,
  Search,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useToasts } from "@/context/ToastContext";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  BottomPanelTab,
  LaunchScriptItem,
  RunningScriptState,
  TerminalProfile,
} from "@/types/riffwave";
import { GitConsoleTab } from "./GitConsoleTab";
import { OutputConsoleTab } from "./OutputConsoleTab";
import { SessionTools } from "./SessionTools";
import { snapshot, safeHistory, type readLayout } from "./terminalHistory";
import type { TerminalPaneHandle } from "./TerminalPane";

const LazyTerminalPane = lazy(() =>
  import("./TerminalPane").then((m) => ({ default: m.TerminalPane }))
);

const KEY_PANEL_HEIGHT = "rw.bottomPanelHeight.v1";
const DEFAULT_HEIGHT = 290;

interface ManagedTerminalSession {
  id: string;
  profileId: string;
  title: string;
  cwd: string;
  shellName: string;
  exited: boolean;
  exitCode: number | null;
  scriptId?: string;
  scriptCommand?: string;
}

function resolveScriptCwd(workspacePath: string, scriptCwd?: string): string | undefined {
  const rawSub = scriptCwd?.trim();
  const base = workspacePath.trim();
  if (!rawSub) return base || undefined;
  if (/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(rawSub)) return rawSub;
  if (!base) return rawSub;
  const cleanBase = base.replace(/[\\/]+$/, "");
  const cleanSub = rawSub.replace(/^\.[\\/]+/, "").replace(/^[\\/]+/, "");
  if (!cleanSub) return cleanBase;
  const sep = cleanBase.includes("\\") ? "\\" : "/";
  const normSub = cleanSub.replace(/[\\/]+/g, sep);
  return `${cleanBase}${sep}${normSub}`;
}

interface TerminalTabGroup {
  groupId: string;
  title: string;
  panes: ManagedTerminalSession[]; // 1 or 2 panes (side-by-side split)
  activePaneId: string;
}

function loadSavedHeight(): number {
  try {
    const raw = localStorage.getItem(KEY_PANEL_HEIGHT);
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 160 && n <= 900) return n;
  } catch {
    // ignore
  }
  return DEFAULT_HEIGHT;
}

export function WorkbenchBottomPanel() {
  const {
    workspacePath,
    gitStatus,
    isTauri,
    bottomPanelOpen,
    bottomPanelTab,
    openBottomPanel,
    closeBottomPanel,
    setActiveTerminalCount,
    setRunningScripts,
    gitLogUnreadAlerts,
    clearGitLogAlerts,
    handoffToAi,
    notify,
  } = useWorkbench();
  const { tr } = useI18n();
  const { toastHistory } = useToasts();

  const [height, setHeight] = useState<number>(loadSavedHeight);
  const [maximized, setMaximized] = useState(false);
  const [resizing, setResizing] = useState(false);
  const dragStartRef = useRef<{ y: number; h: number } | null>(null);

  const [profiles, setProfiles] = useState<TerminalProfile[]>([]);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const profileWrapRef = useRef<HTMLDivElement>(null);

  const [groups, setGroups] = useState<TerminalTabGroup[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [toolsOpen,setToolsOpen]=useState(false);
  const [recent,setRecent]=useState<string[]>([]);
  const remember=useCallback((raw:string)=>{
    const command=safeHistory(raw);
    if(command)setRecent(prev=>[command,...prev.filter(c=>c!==command)].slice(0,100));
  },[]);
  const [spawning, setSpawning] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [matches, setMatches] = useState({ index: -1, count: 0 });
  const searchInputRef = useRef<HTMLInputElement>(null);

  const paneRefs = useRef<Map<string, TerminalPaneHandle>>(new Map());
  const autoSpawnedRef = useRef(false);
  const groupsRef = useRef<TerminalTabGroup[]>([]);
  groupsRef.current = groups;
  const activeGroupIdRef = useRef<string | null>(null);
  activeGroupIdRef.current = activeGroupId;
  const workspaceRef = useRef(workspacePath);
  workspaceRef.current = workspacePath;

  const saveLayout=useCallback((manual=false)=>{
    const layout=snapshot(groupsRef.current);
    if(!workspaceRef.current || !layout.length){
      if(manual)notify("info",tr("没有可保存的普通终端","No regular terminals to save"));
      return false;
    }
    try{
      localStorage.setItem("rw.layout.v1:"+workspaceRef.current,JSON.stringify(layout));
      if(manual)notify("success",tr("已保存终端布局","Terminal layout saved"));
      return true;
    }catch{if(manual)notify("warn",tr("无法保存终端布局","Unable to save terminal layout"));return false;}
  },[notify,tr]);
  const persistRef=useRef(saveLayout);
  persistRef.current=saveLayout;

  // Load available shell profiles on mount
  useEffect(() => {
    let mounted = true;
    void riffwaveApi
      .terminalListProfiles()
      .then((list) => {
        if (mounted) setProfiles(list);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  // Update active terminal count badge in StatusBar and sync runningScripts to WorkbenchContext
  useEffect(() => {
    let alive = 0;
    const scriptsMap: Record<string, RunningScriptState> = {};
    for (const g of groups) {
      for (const p of g.panes) {
        if (!p.exited) alive += 1;
        if (p.scriptId) {
          scriptsMap[p.scriptId] = {
            scriptId: p.scriptId,
            sessionId: p.id,
            groupId: g.groupId,
            status: p.exited ? "exited" : "running",
            exitCode: p.exitCode,
          };
        }
      }
    }
    setActiveTerminalCount(alive);
    setRunningScripts(scriptsMap);
  }, [groups, setActiveTerminalCount, setRunningScripts]);

  // Persist height
  useEffect(() => {
    try {
      localStorage.setItem(KEY_PANEL_HEIGHT, String(height));
    } catch {
      // ignore
    }
  }, [height]);

  // Close all PTY sessions belonging to THIS window when switching/closing workspace or unloading
  useEffect(() => {
    const closeThisWindowTerminals = () => {
      persistRef.current();
      setRecent([]);
      setToolsOpen(false);
      const currentGroups = groupsRef.current;
      if (isTauri) {
        for (const g of currentGroups) {
          for (const p of g.panes) {
            void riffwaveApi.terminalKill(p.id).catch(() => {});
          }
        }
      }
      paneRefs.current.clear();
      setGroups([]);
      setActiveGroupId(null);
      autoSpawnedRef.current = false;
      closeBottomPanel();
    };

    const onCloseWorkspaceTerminals = () => {
      closeThisWindowTerminals();
    };

    const onBeforeUnload = () => {
      persistRef.current();
      if (!isTauri) return;
      for (const g of groupsRef.current) {
        for (const p of g.panes) {
          void riffwaveApi.terminalKill(p.id).catch(() => {});
        }
      }
    };

    window.addEventListener("riffwave:close-workspace-terminals", onCloseWorkspaceTerminals);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("riffwave:close-workspace-terminals", onCloseWorkspaceTerminals);
      window.removeEventListener("beforeunload", onBeforeUnload);
      onBeforeUnload();
    };
  }, [closeBottomPanel, isTauri]);

  // Drag resize
  useEffect(() => {
    if (!resizing) return;
    const onMove = (e: PointerEvent) => {
      const st = dragStartRef.current;
      if (!st) return;
      const maxH = Math.max(260, Math.floor(window.innerHeight * 0.78));
      setHeight(Math.min(maxH, Math.max(160, st.h - (e.clientY - st.y))));
    };
    const onUp = () => {
      setResizing(false);
      dragStartRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [resizing]);

  // Close profile dropdown on outside click
  useEffect(() => {
    if (!profileMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (profileWrapRef.current && !profileWrapRef.current.contains(e.target as Node)) {
        setProfileMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setProfileMenuOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [profileMenuOpen]);

  const gracefulStopPane = useCallback(
    async (pane: ManagedTerminalSession) => {
      if (pane.exited) return;
      if (!isTauri) {
        setGroups((prev) =>
          prev.map((g) => ({
            ...g,
            panes: g.panes.map((p) =>
              p.id === pane.id ? { ...p, exited: true, exitCode: 0 } : p
            ),
          }))
        );
        return;
      }
      await riffwaveApi.terminalWrite(pane.id, "\x03").catch(() => {});
      await new Promise((r) => setTimeout(r, 220));
      await riffwaveApi.terminalKill(pane.id).catch(() => {});
    },
    [isTauri]
  );

  const spawnSession = useCallback(
    async (opts?: {
      profileId?: string;
      cwd?: string;
      initialCommand?: string;
      splitIntoGroupId?: string;
      title?: string;
      scriptId?: string;
      scriptCommand?: string;
      focusPanel?: boolean;
    }) => {
      const owner=workspaceRef.current;
      const targetCwd = opts?.cwd || workspaceRef.current || undefined;
      setSpawning(true);
      try {
        let sess: ManagedTerminalSession;
        if (isTauri) {
          const created = await riffwaveApi.terminalCreate({
            profileId: opts?.profileId,
            cwd: targetCwd,
            cols: 100,
            rows: 22,
            initialCommand: opts?.initialCommand,
            title: opts?.title,
          });
          sess = {
            ...created,
            exited: false,
            exitCode: null,
            scriptId: opts?.scriptId,
            scriptCommand: opts?.scriptCommand,
          };
        } else {
          const id = `preview-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
          sess = {
            id,
            profileId: opts?.profileId || "preview",
            title: opts?.title ?? tr("预览终端", "Preview Terminal"),
            cwd: targetCwd ?? "~",
            shellName: "Preview",
            exited: false,
            exitCode: null,
            scriptId: opts?.scriptId,
            scriptCommand: opts?.scriptCommand,
          };
        }

        if(owner!==workspaceRef.current) {
          if(isTauri)void riffwaveApi.terminalKill(sess.id).catch(()=>{});
          return;
        }
        if(opts?.initialCommand && !opts.scriptId)remember(opts.initialCommand);
        if (opts?.splitIntoGroupId) {
          setGroups((prev) =>
            prev.map((g) =>
              g.groupId === opts.splitIntoGroupId
                ? {
                    ...g,
                    panes: [...g.panes.slice(0, 1), sess],
                    activePaneId: sess.id,
                  }
                : g
            )
          );
          if (opts.focusPanel !== false) setActiveGroupId(opts.splitIntoGroupId);
        } else {
          const groupId = `grp-${sess.id}`;
          const nextGroup: TerminalTabGroup = {
            groupId,
            title: sess.title,
            panes: [sess],
            activePaneId: sess.id,
          };
          setGroups((prev) => [...prev, nextGroup]);
          if (opts?.focusPanel !== false || !activeGroupIdRef.current) {
            setActiveGroupId(groupId);
          }
        }
        if (opts?.focusPanel !== false) {
          openBottomPanel("terminal");
        }
        return sess.id;
      } catch (err) {
        notify("error", tr("启动终端失败", "Failed to start terminal"), err instanceof Error ? err.message : String(err));
      } finally {
        setSpawning(false);
      }
    },
    [isTauri, notify, openBottomPanel, remember, tr]
  );

  const restoreLayout=async(layout:ReturnType<typeof readLayout>)=>{
    setToolsOpen(false);
    const owner=workspaceRef.current;
    for(const group of layout) {
      if(workspaceRef.current!==owner)break;
      const first=await spawnSession({profileId:group.panes[0].profileId,cwd:group.panes[0].cwd,title:group.title});
      if(!first||!group.panes[1]||workspaceRef.current!==owner)continue;
      const groupId=`grp-${first}`;
      const second=group.panes[1];
      await spawnSession({profileId:second.profileId,cwd:second.cwd,splitIntoGroupId:groupId});
      if(group.active===0)setGroups(prev=>prev.map(g=>g.groupId===groupId?{...g,activePaneId:first}:g));
    }
  };

  // Auto-spawn first default shell the first time user opens the Terminal tab
  useEffect(() => {
    if (bottomPanelOpen && bottomPanelTab === "terminal" && !autoSpawnedRef.current && groups.length === 0) {
      autoSpawnedRef.current = true;
      void spawnSession();
    }
  }, [bottomPanelOpen, bottomPanelTab, groups.length, spawnSession]);

  // Listen to global `riffwave:run-in-terminal` events (from Git Console, etc.)
  useEffect(() => {
    const onRun = (ev: Event) => {
      const detail = (ev as CustomEvent<{ command?: string; profileId?: string; cwd?: string }>).detail;
      const command = detail?.command?.trim();
      if (!command) return;

      const curGroups = groupsRef.current;
      const activeGrp =
        curGroups.find((g) => g.groupId === activeGroupIdRef.current) ?? curGroups[curGroups.length - 1];
      const activePane =
        activeGrp?.panes.find((p) => p.id === activeGrp.activePaneId) ?? activeGrp?.panes[0];

      const needNew =
        !isTauri ||
        !activePane ||
        activePane.exited ||
        (detail.profileId && activePane.profileId !== detail.profileId);

      if (!needNew) remember(command);
      if (needNew) {
        autoSpawnedRef.current = true;
        void spawnSession({
          profileId: detail.profileId,
          cwd: detail.cwd || workspaceRef.current || undefined,
          initialCommand: command,
        });
      } else {
        openBottomPanel("terminal");
        if (detail.cwd && detail.cwd !== activePane.cwd) {
          const cdCmd = activePane.profileId === "git-bash" || activePane.profileId === "bash" || activePane.profileId === "zsh"
            ? `cd "${detail.cwd.replace(/\\/g, "/")}" && ${command}`
            : `cd "${detail.cwd}"; ${command}`;
          void riffwaveApi.terminalWrite(activePane.id, `${cdCmd}\r\n`);
        } else {
          void riffwaveApi.terminalWrite(activePane.id, `${command}\r\n`);
        }
        requestAnimationFrame(() => paneRefs.current.get(activePane.id)?.focus());
      }
    };

    window.addEventListener("riffwave:run-in-terminal", onRun);
    return () => window.removeEventListener("riffwave:run-in-terminal", onRun);
  }, [isTauri, openBottomPanel, spawnSession, remember]);

  // Listen to `riffwave:open-terminal` events (e.g. Explorer "在终端中打开")
  useEffect(() => {
    const onOpenTerminal = (ev: Event) => {
      const detail = (ev as CustomEvent<{ cwd?: string; title?: string }>).detail;
      const targetCwd = detail?.cwd?.trim() || workspaceRef.current || undefined;
      openBottomPanel("terminal");
      autoSpawnedRef.current = true;
      void spawnSession({
        cwd: targetCwd,
        title: detail?.title,
      });
    };
    window.addEventListener("riffwave:open-terminal", onOpenTerminal);
    return () => window.removeEventListener("riffwave:open-terminal", onOpenTerminal);
  }, [openBottomPanel, spawnSession]);

  // Listen to launch script lifecycle events from TopHeader RunConfigsWidget / CommandPalette
  useEffect(() => {
    const onRunScript = async (ev: Event) => {
      const detail = (ev as CustomEvent<{ script: LaunchScriptItem; focus?: boolean }>).detail;
      const script = detail?.script;
      if (!script || !script.command.trim()) return;
      const focus = detail.focus !== false;
      const resolvedCwd = resolveScriptCwd(workspaceRef.current, script.cwd);
      const label = script.name.trim() || script.command.split(/\r?\n/)[0];

      const existingGroup = groupsRef.current.find((g) =>
        g.panes.some((p) => p.scriptId === script.id)
      );
      const existingPane = existingGroup?.panes.find((p) => p.scriptId === script.id);

      if (existingGroup && existingPane) {
        if (!existingPane.exited) {
          await gracefulStopPane(existingPane);
        }
        paneRefs.current.delete(existingPane.id);
        let nextPane: ManagedTerminalSession;
        if (isTauri) {
          try {
            const created = await riffwaveApi.terminalCreate({
              profileId: script.profileId,
              cwd: resolvedCwd,
              cols: 100,
              rows: 22,
              initialCommand: script.command,
              title: label,
            });
            nextPane = {
              ...created,
              exited: false,
              exitCode: null,
              scriptId: script.id,
              scriptCommand: script.command,
            };
          } catch (err) {
            notify("error", tr(`重启服务「${label}」失败`, `Failed to restart "${label}"`), err instanceof Error ? err.message : String(err));
            return;
          }
        } else {
          nextPane = {
            id: `preview-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
            profileId: script.profileId || "preview",
            title: label,
            cwd: resolvedCwd ?? "~",
            shellName: "Preview",
            exited: false,
            exitCode: null,
            scriptId: script.id,
            scriptCommand: script.command,
          };
        }
        setGroups((prev) =>
          prev.map((g) =>
            g.groupId === existingGroup.groupId
              ? {
                  ...g,
                  title: label,
                  panes: g.panes.map((p) => (p.id === existingPane.id ? nextPane : p)),
                  activePaneId: nextPane.id,
                }
              : g
          )
        );
        if (focus) {
          setActiveGroupId(existingGroup.groupId);
          openBottomPanel("terminal");
          requestAnimationFrame(() => paneRefs.current.get(nextPane.id)?.focus());
        }
        return;
      }

      autoSpawnedRef.current = true;
      await spawnSession({
        profileId: script.profileId,
        cwd: resolvedCwd,
        initialCommand: script.command,
        title: label,
        scriptId: script.id,
        scriptCommand: script.command,
        focusPanel: focus,
      });
    };

    const onStopScript = (ev: Event) => {
      const scriptId = (ev as CustomEvent<{ scriptId?: string }>).detail?.scriptId;
      if (!scriptId) return;
      for (const g of groupsRef.current) {
        const pane = g.panes.find((p) => p.scriptId === scriptId && !p.exited);
        if (pane) {
          void gracefulStopPane(pane);
          break;
        }
      }
    };

    const onStopAll = () => {
      for (const g of groupsRef.current) {
        for (const pane of g.panes) {
          if (pane.scriptId && !pane.exited) {
            void gracefulStopPane(pane);
          }
        }
      }
    };

    const onFocusScript = (ev: Event) => {
      const scriptId = (ev as CustomEvent<{ scriptId?: string }>).detail?.scriptId;
      if (!scriptId) return;
      const grp = groupsRef.current.find((g) => g.panes.some((p) => p.scriptId === scriptId));
      const pane = grp?.panes.find((p) => p.scriptId === scriptId);
      if (!grp || !pane) return;
      setGroups((prev) =>
        prev.map((g) => (g.groupId === grp.groupId ? { ...g, activePaneId: pane.id } : g))
      );
      setActiveGroupId(grp.groupId);
      openBottomPanel("terminal");
      requestAnimationFrame(() => paneRefs.current.get(pane.id)?.focus());
    };

    window.addEventListener("riffwave:run-launch-script", onRunScript);
    window.addEventListener("riffwave:stop-launch-script", onStopScript);
    window.addEventListener("riffwave:stop-all-launch-scripts", onStopAll);
    window.addEventListener("riffwave:focus-launch-script", onFocusScript);
    return () => {
      window.removeEventListener("riffwave:run-launch-script", onRunScript);
      window.removeEventListener("riffwave:stop-launch-script", onStopScript);
      window.removeEventListener("riffwave:stop-all-launch-scripts", onStopAll);
      window.removeEventListener("riffwave:focus-launch-script", onFocusScript);
    };
  }, [gracefulStopPane, isTauri, notify, openBottomPanel, spawnSession, tr]);

  const activeGroup = groups.find((g) => g.groupId === activeGroupId) ?? groups[0] ?? null;
  const activePane =
    activeGroup?.panes.find((p) => p.id === activeGroup.activePaneId) ?? activeGroup?.panes[0] ?? null;

  const searchPaneId = bottomPanelOpen && bottomPanelTab === "terminal" && searchOpen ? activePane?.id : undefined;
  const openSearch = () => {
    setSearchOpen(true);
    requestAnimationFrame(() => searchInputRef.current?.select());
  };
  const closeSearch = () => {
    setSearchOpen(false);
    if (activePane) paneRefs.current.get(activePane.id)?.focus();
  };
  const navigateMatch = (direction: "next" | "prev") => {
    if (activePane) paneRefs.current.get(activePane.id)?.search(searchQuery, { caseSensitive, wholeWord }, direction);
  };
  useEffect(() => {
    if (!searchPaneId) return;
    const pane = paneRefs.current.get(searchPaneId);
    setMatches({ index: -1, count: 0 });
    const timer = window.setTimeout(() => {
      pane?.search(searchQuery, { caseSensitive, wholeWord }, "start");
    }, 80);
    return () => {
      window.clearTimeout(timer);
      if (searchQuery) pane?.clearSearch();
    };
  }, [searchPaneId, searchQuery, caseSensitive, wholeWord]);

  const handleCloseGroup = (groupId: string) => {
    const grp = groups.find((g) => g.groupId === groupId);
    if (grp && isTauri) {
      for (const p of grp.panes) {
        void riffwaveApi.terminalKill(p.id).catch(() => {});
        paneRefs.current.delete(p.id);
      }
    }
    setGroups((prev) => {
      const idx = prev.findIndex((g) => g.groupId === groupId);
      const next = prev.filter((g) => g.groupId !== groupId);
      if (activeGroupId === groupId) {
        const fallback = next[Math.min(idx, next.length - 1)] ?? null;
        setActiveGroupId(fallback?.groupId ?? null);
      }
      return next;
    });
  };

  const handleClosePane = (groupId: string, paneId: string) => {
    const grp = groups.find((g) => g.groupId === groupId);
    if (!grp) return;
    if (grp.panes.length <= 1) {
      handleCloseGroup(groupId);
      return;
    }
    if (isTauri) void riffwaveApi.terminalKill(paneId).catch(() => {});
    paneRefs.current.delete(paneId);
    setGroups((prev) =>
      prev.map((g) => {
        if (g.groupId !== groupId) return g;
        const remaining = g.panes.filter((p) => p.id !== paneId);
        return {
          ...g,
          panes: remaining,
          activePaneId: remaining[0]?.id ?? "",
        };
      })
    );
  };

  const handleRestartActive = async () => {
    if (!activeGroup || !activePane) {
      void spawnSession();
      return;
    }
    const { profileId, cwd, title, scriptId, scriptCommand } = activePane;
    if (scriptId && !activePane.exited) {
      await gracefulStopPane(activePane);
    } else if (isTauri) {
      void riffwaveApi.terminalKill(activePane.id).catch(() => {});
    }
    paneRefs.current.delete(activePane.id);
    if (!isTauri) return;
    try {
      const created = await riffwaveApi.terminalCreate({
        profileId,
        cwd,
        cols: 100,
        rows: 22,
        initialCommand: scriptId && scriptCommand ? scriptCommand : undefined,
        title,
      });
      const nextPane: ManagedTerminalSession = {
        ...created,
        exited: false,
        exitCode: null,
        scriptId,
        scriptCommand,
      };
      setGroups((prev) =>
        prev.map((g) =>
          g.groupId === activeGroup.groupId
            ? {
                ...g,
                panes: g.panes.map((p) => (p.id === activePane.id ? nextPane : p)),
                activePaneId: nextPane.id,
              }
            : g
        )
      );
    } catch (err) {
      notify("error", tr("重启终端失败", "Failed to restart terminal"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendTerminalToAi = () => {
    if (!activePane) return;
    const text = paneRefs.current.get(activePane.id)?.getSelectionOrTail(90) ?? "";
    if (!text) {
      notify("info", tr("当前终端暂无可发送的输出内容", "No terminal output to send"));
      return;
    }
    handoffToAi({
      id: `diag-term-${Date.now()}`,
      source: "code_snippet",
      severity: "info",
      title: tr(`终端输出诊断：${activePane.title}`, `Terminal output diagnostics: ${activePane.title}`),
      summary: activePane.cwd,
      createdAt: new Date().toLocaleTimeString([], { hour12: false }),
      metadata: { shell: activePane.shellName, cwd: activePane.cwd },
      rawExcerpt: text.slice(0, 8000),
      suggestedPromptZh: tr(
        "请分析这段终端命令输出/报错，指出原因并给出下一步修复命令。",
        "Please analyze this terminal command output or error, explain the cause, and suggest the next fix command."
      ),
    });
  };

  const handleTabSwitch = (tab: BottomPanelTab) => {
    openBottomPanel(tab);
    if (tab === "git-console") clearGitLogAlerts();
  };

  const panelHeight = maximized ? "72vh" : `${height}px`;
  const outputAlertCount = toastHistory.filter((t) => t.tone === "error" || t.tone === "warn").length;

  return (
    <section
      className={
        bottomPanelOpen
          ? "rw-terminal shrink-0 border-t flex flex-col min-h-0 min-w-0 relative z-20"
          : "hidden"
      }
      style={{
        height: panelHeight,
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-default)",
      }}
      aria-label={tr("底部终端与控制台面板", "Bottom Terminal & Console Panel")}
    >
      {/* Top Drag-Resize Handle */}
      {!maximized && (
        <div
          role="separator"
          aria-orientation="horizontal"
          onPointerDown={(e) => {
            e.preventDefault();
            dragStartRef.current = { y: e.clientY, h: height };
            setResizing(true);
          }}
          onDoubleClick={() => setHeight(DEFAULT_HEIGHT)}
          className="absolute top-[-3px] left-0 right-0 h-[6px] cursor-row-resize z-30"
          title={tr("上下拖拽调整高度（双击重置）", "Drag vertically to resize (double-click to reset)")}
        >
          <div
            className="h-[2px] w-full mt-[2px] transition-colors"
            style={{ backgroundColor: resizing ? "var(--accent-primary)" : "transparent" }}
          />
        </div>
      )}

      {toolsOpen&&bottomPanelOpen&&<SessionTools workspace={workspacePath} profiles={profiles} groups={groups} history={recent}
        save={()=>saveLayout(true)} restore={layout=>void restoreLayout(layout)}
        focus={id=>{setActiveGroupId(id);setToolsOpen(false);}}
        clear={()=>setRecent([])} close={()=>setToolsOpen(false)}
        run={(cmd,dir,profile)=>{
          setToolsOpen(false);
          void spawnSession({profileId:profile||undefined,initialCommand:cmd.trim()||undefined,cwd:resolveScriptCwd(workspacePath,dir)});
        }}/>}
      {/* Header Strip */}
      <div
        className="rw-console-bar h-10 px-2.5 border-b flex items-center justify-between gap-2 shrink-0 select-none"
        style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
      >
        {/* Left: Primary Tabs */}
        <div className="flex items-center gap-0.5 shrink-0" role="tablist" aria-label={tr("底部面板切换", "Bottom Panel Tabs")}>
          <button
            type="button"
            role="tab"
            aria-selected={bottomPanelTab === "terminal"}
            onClick={() => handleTabSwitch("terminal")}
            className="h-[26px] px-2.5 rounded-[var(--radius-sm)] flex items-center gap-1.5 text-footnote transition-colors cursor-pointer"
            style={
              bottomPanelTab === "terminal"
                ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 }
                : { color: "var(--text-muted)" }
            }
          >
            <Terminal className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            <span>{tr("终端", "Terminal")}</span>
            {groups.length > 0 && (
              <span className="px-1.5 rounded-full text-micro font-mono-code tabular-nums bg-[var(--bg-inset)] text-[var(--text-secondary)]">
                {groups.length}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={bottomPanelTab === "git-console"}
            onClick={() => handleTabSwitch("git-console")}
            className="relative h-[26px] px-2.5 rounded-[var(--radius-sm)] flex items-center gap-1.5 text-footnote transition-colors cursor-pointer"
            style={
              bottomPanelTab === "git-console"
                ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 }
                : { color: "var(--text-muted)" }
            }
          >
            <ScrollText className="w-3.5 h-3.5" />
            <span>{tr("Git 日志", "Git Console")}</span>
            {gitLogUnreadAlerts > 0 && (
              <span
                className="px-1.5 rounded-full text-micro font-mono-code font-semibold tabular-nums"
                style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
              >
                {gitLogUnreadAlerts}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={bottomPanelTab === "output"}
            onClick={() => handleTabSwitch("output")}
            className="h-[26px] px-2.5 rounded-[var(--radius-sm)] flex items-center gap-1.5 text-footnote transition-colors cursor-pointer"
            style={
              bottomPanelTab === "output"
                ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 }
                : { color: "var(--text-muted)" }
            }
          >
            <Info className="w-3.5 h-3.5" />
            <span>{tr("输出", "Output")}</span>
            {outputAlertCount > 0 && (
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ backgroundColor: "var(--status-warn)" }}
              />
            )}
          </button>
        </div>

        {/* Center/Right: Terminal Session Controls */}
        <div className="flex items-center gap-1 min-w-0">
          {bottomPanelTab === "terminal" && (
            <>
              {/* Session Tabs */}
              <div className="flex items-center gap-1 overflow-x-auto rw-scroll-x max-w-[42vw]">
                {groups.map((grp) => {
                  const isAct = grp.groupId === activeGroup?.groupId;
                  const anyAlive = grp.panes.some((p) => !p.exited);
                  const isService = grp.panes.some((p) => Boolean(p.scriptId));
                  return (
                    <div
                      key={grp.groupId}
                      onClick={() => setActiveGroupId(grp.groupId)}
                      onDoubleClick={() => {
                        setRenamingGroupId(grp.groupId);
                        setRenameDraft(grp.title);
                      }}
                      className="group h-[24px] px-2 rounded-[var(--radius-xs)] border flex items-center gap-1.5 text-caption cursor-pointer shrink-0"
                      style={
                        isAct
                          ? {
                              backgroundColor: "var(--bg-panel)",
                              borderColor: "var(--border-default)",
                              color: "var(--text-primary)",
                            }
                          : {
                              backgroundColor: "transparent",
                              borderColor: "transparent",
                              color: "var(--text-muted)",
                            }
                      }
                      title={tr(`${grp.panes[0]?.cwd ?? ""}\n双击可重命名`, `${grp.panes[0]?.cwd ?? ""}\nDouble-click to rename`)}
                    >
                      {isService ? (
                        <Play
                          className={`w-2.5 h-2.5 shrink-0 fill-current ${anyAlive ? "rw-pulse" : ""}`}
                          style={{ color: anyAlive ? "var(--status-ok)" : "var(--text-muted)" }}
                        />
                      ) : (
                        <span
                          className="w-1.5 h-1.5 rounded-full shrink-0"
                          style={{ backgroundColor: anyAlive ? "var(--status-ok)" : "var(--text-muted)" }}
                        />
                      )}
                      {renamingGroupId === grp.groupId ? (
                        <input
                          autoFocus
                          type="text"
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={() => {
                            const next = renameDraft.trim();
                            if (next) {
                              setGroups((prev) =>
                                prev.map((g) => (g.groupId === grp.groupId ? { ...g, title: next } : g))
                              );
                            }
                            setRenamingGroupId(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !isImeComposing(e)) {
                              e.currentTarget.blur();
                            } else if (e.key === "Escape") {
                              setRenamingGroupId(null);
                            }
                          }}
                          onClick={(e) => e.stopPropagation()}
                          className="w-24 bg-transparent border-b border-[var(--accent-primary)] outline-none text-caption text-[var(--text-primary)]"
                        />
                      ) : (
                        <span className="truncate max-w-[130px]">{grp.title}</span>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleCloseGroup(grp.groupId);
                        }}
                        className="opacity-60 hover:opacity-100 hover:text-[var(--status-err)] cursor-pointer"
                        title={tr("关闭终端会话", "Close terminal session")}
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
              </div>

              <button title={tr("会话管理、命令历史与运行配置", "Sessions, command history & launch configs")} aria-label={tr("终端会话管理", "Terminal Session Manager")} disabled={spawning} className="rw-btn rw-btn-ghost p-1 shrink-0" onClick={()=>setToolsOpen(true)}><History size={15}/></button>
              {/* New Terminal + Profile Picker */}
              <div ref={profileWrapRef} className="relative flex items-center shrink-0">
                <button
                  type="button"
                  disabled={spawning}
                  onClick={() => void spawnSession()}
                  className="rw-btn rw-btn-ghost p-1"
                  title={tr("新建默认终端会话", "New default terminal")}
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setProfileMenuOpen((v) => !v)}
                  className="rw-btn rw-btn-ghost p-0.5"
                  title={tr("选择 Shell 类型（PowerShell / Git Bash / CMD / WSL）", "Select shell profile (PowerShell / Git Bash / CMD / WSL)")}
                >
                  <ChevronDown className="w-3 h-3" />
                </button>

                {profileMenuOpen && (
                  <div
                    className="absolute right-0 bottom-8 w-[240px] rounded-[var(--radius-md)] border p-1.5 z-50 rw-popover space-y-0.5"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      borderColor: "var(--border-default)",
                      boxShadow: "var(--shadow-popover)",
                    }}
                  >
                    <div className="px-2 py-1 text-micro font-semibold text-[var(--text-muted)]">
                      {tr("选择 Shell 环境", "Select Shell")}
                    </div>
                    {profiles.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        disabled={!p.available && isTauri}
                        onClick={() => {
                          setProfileMenuOpen(false);
                          void spawnSession({ profileId: p.id });
                        }}
                        className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center justify-between gap-2 text-footnote cursor-pointer disabled:opacity-45"
                      >
                        <span className="truncate">{p.label}</span>
                        {p.isDefault && (
                          <span className="text-micro text-[var(--accent-primary)] shrink-0">{tr("默认", "Default")}</span>
                        )}
                      </button>
                    ))}
                    {gitStatus && (
                      <>
                        <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
                        <div className="px-2 py-0.5 text-micro font-semibold text-[var(--text-muted)]">
                          {tr("快捷 Git 诊断命令", "Quick Git Diagnostics")}
                        </div>
                        {[
                          { label: "git status", cmd: "git status" },
                          { label: "git config --list --show-origin", cmd: "git config --list --show-origin" },
                          { label: "git remote -v", cmd: "git remote -v" },
                        ].map((item) => (
                          <button
                            key={item.cmd}
                            type="button"
                            onClick={() => {
                              setProfileMenuOpen(false);
                              void spawnSession({
                                cwd: gitStatus.repoRoot || workspacePath || undefined,
                                initialCommand: item.cmd,
                              });
                            }}
                            className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] text-caption font-mono-code text-[var(--text-secondary)] truncate cursor-pointer"
                          >
                            {item.label}
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                )}
              </div>

              {activeGroup && activeGroup.panes.length < 2 && (
                <button
                  type="button"
                  disabled={spawning}
                  onClick={() =>
                    void spawnSession({
                      profileId: activePane?.profileId,
                      cwd: activePane?.cwd,
                      splitIntoGroupId: activeGroup.groupId,
                    })
                  }
                  className="rw-btn rw-btn-ghost p-1 shrink-0"
                  title={tr("向右分屏终端", "Split Terminal Right")}
                >
                  <Columns2 className="w-3.5 h-3.5" />
                </button>
              )}

              <button
                type="button"
                onClick={searchOpen ? closeSearch : openSearch}
                className="rw-btn rw-btn-ghost p-1 shrink-0"
                style={searchOpen ? { color: "var(--accent-primary)" } : undefined}
                title={tr("搜索终端输出 (Ctrl+F)", "Find in Terminal (Ctrl+F)")}
              >
                <Search className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                onClick={() => activePane && paneRefs.current.get(activePane.id)?.clear()}
                className="rw-btn rw-btn-ghost p-1 shrink-0"
                title={tr("清屏 (Ctrl+L)", "Clear Terminal (Ctrl+L)")}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                onClick={() => void handleRestartActive()}
                className="rw-btn rw-btn-ghost p-1 shrink-0"
                title={activePane?.scriptId ? tr("重启当前服务", "Restart Service") : tr("重启当前终端会话", "Restart Terminal")}
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>

              {activePane?.scriptId && !activePane.exited && (
                <button
                  type="button"
                  onClick={() => void gracefulStopPane(activePane)}
                  className="rw-btn rw-btn-ghost p-1 shrink-0 text-[var(--status-err)]"
                  title={tr("停止当前服务 (Ctrl+C)", "Stop Service (Ctrl+C)")}
                >
                  <Square className="w-3 h-3 fill-current" />
                </button>
              )}

              <button
                type="button"
                onClick={handleSendTerminalToAi}
                className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption text-[var(--accent-primary)] shrink-0"
                title={tr("将选中或最近终端输出发送给 AI 诊断", "Send selected or recent output to AI")}
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">{tr("AI 诊断", "Ask AI")}</span>
              </button>
            </>
          )}

          <div className="h-3.5 w-[1px] mx-0.5 shrink-0" style={{ backgroundColor: "var(--border-subtle)" }} />

          <button
            type="button"
            onClick={() => setMaximized((v) => !v)}
            className="rw-btn rw-btn-ghost p-1 shrink-0"
            title={maximized ? tr("还原面板高度", "Restore Panel Size") : tr("最大化面板", "Maximize Panel")}
          >
            {maximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>

          <button
            type="button"
            onClick={closeBottomPanel}
            className="rw-btn rw-btn-ghost p-1 shrink-0"
            title={tr("折叠面板 (Ctrl+` / Alt+F12)", "Collapse Panel (Ctrl+` / Alt+F12)")}
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Optional Terminal Inline Search Bar */}
      {bottomPanelTab === "terminal" && searchOpen && activePane && (
        <div
          className="px-3 py-1 border-b flex items-center gap-1.5 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <Search className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                navigateMatch(e.shiftKey ? "prev" : "next");
              } else if (e.key === "Escape") {
                closeSearch();
              }
            }}
            placeholder={tr("搜索终端输出（Enter 下一个，Shift+Enter 上一个，Esc 关闭）", "Find in terminal (Enter next, Shift+Enter prev, Esc close)")}
            className="rw-input flex-1 max-w-[360px] py-0.5 px-2 text-caption font-mono-code"
          />
          <span aria-live="polite" className="text-caption font-mono-code text-[var(--text-muted)]">
            {!searchQuery ? "" : matches.count ? `${matches.index < 0 ? "–" : matches.index + 1} / ${matches.count}` : tr("无匹配", "No matches")}
          </span>
          <button className="rw-btn text-caption px-1.5" title={tr("区分大小写", "Match Case")} aria-pressed={caseSensitive}
            style={caseSensitive ? { color: "var(--accent-primary)", backgroundColor: "var(--accent-primary-soft)" } : undefined}
            onClick={() => setCaseSensitive((v) => !v)}>Aa</button>
          <button className="rw-btn text-caption px-1.5" title={tr("全字匹配", "Match Whole Word")} aria-pressed={wholeWord}
            style={wholeWord ? { color: "var(--accent-primary)", backgroundColor: "var(--accent-primary-soft)" } : undefined}
            onClick={() => setWholeWord((v) => !v)}>{tr("全字", "Word")}</button>
          <button
            type="button"
            onClick={() => navigateMatch("prev")}
            className="rw-btn rw-btn-ghost p-0.5"
            title={tr("上一个匹配", "Previous Match")}
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => navigateMatch("next")}
            className="rw-btn rw-btn-ghost p-0.5"
            title={tr("下一个匹配", "Next Match")}
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              closeSearch();
            }}
            className="rw-btn rw-btn-ghost p-0.5"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Body: Keep all PTY panes mounted so shells NEVER lose scrollback or state */}
      <div className={bottomPanelTab === "terminal" ? "flex-1 flex min-h-0 min-w-0 overflow-hidden" : "hidden"}>
        {groups.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
            <Terminal className="w-6 h-6 opacity-50" />
            <span>{tr("正在准备终端会话…", "Preparing terminal session…")}</span>
            <button type="button" onClick={() => void spawnSession()} className="rw-btn rw-btn-primary text-caption">
              <Plus className="w-3.5 h-3.5" />
              <span>{tr("新建终端", "New Terminal")}</span>
            </button>
          </div>
        ) : (
          groups.map((grp) => {
            const grpVisible = bottomPanelOpen && bottomPanelTab === "terminal" && grp.groupId === activeGroup?.groupId;
            return (
              <div
                key={grp.groupId}
                className={grpVisible ? "flex-1 flex min-h-0 min-w-0 overflow-hidden" : "hidden"}
              >
                {grp.panes.map((pane, idx) => (
                  <div
                    key={pane.id}
                    className={`flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden ${idx > 0 ? "border-l" : ""}`}
                    style={idx > 0 ? { borderColor: "var(--border-subtle)" } : undefined}
                  >
                    {grp.panes.length > 1 && (
                      <div
                        className="h-6 px-2 border-b flex items-center justify-between text-micro shrink-0"
                        style={{
                          backgroundColor: grp.activePaneId === pane.id ? "var(--bg-selected)" : "var(--bg-inset)",
                          borderColor: "var(--border-subtle)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        <span className="truncate font-mono-code">
                          {pane.title} · {pane.cwd}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleClosePane(grp.groupId, pane.id)}
                          className="hover:text-[var(--status-err)] cursor-pointer"
                          title={tr("关闭此分屏", "Close Split")}
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                    <Suspense
                      fallback={
                        <div
                          className="flex-1 flex items-center justify-center text-caption text-[var(--text-muted)]"
                          style={{ backgroundColor: "var(--code-bg)" }}
                        >
                          {tr("加载终端…", "Loading terminal…")}
                        </div>
                      }
                    >
                      <LazyTerminalPane
                        ref={(inst) => {
                          if (inst) paneRefs.current.set(pane.id, inst);
                          else paneRefs.current.delete(pane.id);
                        }}
                        sessionId={pane.id}
                        onFind={openSearch}
                        onCommand={remember}
                        onResults={(index, count) => setMatches({ index, count })}
                        profileId={pane.profileId}
                        exited={pane.exited}
                        isVisible={grpVisible}
                        isActive={grp.activePaneId === pane.id}
                        onFocus={() =>
                          setGroups((prev) =>
                            prev.map((g) =>
                              g.groupId === grp.groupId ? { ...g, activePaneId: pane.id } : g
                            )
                          )
                        }
                        onExited={(code) =>
                          setGroups((prev) =>
                            prev.map((g) =>
                              g.groupId === grp.groupId
                                ? {
                                    ...g,
                                    panes: g.panes.map((p) =>
                                      p.id === pane.id ? { ...p, exited: true, exitCode: code } : p
                                    ),
                                  }
                                : g
                            )
                          )
                        }
                      />
                    </Suspense>
                  </div>
                ))}
              </div>
            );
          })
        )}
      </div>

      {bottomPanelTab === "git-console" && <GitConsoleTab />}
      {bottomPanelTab === "output" && <OutputConsoleTab />}
    </section>
  );
}
