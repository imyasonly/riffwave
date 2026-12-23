import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from "react";
import { listen } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useWorkbench } from "@/context/WorkbenchContext";
import { resolveComputedMonoFont, toHexColor } from "@/lib/monaco";
import { riffwaveApi } from "@/lib/riffwave-api";

export interface TerminalPaneHandle {
  focus: () => void;
  clear: () => void;
  fit: () => void;
  searchNext: (query: string) => boolean;
  searchPrev: (query: string) => boolean;
  clearSearch: () => void;
  getSelectionOrTail: (lines?: number) => string;
}

interface TerminalPaneProps {
  sessionId: string;
  profileId?: string;
  exited?: boolean;
  isVisible: boolean;
  isActive?: boolean;
  onFocus?: () => void;
  onExited?: (exitCode: number | null) => void;
}

function looksLikeInteractivePrompt(term: Terminal, profileId?: string): boolean {
  if (profileId === "cmd") return false;
  const buf = term.buffer.active;
  const line = buf.getLine(buf.baseY + buf.cursorY);
  if (!line) return false;
  const full = line.translateToString(true).trim();
  const beforeCursor = line.translateToString(true, 0, buf.cursorX).trimEnd();
  if (!beforeCursor) return false;
  if (!profileId || profileId === "powershell" || profileId === "pwsh") {
    return /^PS\s+[^>]+>/i.test(full) || /(^|[^-=])[>❯➜λ$#%]$/.test(beforeCursor);
  }
  return /(^|[^-=])[$#%❯➜λ>]$/.test(beforeCursor);
}

function readCss(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function buildXtermTheme(mode: "dark" | "light"): ITheme {
  const isDark = mode === "dark";
  const bg = toHexColor(readCss("--code-bg", isDark ? "#0d0e11" : "#faf9f5"), isDark ? "#0d0e11" : "#faf9f5");
  const fg = toHexColor(readCss("--code-text", isDark ? "#e6e8ec" : "#22211d"), isDark ? "#e6e8ec" : "#22211d");
  const accent = toHexColor(readCss("--accent-primary", "#e56b24"), "#e56b24");
  const cyan = toHexColor(readCss("--accent-cyan", isDark ? "#58a6ff" : "#2a6ea6"), isDark ? "#58a6ff" : "#2a6ea6");
  const ok = toHexColor(readCss("--status-ok", isDark ? "#34c77b" : "#247854"), isDark ? "#34c77b" : "#247854");
  const warn = toHexColor(readCss("--status-warn", isDark ? "#e5a534" : "#b67218"), isDark ? "#e5a534" : "#b67218");
  const err = toHexColor(readCss("--status-err", isDark ? "#ef6461" : "#b83333"), isDark ? "#ef6461" : "#b83333");
  const kw = toHexColor(readCss("--syn-kw", isDark ? "#c792ea" : "#8b3e82"), isDark ? "#c792ea" : "#8b3e82");
  const muted = toHexColor(readCss("--text-muted", isDark ? "#727885" : "#76736a"), isDark ? "#727885" : "#76736a");
  const selection = toHexColor(
    readCss("--accent-primary-soft", isDark ? "#e56b2440" : "#c85a3230"),
    isDark ? "#e56b2440" : "#c85a3230"
  );

  return {
    background: bg,
    foreground: fg,
    cursor: accent,
    cursorAccent: bg,
    selectionBackground: selection,
    black: isDark ? "#1a1c22" : "#2b2924",
    red: err,
    green: ok,
    yellow: warn,
    blue: cyan,
    magenta: kw,
    cyan,
    white: isDark ? "#d8dce3" : "#e5e3db",
    brightBlack: muted,
    brightRed: err,
    brightGreen: ok,
    brightYellow: warn,
    brightBlue: cyan,
    brightMagenta: kw,
    brightCyan: cyan,
    brightWhite: isDark ? "#f4f5f7" : "#1e1d1a",
  };
}

export const TerminalPane = forwardRef<TerminalPaneHandle, TerminalPaneProps>(
  function TerminalPane(
    { sessionId, profileId, exited = false, isVisible, isActive = false, onFocus, onExited },
    ref
  ) {
    const { theme, themePreset, preferences, isTauri } = useWorkbench();
    const hostRef = useRef<HTMLDivElement>(null);
    const termRef = useRef<Terminal | null>(null);
    const fitRef = useRef<FitAddon | null>(null);
    const searchRef = useRef<SearchAddon | null>(null);
    const onExitedRef = useRef(onExited);
    onExitedRef.current = onExited;
    const onFocusRef = useRef(onFocus);
    onFocusRef.current = onFocus;
    const profileIdRef = useRef(profileId);
    profileIdRef.current = profileId;
    const exitedRef = useRef(exited);
    exitedRef.current = exited;
    const lastPtySizeRef = useRef<{ cols: number; rows: number } | null>(null);
    const lastOutputAtRef = useRef<number>(0);
    const rafFitRef = useRef<number | null>(null);

    const syncPtySize = (cols: number, rows: number) => {
      if (!isTauri || cols < 2 || rows < 2) return;
      const prev = lastPtySizeRef.current;
      if (prev && prev.cols === cols && prev.rows === rows) return;
      lastPtySizeRef.current = { cols, rows };
      void riffwaveApi.terminalResize(sessionId, cols, rows);
    };

    const clearScreen = (fromKeyboard: boolean) => {
      const term = termRef.current;
      if (!term) return;
      const isIdlePrompt = looksLikeInteractivePrompt(term, profileIdRef.current);
      term.clear();
      if (isTauri) {
        void riffwaveApi.terminalClear(sessionId);
        if (
          !exitedRef.current &&
          profileIdRef.current !== "cmd" &&
          (fromKeyboard || (Date.now() - lastOutputAtRef.current > 250 && isIdlePrompt))
        ) {
          void riffwaveApi.terminalWrite(sessionId, "\x0c");
        }
      }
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
          syncPtySize(term.cols, term.rows);
        } catch {
          // ignore transient layout errors while hidden
        }
      });
    };

    useImperativeHandle(
      ref,
      () => ({
        focus: () => termRef.current?.focus(),
        clear: () => clearScreen(false),
        fit: () => scheduleFit(),
        searchNext: (query: string) =>
          query ? Boolean(searchRef.current?.findNext(query, { incremental: false })) : false,
        searchPrev: (query: string) =>
          query ? Boolean(searchRef.current?.findPrevious(query, { incremental: false })) : false,
        clearSearch: () => searchRef.current?.clearDecorations(),
        getSelectionOrTail: (lines = 80) => {
          const term = termRef.current;
          if (!term) return "";
          const sel = term.getSelection().trim();
          if (sel) return sel;
          const buf = term.buffer.active;
          const total = buf.length;
          const start = Math.max(0, total - lines);
          const out: string[] = [];
          for (let i = start; i < total; i++) {
            const line = buf.getLine(i);
            if (line) out.push(line.translateToString(true));
          }
          return out.join("\n").trim();
        },
      }),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [sessionId, isTauri]
    );

    useEffect(() => {
      const el = hostRef.current;
      if (!el) return;

      lastPtySizeRef.current = null;
      lastOutputAtRef.current = 0;

      const fontFamily = resolveComputedMonoFont();
      const term = new Terminal({
        fontFamily,
        fontSize: preferences.codeFontSize,
        lineHeight: Math.min(1.5, Math.max(1.15, preferences.codeLineHeight - 0.25)),
        fontWeight: String(preferences.codeFontWeight) as "300" | "400" | "500",
        cursorBlink: true,
        cursorStyle: "bar",
        cursorInactiveStyle: "outline",
        scrollback: 5000,
        convertEol: false,
        allowProposedApi: true,
        theme: buildXtermTheme(theme),
      });

      const fitAddon = new FitAddon();
      const searchAddon = new SearchAddon();
      const webLinksAddon = new WebLinksAddon();
      term.loadAddon(fitAddon);
      term.loadAddon(searchAddon);
      term.loadAddon(webLinksAddon);

      term.open(el);
      termRef.current = term;
      fitRef.current = fitAddon;
      searchRef.current = searchAddon;

      // Smart keyboard & clipboard shortcuts (IDEA / VS Code parity)
      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== "keydown") return true;
        const ctrl = ev.ctrlKey || ev.metaKey;

        // Allow global terminal toggle shortcuts to bubble up
        if ((ctrl && ev.key === "`") || (ev.altKey && ev.key === "F12")) {
          return false;
        }

        // Ctrl+Shift+C or Ctrl+C with active selection -> Copy
        if (ctrl && (ev.key === "C" || (ev.key === "c" && !ev.shiftKey && term.hasSelection()))) {
          const text = term.getSelection();
          if (text) {
            void navigator.clipboard.writeText(text).catch(() => {});
            term.clearSelection();
            ev.preventDefault();
            return false;
          }
        }

        // Ctrl+V or Ctrl+Shift+V -> Paste into PTY
        if (ctrl && (ev.key === "v" || ev.key === "V")) {
          ev.preventDefault();
          void navigator.clipboard
            .readText()
            .then((text) => {
              if (text && isTauri) {
                void riffwaveApi.terminalWrite(sessionId, text);
              }
            })
            .catch(() => {});
          return false;
        }

        // Ctrl+L -> Clear scrollback, backend backlog, and shell buffer
        if (ctrl && !ev.shiftKey && ev.key.toLowerCase() === "l") {
          ev.preventDefault();
          clearScreen(true);
          return false;
        }

        return true;
      });

      const dataDisp = term.onData((data) => {
        if (isTauri) {
          void riffwaveApi.terminalWrite(sessionId, data);
        }
      });

      const resizeDisp = term.onResize(({ cols, rows }) => {
        syncPtySize(cols, rows);
      });

      // Right-click: copy if selected, otherwise paste (Windows Terminal / IDEA style)
      const onContextMenu = (e: MouseEvent) => {
        e.preventDefault();
        const sel = term.getSelection();
        if (sel) {
          void navigator.clipboard.writeText(sel).catch(() => {});
          term.clearSelection();
        } else if (isTauri) {
          void navigator.clipboard
            .readText()
            .then((text) => {
              if (text) void riffwaveApi.terminalWrite(sessionId, text);
            })
            .catch(() => {});
        }
      };
      el.addEventListener("contextmenu", onContextMenu);

      // Race-free attach & replay protocol:
      // 1. Register both event listeners first and buffer any live events arriving mid-attach.
      // 2. Call terminal_attach to mark attached (ending pre-attach DSR auto-reply) and fetch backlog + seq.
      // 3. Replay backlog, flush live events with seq > snap.seq, then stream directly.
      let mounted = true;
      let unlistenOutput: (() => void) | null = null;
      let unlistenExit: (() => void) | null = null;
      let attached = false;
      let exitedNotified = false;
      const pendingOutput: Array<{ seq: number; data: string }> = [];
      let pendingExit: { exitCode: number | null } | null = null;

      const emitExitOnce = (code: number | null) => {
        if (exitedNotified || !mounted) return;
        exitedNotified = true;
        term.writeln(
          `\r\n\x1b[90m[进程已退出${code !== null ? `，退出码 ${code}` : ""}]\x1b[0m`
        );
        onExitedRef.current?.(code ?? null);
      };

      if (isTauri) {
        void (async () => {
          const [fnOut, fnExit] = await Promise.all([
            listen<{ id: string; data: string; seq?: number }>("riffwave:terminal-output", (ev) => {
              if (!mounted || ev.payload.id !== sessionId) return;
              lastOutputAtRef.current = Date.now();
              if (!attached) {
                pendingOutput.push({
                  seq: typeof ev.payload.seq === "number" ? ev.payload.seq : Number.MAX_SAFE_INTEGER,
                  data: ev.payload.data,
                });
                return;
              }
              term.write(ev.payload.data);
            }),
            listen<{ id: string; exitCode: number | null }>("riffwave:terminal-exit", (ev) => {
              if (!mounted || ev.payload.id !== sessionId) return;
              if (!attached) {
                pendingExit = { exitCode: ev.payload.exitCode ?? null };
                return;
              }
              emitExitOnce(ev.payload.exitCode ?? null);
            }),
          ]);

          if (!mounted) {
            fnOut();
            fnExit();
            return;
          }
          unlistenOutput = fnOut;
          unlistenExit = fnExit;

          try {
            const snap = await riffwaveApi.terminalAttach(sessionId);
            if (!mounted) return;
            if (snap.backlog) {
              term.write(snap.backlog);
            }
            for (const item of pendingOutput) {
              if (item.seq > snap.seq && item.data) {
                term.write(item.data);
              }
            }
            pendingOutput.length = 0;
            attached = true;
            if (snap.exited) {
              emitExitOnce(snap.exitCode ?? null);
            } else if (pendingExit !== null) {
              const ex = pendingExit as { exitCode: number | null };
              emitExitOnce(ex.exitCode);
              pendingExit = null;
            }
          } catch {
            if (!mounted) return;
            for (const item of pendingOutput) {
              if (item.data) term.write(item.data);
            }
            pendingOutput.length = 0;
            attached = true;
            if (pendingExit !== null) {
              const ex = pendingExit as { exitCode: number | null };
              emitExitOnce(ex.exitCode);
              pendingExit = null;
            }
          }
        })();
      } else {
        term.writeln("\x1b[33m当前为浏览器预览模式，无法启动真实本地 PTY。\x1b[0m");
        term.writeln("请运行 \x1b[36mpnpm tauri dev\x1b[0m 启动桌面端以体验完整 ConPTY / Shell 终端。");
      }

      const ro = new ResizeObserver(() => {
        scheduleFit();
      });
      ro.observe(el);

      scheduleFit();
      const delayedFitTimer = window.setTimeout(() => scheduleFit(), 80);

      return () => {
        mounted = false;
        window.clearTimeout(delayedFitTimer);
        if (rafFitRef.current !== null) cancelAnimationFrame(rafFitRef.current);
        ro.disconnect();
        el.removeEventListener("contextmenu", onContextMenu);
        dataDisp.dispose();
        resizeDisp.dispose();
        unlistenOutput?.();
        unlistenExit?.();
        term.dispose();
        termRef.current = null;
        fitRef.current = null;
        searchRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sessionId, isTauri]);

    // Sync theme live without restarting shell
    useEffect(() => {
      if (!termRef.current) return;
      termRef.current.options.theme = buildXtermTheme(theme);
    }, [theme, themePreset]);

    // Sync font live without restarting shell
    useEffect(() => {
      const term = termRef.current;
      if (!term) return;
      term.options.fontFamily = resolveComputedMonoFont();
      term.options.fontSize = preferences.codeFontSize;
      term.options.fontWeight = String(preferences.codeFontWeight) as "300" | "400" | "500";
      scheduleFit();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [
      preferences.codeFont,
      preferences.cjkFont,
      preferences.codeFontSize,
      preferences.codeFontWeight,
      preferences.codeLineHeight,
    ]);

    // Refit and focus when revealed
    useEffect(() => {
      if (isVisible) {
        scheduleFit();
        if (isActive) {
          requestAnimationFrame(() => termRef.current?.focus());
        }
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isVisible, isActive]);

    return (
      <div
        className="flex-1 min-w-0 min-h-0 h-full w-full px-2 pt-1.5 pb-1 overflow-hidden"
        style={{ backgroundColor: "var(--code-bg)" }}
        onMouseDown={() => onFocusRef.current?.()}
      >
        <div ref={hostRef} className="w-full h-full" />
      </div>
    );
  }
);
