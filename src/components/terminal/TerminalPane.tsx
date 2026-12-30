import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { promptCommand } from "./terminalHistory";
import { ArrowDown } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { t } from "@/lib/i18n-core";
import { buildXtermTheme, resolveComputedMonoFont } from "@/lib/theme-colors";
import { riffwaveApi } from "@/lib/riffwave-api";

export interface TerminalPaneHandle {
  focus: () => void;
  clear: () => void;
  fit: () => void;
  search: (query: string, options: { caseSensitive: boolean; wholeWord: boolean }, direction: "next" | "prev" | "start") => void;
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
  onCommand?:(line:string)=>void;
  onFind?: () => void;
  onResults?: (index: number, count: number) => void;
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

export const TerminalPane = forwardRef<TerminalPaneHandle, TerminalPaneProps>(
  function TerminalPane(
    { sessionId, profileId, exited = false, isVisible, isActive = false, onFocus, onCommand, onFind, onResults, onExited },
    ref
  ) {
    const { theme, themePreset, preferences, isTauri, notify } = useWorkbench();
    const { tr } = useI18n();
    const [pendingPaste, setPendingPaste] = useState("");
    const [scrolledUp, setScrolledUp] = useState(false);
    const paneState = useRef({ isActive, isVisible, onFind, onResults, onCommand });
    paneState.current = { isActive, isVisible, onFind, onResults, onCommand };
    useEffect(() => {
      if (!isVisible || !isActive || exited) setPendingPaste("");
    }, [isVisible, isActive, exited, sessionId]);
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
      if (!exitedRef.current) void riffwaveApi.terminalResize(sessionId, cols, rows).catch(() => {
        lastPtySizeRef.current = null;
      });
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
        search: (query, options, direction) => {
          const addon = searchRef.current;
          if (!addon || !query) {
            addon?.clearDecorations();
            return;
          }
          const isLightCode = themePreset === "paper";
          const config = {
            ...options,
            incremental: direction === "start",
            decorations: isLightCode
              ? {
                  matchBackground: "rgba(200, 90, 50, 0.22)",
                  matchOverviewRuler: "#c85a32",
                  activeMatchBorder: "#b44d28",
                  activeMatchColorOverviewRuler: "#b44d28",
                }
              : {
                  matchBackground: "#896005",
                  matchOverviewRuler: "#e8b343",
                  activeMatchBorder: "#ff9740",
                  activeMatchColorOverviewRuler: "#ff9740",
                },
          };
          if (direction === "prev") addon.findPrevious(query, config);
          else addon.findNext(query, config);
        },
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
        scrollback: 15000,
        convertEol: false,
        allowProposedApi: true,
        theme: buildXtermTheme(theme, themePreset),
      });

      const fitAddon = new FitAddon();
      const searchAddon = new SearchAddon();
      const webLinksAddon = new WebLinksAddon((_ev, uri) => {
        try {
          const parsed = new URL(uri);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            void riffwaveApi.updaterOpenExternal(parsed.toString()).catch(() => {});
          }
        } catch {
          // ignore malformed URI
        }
      });
      term.loadAddon(fitAddon);
      term.loadAddon(searchAddon);
      term.loadAddon(webLinksAddon);

      term.open(el);
      termRef.current = term;
      fitRef.current = fitAddon;
      searchRef.current = searchAddon;

      const resultListener = searchAddon.onDidChangeResults(({ resultIndex, resultCount }) => {
        if (paneState.current.isActive && paneState.current.isVisible) paneState.current.onResults?.(resultIndex, resultCount);
      });
      let aboveBottom = false;
      const scrollListener = term.onScroll(() => {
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
          if (termRef.current === term && term.getSelection() === text) term.clearSelection();
        } catch {
          notify("warn", t("复制失败，已保留选区", "Copy failed; selection kept"));
        }
      };
      const paste = (text: string) => {
        if (!text || !isTauri || exitedRef.current || termRef.current !== term || !paneState.current.isVisible) return;
        // 拦截换行和控制字符，避免直接在 Shell 中执行剪贴板里的多条命令。
        if (/[\x00-\x08\x0a-\x1f\x7f]/.test(text)) {
          setPendingPaste(text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ""));
        } else {
          term.paste(text);
        }
      };
      const readClipboard = async () => {
        try {
          const text = await navigator.clipboard.readText();
          if (paneState.current.isActive) paste(text);
        } catch {
          notify("warn", t("无法读取剪贴板，请检查剪贴板权限", "Unable to read clipboard; check permissions"));
        }
      };
      const onPaste = (event: ClipboardEvent) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        paste(event.clipboardData?.getData("text/plain") ?? "");
      };
      el.addEventListener("paste", onPaste, true);


      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== "keydown") return true;
        const ctrl = ev.ctrlKey || ev.metaKey;

        // Allow global terminal toggle shortcuts to bubble up
        if ((ctrl && ev.key === "`") || (ev.altKey && ev.key === "F12")) {
          return false;
        }

        // 仅读取普通屏幕上已有提示符的回显行，不记录逐键输入或密码提示。
        if(ev.key==="Enter" && !ev.isComposing && !ctrl && term.buffer.active.type==="normal"){
          const b=term.buffer.active;
          const line=b.getLine(b.baseY+b.cursorY);
          if(line && !line.isWrapped){
            const cmd=promptCommand(line.translateToString(true));
            if(cmd) paneState.current.onCommand?.(cmd);
          }
        }
        const key = ev.key.toLowerCase();
        if (ctrl && key === "f") {
          ev.preventDefault();
          ev.stopPropagation();
          paneState.current.onFind?.();
          return false;
        }
        if (ctrl && key === "c" && (ev.shiftKey || term.hasSelection())) {
          ev.preventDefault();
          void copySelection();
          return false;
        }
        if (ctrl && key === "v") {
          ev.preventDefault();
          void readClipboard();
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
        if (isTauri && !exitedRef.current) {
          void riffwaveApi.terminalWrite(sessionId, data).catch(() => {
            if (termRef.current === term && !exitedRef.current) notify("warn", t("终端写入失败，请检查会话状态", "Terminal write failed; check session status"));
          });
        }
      });

      const resizeDisp = term.onResize(({ cols, rows }) => {
        syncPtySize(cols, rows);
      });

      // Right-click: copy if selected, otherwise paste (Windows Terminal / IDEA style)
      const onContextMenu = (e: MouseEvent) => {
        e.preventDefault();
        onFocusRef.current?.();
        if (term.hasSelection()) void copySelection();
        else if (isTauri) void readClipboard();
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
          `\r\n\x1b[90m[${t(
            `进程已退出${code !== null ? `，退出码 ${code}` : ""}`,
            `Process exited${code !== null ? ` (code ${code})` : ""}`
          )}]\x1b[0m`
        );
        onExitedRef.current?.(code ?? null);
      };

      if (isTauri) {
        void (async () => {
          let fnOut: (() => void) | null = null;
          let fnExit: (() => void) | null = null;
          try {
            fnOut = await listen<{ id: string; data: string; seq?: number }>("riffwave:terminal-output", (ev) => {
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
            });
            fnExit = await listen<{ id: string; exitCode: number | null }>("riffwave:terminal-exit", (ev) => {
              if (!mounted || ev.payload.id !== sessionId) return;
              if (!attached) {
                pendingExit = { exitCode: ev.payload.exitCode ?? null };
                return;
              }
              emitExitOnce(ev.payload.exitCode ?? null);
            });
          } catch {
            fnOut?.();
            fnExit?.();
            return;
          }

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
        term.writeln(`\x1b[33m${t("当前为浏览器预览模式，无法启动真实本地 PTY。", "Browser preview mode cannot spawn a local PTY.")}\x1b[0m`);
        term.writeln(
          t(
            "请运行 \x1b[36mpnpm tauri dev\x1b[0m 启动桌面端以体验完整 ConPTY / Shell 终端。",
            "Run \x1b[36mpnpm tauri dev\x1b[0m to use the full desktop ConPTY / Shell terminal."
          )
        );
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
        el.removeEventListener("paste", onPaste, true);
        resultListener.dispose();
        scrollListener.dispose();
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
      if (termRef.current) {
        termRef.current.options.theme = buildXtermTheme(theme, themePreset);
      }
      const onThemeApplied = (ev: Event) => {
        if (!termRef.current) return;
        const detail = (ev as CustomEvent<{ mode?: "dark" | "light"; preset?: typeof themePreset }>).detail;
        termRef.current.options.theme = buildXtermTheme(detail?.mode ?? theme, detail?.preset ?? themePreset);
      };
      window.addEventListener("riffwave:theme-applied", onThemeApplied);
      return () => window.removeEventListener("riffwave:theme-applied", onThemeApplied);
    }, [theme, themePreset]);

    // Sync font live without restarting shell
    useEffect(() => {
      const term = termRef.current;
      if (!term) return;
      term.options.fontFamily = resolveComputedMonoFont();
      term.options.fontSize = preferences.codeFontSize;
      term.options.lineHeight = Math.min(1.5, Math.max(1.15, preferences.codeLineHeight - 0.25));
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
        className="relative flex-1 min-w-0 min-h-0 h-full w-full px-2 pt-1.5 pb-1 overflow-hidden"
        style={{ backgroundColor: "var(--code-bg)" }}
        onMouseDown={() => onFocusRef.current?.()}
      >
        <div ref={hostRef} className="w-full h-full" />
        {scrolledUp && !pendingPaste && (
          <button className="rw-btn absolute z-10 bottom-3 right-5 text-caption shadow-md"
            onClick={() => { termRef.current?.scrollToBottom(); termRef.current?.focus(); }}>
            <ArrowDown className="w-3 h-3" />{tr("回到最新输出", "Scroll to Bottom")}
          </button>
        )}
        {pendingPaste && (
          <div className="absolute inset-0 z-20 flex items-center justify-center p-2" style={{ backgroundColor: "var(--backdrop-color)" }}>
            <div role="dialog" aria-label={tr("确认终端粘贴", "Confirm Terminal Paste")} className="rw-paste w-[540px] max-w-full max-h-full overflow-auto rw-scroll bg-[var(--bg-elevated)] border border-[var(--border-default)] rounded-[var(--radius-md)] p-3 text-footnote"
              onKeyDown={(e) => {
                if (e.key === "Escape") { setPendingPaste(""); termRef.current?.focus(); }
              }}>
              <strong>{tr("剪贴板含换行或控制字符，粘贴后可能直接执行命令", "Clipboard contains newlines or control characters that may execute commands immediately")}</strong>
              <pre className="my-2 max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono-code text-caption bg-[var(--bg-inset)] p-2">{pendingPaste}</pre>
              <div className="flex items-center justify-end gap-2 flex-wrap">
                <button autoFocus className="rw-btn" onClick={() => { setPendingPaste(""); termRef.current?.focus(); }}>{tr("取消", "Cancel")}</button>
                <button className="rw-btn" onClick={() => {
                  if (!exited && isActive) termRef.current?.paste(pendingPaste.replace(/[\r\n]+/g, " ").trimEnd());
                  setPendingPaste(""); termRef.current?.focus();
                }}>{tr("合并为单行", "Paste as Single Line")}</button>
                <button className="rw-btn rw-btn-primary" onClick={() => {
                  if (!exited && isActive) termRef.current?.paste(pendingPaste);
                  setPendingPaste(""); termRef.current?.focus();
                }}>{tr("保留换行粘贴", "Paste Multiline")}</button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }
);
