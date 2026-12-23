import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import Editor from "@monaco-editor/react";
import type * as Monaco from "monaco-editor";
import {
  ArrowLeft,
  ArrowRight,
  GitCompareArrows,
  History,
  Loader2,
  RotateCcw,
  Save,
  Sparkles,
  Wand2,
  WrapText,
  X,
} from "lucide-react";
import { Kbd } from "@/components/ui";
import { resolveFormatOptionsForLanguage, useWorkbench } from "@/context/WorkbenchContext";
import { isAbsoluteFilePath, splitFileForFs } from "@/lib/file-path";
import { isImeComposing } from "@/lib/keyboard";
import {
  initMonaco,
  mapToMonacoLanguage,
  monaco as monacoApi,
  resolveComputedMonoFont,
  syncMonacoTheme,
} from "@/lib/monaco";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { SymbolItem, SymbolLocation } from "@/types/riffwave";
import type { EditorBufferState } from "./types";
import type { UnifiedCodeEditorHandle } from "./UnifiedCodeEditor";

export interface AskAiSelectionPayload {
  path: string;
  startLine: number;
  endLine: number;
  excerpt: string;
  language: string;
}

export interface MonacoCodeEditorProps {
  workspacePath: string;
  filePath: string;
  buffer: EditorBufferState | undefined;
  highlightLine: number | null;
  jumpTarget: { line: number; col?: number; token: number } | null;
  saving: boolean;
  isFocusedPane: boolean;
  onFocusPane: () => void;
  onChangeDraft: (nextText: string) => void;
  onSave: () => void;
  onRevert: () => void;
  onCompareWithSaved: () => void;
  onCompareWithGitHead: () => void;
  onOpenLocation: (path: string, opts?: { line?: number; col?: number }) => void;
  onBeforeJump?: (from: { path: string; line: number; col: number }) => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  onActiveSymbolChange?: (symbol: string | null) => void;
  onCursorReport?: (info: { line: number; col: number; totalLines: number; eol: "LF" | "CRLF" }) => void;
  onBlurEditor?: () => void;
  onHandoffToAi: () => void;
  onAskAiSelection?: (payload: AskAiSelectionPayload) => void;
  onNotify: (
    tone: "info" | "success" | "warn" | "error",
    title: string,
    detail?: string
  ) => void;
}

function mapSymbolKind(kind: string): Monaco.languages.SymbolKind {
  switch (kind) {
    case "class":
    case "struct":
    case "trait":
      return monacoApi.languages.SymbolKind.Class;
    case "interface":
      return monacoApi.languages.SymbolKind.Interface;
    case "enum":
      return monacoApi.languages.SymbolKind.Enum;
    case "method":
      return monacoApi.languages.SymbolKind.Method;
    case "constant":
      return monacoApi.languages.SymbolKind.Constant;
    case "type":
      return monacoApi.languages.SymbolKind.TypeParameter;
    default:
      return monacoApi.languages.SymbolKind.Function;
  }
}

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```[\w#+.-]*\r?\n([\s\S]*?)\r?\n```$/);
  return match ? match[1] : trimmed;
}

const NAV_CONTROL_KEYWORDS = new Set([
  "if", "else", "for", "while", "switch", "case", "default", "catch", "try",
  "finally", "return", "new", "throw", "do", "break", "continue", "class",
  "interface", "extends", "implements", "public", "private", "protected",
  "static", "final", "void", "boolean", "int", "long", "double", "float",
  "char", "byte", "short", "package", "import", "true", "false", "null",
  "const", "let", "var", "function", "async", "await", "export", "from",
  "typeof", "instanceof", "fn", "pub", "impl", "struct", "enum", "trait",
  "match", "def", "None", "True", "False", "undefined",
]);

function isNavigableWord(word: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(word) && !NAV_CONTROL_KEYWORDS.has(word);
}

function extractQualifierBeforeWord(lineContent: string, startCol1Based: number): string | null {
  const before = lineContent.slice(0, Math.max(0, startCol1Based - 1)).trimEnd();
  let sepLen = 0;
  if (before.endsWith(".") && !before.endsWith("..")) sepLen = 1;
  else if (before.endsWith("::") || before.endsWith("->")) sepLen = 2;
  if (sepLen === 0) return null;
  const stem = before.slice(0, -sepLen).trimEnd();
  const m = stem.match(/([A-Za-z_$][A-Za-z0-9_$]*)$/);
  return m ? m[1] : null;
}

function symbolKindBadge(kind: SymbolLocation["kind"]): { label: string; color: string } {
  switch (kind) {
    case "class":
    case "struct":
    case "trait":
      return { label: "C", color: "var(--syn-type)" };
    case "interface":
      return { label: "I", color: "var(--accent-cyan)" };
    case "enum":
      return { label: "E", color: "var(--status-warn)" };
    case "method":
      return { label: "M", color: "var(--syn-fn)" };
    case "function":
      return { label: "F", color: "var(--syn-fn)" };
    case "constant":
      return { label: "K", color: "var(--syn-num)" };
    case "variable":
      return { label: "V", color: "var(--text-muted)" };
    default:
      return { label: "•", color: "var(--text-muted)" };
  }
}

export const MonacoCodeEditor = forwardRef<UnifiedCodeEditorHandle, MonacoCodeEditorProps>(
  function MonacoCodeEditor(
    {
      workspacePath,
      filePath,
      buffer,
      highlightLine,
      jumpTarget,
      saving,
      onFocusPane,
      onChangeDraft,
      onSave,
      onRevert,
      onCompareWithSaved,
      onCompareWithGitHead,
      onOpenLocation,
      onBeforeJump,
      canGoBack = false,
      canGoForward = false,
      onGoBack,
      onGoForward,
      onActiveSymbolChange,
      onCursorReport,
      onBlurEditor,
      onHandoffToAi,
      onAskAiSelection,
      onNotify,
    },
    ref
  ) {
    const { theme, themePreset, preferences, providers } = useWorkbench();
    const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
    const disposablesRef = useRef<Monaco.IDisposable[]>([]);
    const symbolsCacheRef = useRef<SymbolItem[]>([]);
    const decorationsRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
    const highlightDecRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
    const ctrlHoverDecRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
    const symbolPickerRef = useRef<HTMLDivElement>(null);

    const [wordWrap, setWordWrap] = useState(false);
    const [formatting, setFormatting] = useState(false);
    const [symbolResults, setSymbolResults] = useState<{ title: string; items: SymbolLocation[] } | null>(null);
    const [activeSymbolIdx, setActiveSymbolIdx] = useState(0);

    // Inline AI Edit (Ctrl+I) state
    const [inlineOpen, setInlineOpen] = useState(false);
    const [inlinePrompt, setInlinePrompt] = useState("");
    const [inlineBusy, setInlineBusy] = useState(false);
    const [inlineReviewing, setInlineReviewing] = useState(false);
    const inlineRangeRef = useRef<Monaco.IRange | null>(null);
    const inlineInputRef = useRef<HTMLInputElement>(null);

    const language = buffer?.language || "text";
    const monacoLang = useMemo(() => mapToMonacoLanguage(filePath, language), [filePath, language]);
    const isReadOnly = Boolean(buffer?.readOnly || buffer?.blockedReason);
    const draftText = buffer?.loaded ? buffer.draftContent : "";
    const isDirty = Boolean(buffer?.loaded && !isReadOnly && buffer.draftContent !== buffer.savedContent);

    const readyProvider = useMemo(
      () =>
        providers.find(
          (p) => p.enabled && (p.hasApiKey || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(p.baseUrl))
        ),
      [providers]
    );

    // Keep latest callbacks in refs for Monaco event listeners & commands
    const latestRef = useRef({
      onSave,
      onAskAiSelection,
      onOpenLocation,
      onBeforeJump,
      onActiveSymbolChange,
      onCursorReport,
      onBlurEditor,
      onNotify,
      workspacePath,
      filePath,
      language,
      preferences,
      inlineReviewing,
      lookupSymbol: null as null | ((mode: "definition" | "usages", override?: { position: Monaco.IPosition; word: string; qualifier: string | null }) => Promise<void>),
    });
    latestRef.current = {
      onSave,
      onAskAiSelection,
      onOpenLocation,
      onBeforeJump,
      onActiveSymbolChange,
      onCursorReport,
      onBlurEditor,
      onNotify,
      workspacePath,
      filePath,
      language,
      preferences,
      inlineReviewing,
      lookupSymbol: latestRef.current.lookupSymbol,
    };

    useEffect(() => {
      initMonaco();
      syncMonacoTheme(theme);
    }, [theme, themePreset]);

    useEffect(() => {
      return () => {
        for (const d of disposablesRef.current) d.dispose();
        disposablesRef.current = [];
      };
    }, []);

    // Load symbols lazily in background for breadcrumb tracking
    useEffect(() => {
      if (!buffer?.loaded || !draftText) {
        symbolsCacheRef.current = [];
        onActiveSymbolChange?.(null);
        return;
      }
      let cancelled = false;
      const timer = window.setTimeout(() => {
        void riffwaveApi
          .getFileSymbols(draftText, language)
          .then((items) => {
            if (!cancelled) symbolsCacheRef.current = items;
          })
          .catch(() => {
            if (!cancelled) symbolsCacheRef.current = [];
          });
      }, 300);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [buffer?.loaded, draftText, language, onActiveSymbolChange]);

    const triggerAskAi = useCallback(() => {
      const editor = editorRef.current;
      const model = editor?.getModel();
      if (!editor || !model) {
        onHandoffToAi();
        return;
      }
      const sel = editor.getSelection();
      let startLine: number;
      let endLine: number;
      let excerpt: string;
      if (sel && !sel.isEmpty()) {
        startLine = sel.startLineNumber;
        endLine = sel.endLineNumber;
        excerpt = model.getValueInRange(sel);
      } else {
        const cur = editor.getPosition()?.lineNumber ?? 1;
        startLine = Math.max(1, cur - 15);
        endLine = Math.min(model.getLineCount(), cur + 25);
        excerpt = model.getValueInRange({
          startLineNumber: startLine,
          startColumn: 1,
          endLineNumber: endLine,
          endColumn: model.getLineMaxColumn(endLine),
        });
      }
      if (latestRef.current.onAskAiSelection) {
        latestRef.current.onAskAiSelection({
          path: latestRef.current.filePath,
          startLine,
          endLine,
          excerpt: excerpt.slice(0, 8000),
          language: latestRef.current.language,
        });
      } else {
        onHandoffToAi();
      }
    }, [onHandoffToAi]);

    const openInlineEdit = useCallback(() => {
      const editor = editorRef.current;
      const model = editor?.getModel();
      if (!editor || !model || isReadOnly) return;
      const sel = editor.getSelection();
      if (sel && !sel.isEmpty()) {
        inlineRangeRef.current = sel;
      } else {
        const line = editor.getPosition()?.lineNumber ?? 1;
        inlineRangeRef.current = {
          startLineNumber: line,
          startColumn: 1,
          endLineNumber: line,
          endColumn: model.getLineMaxColumn(line),
        };
      }
      setInlinePrompt("");
      setInlineOpen(true);
      requestAnimationFrame(() => inlineInputRef.current?.focus());
    }, [isReadOnly]);

    const acceptInlineEdit = useCallback(() => {
      decorationsRef.current?.clear();
      setInlineReviewing(false);
      editorRef.current?.focus();
    }, []);

    const rejectInlineEdit = useCallback(() => {
      decorationsRef.current?.clear();
      setInlineReviewing(false);
      editorRef.current?.trigger("rw-inline-ai", "undo", null);
      editorRef.current?.focus();
    }, []);

    const submitInlineEdit = useCallback(async () => {
      const editor = editorRef.current;
      const model = editor?.getModel();
      const range = inlineRangeRef.current;
      const instruction = inlinePrompt.trim();
      if (!editor || !model || !range || !instruction || inlineBusy) return;
      if (!readyProvider) {
        onNotify("warn", "尚未配置可用模型", "请先在「设置 → 模型与路由」配置 API Key。");
        return;
      }

      const selectedText = model.getValueInRange(range);
      const contextStart = Math.max(1, range.startLineNumber - 10);
      const contextEnd = Math.min(model.getLineCount(), range.endLineNumber + 10);
      const surrounding = model.getValueInRange({
        startLineNumber: contextStart,
        startColumn: 1,
        endLineNumber: contextEnd,
        endColumn: model.getLineMaxColumn(contextEnd),
      });

      setInlineBusy(true);
      try {
        const res = await riffwaveApi.sendAiPrompt({
          workspacePath,
          sessionId: `inline-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          engineId: "direct_chat",
          providerId: readyProvider.id,
          model: readyProvider.defaultModel,
          useWorktree: false,
          permissionMode: "read_only",
          maxSteps: 1,
          systemPrompt:
            "You are an inline code editor. Return ONLY the raw replacement code for the target snippet with NO markdown code fences and NO explanation.",
          prompt: `File: ${filePath} (${language})\n\nInstruction: ${instruction}\n\nTarget snippet to replace:\n${selectedText}\n\nSurrounding context (read-only reference):\n${surrounding}`,
        });

        const replacement = stripMarkdownFences(res.reply);
        if (!replacement && selectedText) {
          onNotify("warn", "AI 未返回有效替换代码");
          return;
        }

        editor.executeEdits("rw-inline-ai", [
          { range, text: replacement, forceMoveMarkers: true },
        ]);
        const newEndLine = range.startLineNumber + replacement.split("\n").length - 1;
        decorationsRef.current?.set([
          {
            range: {
              startLineNumber: range.startLineNumber,
              startColumn: 1,
              endLineNumber: newEndLine,
              endColumn: 1,
            },
            options: {
              isWholeLine: true,
              className: "rw-monaco-ai-add",
            },
          },
        ]);
        setInlineOpen(false);
        setInlineReviewing(true);
        editor.focus();
      } catch (err) {
        onNotify("error", "内联 AI 编辑失败", err instanceof Error ? err.message : String(err));
      } finally {
        setInlineBusy(false);
      }
    }, [filePath, inlineBusy, inlinePrompt, language, onNotify, readyProvider, workspacePath]);

    // Accept (Tab) / Reject (Esc) shortcuts while inline AI review bar is open
    useEffect(() => {
      if (!inlineReviewing) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Tab") {
          e.preventDefault();
          acceptInlineEdit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          rejectInlineEdit();
        }
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, [acceptInlineEdit, inlineReviewing, rejectInlineEdit]);

    const runFormat = useCallback(async () => {
      const editor = editorRef.current;
      if (!editor || isReadOnly || formatting) return;
      setFormatting(true);
      try {
        await editor.getAction("editor.action.formatDocument")?.run();
      } finally {
        setFormatting(false);
      }
    }, [formatting, isReadOnly]);

    const lookupSymbol = useCallback(
      async (
        mode: "definition" | "usages",
        override?: { position: Monaco.IPosition; word: string; qualifier: string | null }
      ) => {
        const editor = editorRef.current;
        const model = editor?.getModel();
        const pos = override?.position ?? editor?.getPosition();
        if (!editor || !model || !pos) return;

        let symbol = override?.word;
        let qualifier = override?.qualifier ?? null;
        if (!symbol) {
          const word = model.getWordAtPosition(pos);
          if (!word?.word) {
            latestRef.current.onNotify("info", "请将光标放在方法或符号名称上");
            return;
          }
          symbol = word.word;
          qualifier = extractQualifierBeforeWord(model.getLineContent(pos.lineNumber), word.startColumn);
        }

        const navigateToHit = (hit: SymbolLocation) => {
          latestRef.current.onBeforeJump?.({
            path: latestRef.current.filePath,
            line: pos.lineNumber,
            col: pos.column,
          });
          if (hit.path === latestRef.current.filePath) {
            editor.setPosition({ lineNumber: hit.line, column: hit.col || 1 });
            editor.revealLineInCenter(hit.line);
            editor.focus();
          } else {
            latestRef.current.onOpenLocation(hit.path, { line: hit.line, col: hit.col || 1 });
          }
        };

        if (!workspacePath.trim() || isAbsoluteFilePath(filePath)) {
          latestRef.current.onNotify("info", "跨文件跳转定义与引用需要先打开所在项目目录");
          return;
        }

        if (mode === "usages") {
          const usages = await riffwaveApi.findSymbolUsages(workspacePath, symbol, 120);
          if (usages.length === 0) {
            latestRef.current.onNotify("info", "未找到引用", symbol);
            return;
          }
          if (usages.length === 1) {
            navigateToHit(usages[0]);
            return;
          }
          setActiveSymbolIdx(0);
          setSymbolResults({ title: `引用 · ${symbol} (${usages.length})`, items: usages });
          return;
        }

        const defs = await riffwaveApi.findSymbolDefinitions(
          workspacePath,
          symbol,
          filePath,
          qualifier
        );

        // IDEA convention: Ctrl+Click directly on a declaration jumps to its usages
        if (defs.length === 1 && defs[0].path === filePath && defs[0].line === pos.lineNumber) {
          const usages = await riffwaveApi.findSymbolUsages(workspacePath, symbol, 120);
          const others = usages.filter(
            (u) => !(u.path === filePath && u.line === pos.lineNumber)
          );
          if (others.length === 1) {
            navigateToHit(others[0]);
            return;
          }
          if (others.length > 1) {
            setActiveSymbolIdx(0);
            setSymbolResults({
              title: `调用处 · ${symbol} (${others.length})`,
              items: others,
            });
            return;
          }
          latestRef.current.onNotify("info", "当前位置即为唯一声明，暂无其他调用", symbol);
          return;
        }

        if (defs.length === 0) {
          latestRef.current.onNotify("info", "未找到定义", `${symbol}（可尝试查找引用）`);
          return;
        }
        if (defs.length === 1) {
          navigateToHit(defs[0]);
          return;
        }
        setActiveSymbolIdx(0);
        setSymbolResults({
          title: `选择定义 · ${symbol} (${defs.length})`,
          items: defs,
        });
      },
      [filePath, workspacePath]
    );
    latestRef.current.lookupSymbol = lookupSymbol;

    // Keyboard navigation & click-outside close for symbol picker
    useEffect(() => {
      if (!symbolResults) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          setSymbolResults(null);
          editorRef.current?.focus();
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          setActiveSymbolIdx((i) => (i + 1) % symbolResults.items.length);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          setActiveSymbolIdx((i) => (i - 1 + symbolResults.items.length) % symbolResults.items.length);
        } else if (e.key === "Enter") {
          e.preventDefault();
          const hit = symbolResults.items[activeSymbolIdx];
          if (hit) {
            setSymbolResults(null);
            const curPos = editorRef.current?.getPosition();
            if (curPos) {
              latestRef.current.onBeforeJump?.({
                path: filePath,
                line: curPos.lineNumber,
                col: curPos.column,
              });
            }
            if (hit.path === filePath && editorRef.current) {
              editorRef.current.setPosition({ lineNumber: hit.line, column: hit.col || 1 });
              editorRef.current.revealLineInCenter(hit.line);
              editorRef.current.focus();
            } else {
              onOpenLocation(hit.path, { line: hit.line, col: hit.col || 1 });
            }
          }
        }
      };
      const onPointerDown = (e: PointerEvent) => {
        if (symbolPickerRef.current && !symbolPickerRef.current.contains(e.target as Node)) {
          setSymbolResults(null);
        }
      };
      window.addEventListener("keydown", onKey, true);
      window.addEventListener("pointerdown", onPointerDown);
      return () => {
        window.removeEventListener("keydown", onKey, true);
        window.removeEventListener("pointerdown", onPointerDown);
      };
    }, [activeSymbolIdx, filePath, onOpenLocation, symbolResults]);

    // Clear Ctrl-hover underline when Ctrl/Meta key released or window loses focus
    useEffect(() => {
      const clearHover = () => ctrlHoverDecRef.current?.clear();
      const onKeyUp = (e: KeyboardEvent) => {
        if (e.key === "Control" || e.key === "Meta") clearHover();
      };
      window.addEventListener("keyup", onKeyUp);
      window.addEventListener("blur", clearHover);
      return () => {
        window.removeEventListener("keyup", onKeyUp);
        window.removeEventListener("blur", clearHover);
      };
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        openFind: () => editorRef.current?.trigger("rw", "actions.find", null),
        openReplace: () => editorRef.current?.trigger("rw", "editor.action.startFindReplaceAction", null),
        openGoToLine: () => editorRef.current?.trigger("rw", "editor.action.gotoLine", null),
        openOutline: () => editorRef.current?.trigger("rw", "editor.action.quickOutline", null),
        goToDefinition: () => void lookupSymbol("definition"),
        findUsages: () => void lookupSymbol("usages"),
        formatDocument: () => void runFormat(),
        save: () => latestRef.current.onSave(),
        jumpToLine: (line: number, col?: number) => {
          const editor = editorRef.current;
          if (!editor) return;
          editor.setPosition({ lineNumber: Math.max(1, line), column: Math.max(1, col ?? 1) });
          editor.revealLineInCenter(Math.max(1, line));
          editor.focus();
        },
        focus: () => editorRef.current?.focus(),
      }),
      [lookupSymbol, runFormat]
    );

    // Respond to jumpTarget / highlightLine props
    useEffect(() => {
      const editor = editorRef.current;
      if (!editor || !jumpTarget) return;
      editor.setPosition({ lineNumber: Math.max(1, jumpTarget.line), column: Math.max(1, jumpTarget.col ?? 1) });
      editor.revealLineInCenter(Math.max(1, jumpTarget.line));
    }, [jumpTarget]);

    useEffect(() => {
      const col = highlightDecRef.current;
      if (!col) return;
      if (!highlightLine) {
        col.clear();
        return;
      }
      col.set([
        {
          range: { startLineNumber: highlightLine, startColumn: 1, endLineNumber: highlightLine, endColumn: 1 },
          options: { isWholeLine: true, className: "rw-monaco-ai-add" },
        },
      ]);
    }, [highlightLine]);

    const fontFamily = useMemo(
      () => resolveComputedMonoFont(),
      [preferences.codeFont, preferences.cjkFont]
    );

    const options = useMemo<Monaco.editor.IStandaloneEditorConstructionOptions>(
      () => ({
        readOnly: isReadOnly,
        fontFamily,
        fontSize: preferences.codeFontSize,
        lineHeight: Math.round(preferences.codeFontSize * preferences.codeLineHeight),
        fontWeight: String(preferences.codeFontWeight),
        fontLigatures: preferences.codeLigatures,
        stickyScroll: { enabled: true },
        minimap: { enabled: true, renderCharacters: false, maxColumn: 80 },
        smoothScrolling: true,
        cursorSmoothCaretAnimation: "on",
        bracketPairColorization: { enabled: true },
        automaticLayout: true,
        tabSize: preferences.tabSize,
        insertSpaces: preferences.insertSpaces,
        multiCursorModifier: "alt",
        scrollBeyondLastLine: false,
        padding: { top: 10, bottom: 16 },
        renderLineHighlight: "line",
        wordWrap: wordWrap ? "on" : "off",
      }),
      [
        fontFamily,
        isReadOnly,
        preferences.codeFontSize,
        preferences.codeFontWeight,
        preferences.codeLigatures,
        preferences.codeLineHeight,
        preferences.insertSpaces,
        preferences.tabSize,
        wordWrap,
      ]
    );

    return (
      <div
        className="relative flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden"
        style={{ backgroundColor: "var(--bg-canvas)" }}
        onMouseDown={onFocusPane}
      >
        {/* Slim Editor Action Toolbar */}
        <div
          className="h-9 px-3 border-b flex items-center justify-between gap-2 shrink-0 select-none"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-1.5 min-w-0 text-caption font-mono-code text-[var(--text-muted)]">
            <div className="flex items-center gap-0.5 mr-1 shrink-0">
              <button
                type="button"
                disabled={!canGoBack}
                onClick={onGoBack}
                className="rw-btn rw-btn-ghost p-1"
                title="后退到上一个位置 (Alt+← 或鼠标侧键)"
                aria-label="后退"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={!canGoForward}
                onClick={onGoForward}
                className="rw-btn rw-btn-ghost p-1"
                title="前进到下一个位置 (Alt+→ 或鼠标侧键)"
                aria-label="前进"
              >
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
            <span className="uppercase text-[var(--text-secondary)]">{language}</span>
            {isDirty && (
              <span className="inline-flex items-center gap-1 text-[var(--accent-primary)]">
                <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: "var(--accent-primary)" }} />
                未保存
              </span>
            )}
            {isReadOnly && <span>只读</span>}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setWordWrap((v) => !v)}
              className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption"
              style={wordWrap ? { color: "var(--accent-primary)" } : undefined}
              title="切换自动换行"
            >
              <WrapText className="w-3.5 h-3.5" />
            </button>
            {!isReadOnly && (
              <button
                type="button"
                disabled={formatting}
                onClick={() => void runFormat()}
                className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
                title="格式化文档 (Shift+Alt+F)"
              >
                <Wand2 className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">格式化</span>
              </button>
            )}
            <button
              type="button"
              onClick={onCompareWithSaved}
              className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
              title="与磁盘已保存版本对比"
            >
              <GitCompareArrows className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">对比保存</span>
            </button>
            <button
              type="button"
              onClick={onCompareWithGitHead}
              className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
              title="与 Git HEAD 对比"
            >
              <History className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">HEAD</span>
            </button>
            {isDirty && !isReadOnly && (
              <button
                type="button"
                onClick={onRevert}
                className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption text-[var(--status-warn)]"
                title="还原为磁盘内容"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            )}
            {!isReadOnly && (
              <button
                type="button"
                disabled={saving || !isDirty}
                onClick={onSave}
                className="rw-btn py-0.5 px-2 text-caption"
                title="保存文件 (Ctrl+S)"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{saving ? "保存中" : "保存"}</span>
              </button>
            )}
            {!isReadOnly && (
              <button
                type="button"
                onClick={openInlineEdit}
                className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption text-[var(--accent-primary)]"
                title="内联 AI 编辑 (Ctrl+I)"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span className="hidden md:inline">AI 编辑</span>
              </button>
            )}
            <button
              type="button"
              onClick={triggerAskAi}
              className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
              title="将选中代码发送到 AI Studio (Ctrl+L)"
            >
              <Sparkles className="w-3 h-3" />
              <span className="hidden lg:inline">问 AI</span>
            </button>
          </div>
        </div>

        {/* Inline AI Edit Floating Bar (Ctrl+I) */}
        {inlineOpen && (
          <div
            className="absolute top-12 left-1/2 -translate-x-1/2 z-30 w-[520px] max-w-[92%] rounded-[var(--radius-md)] border p-2 flex items-center gap-2 rw-popover"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--accent-primary)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <Sparkles className="w-4 h-4 text-[var(--accent-primary)] shrink-0 ml-1" />
            <input
              ref={inlineInputRef}
              type="text"
              value={inlinePrompt}
              disabled={inlineBusy}
              onChange={(e) => setInlinePrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setInlineOpen(false);
                  editorRef.current?.focus();
                } else if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  void submitInlineEdit();
                }
              }}
              placeholder="描述如何修改选中代码（Enter 生成，Esc 取消）…"
              className="flex-1 bg-transparent border-0 outline-none text-body-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            <button
              type="button"
              disabled={inlineBusy || !inlinePrompt.trim()}
              onClick={() => void submitInlineEdit()}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-caption shrink-0"
            >
              {inlineBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "生成"}
            </button>
            <button
              type="button"
              onClick={() => {
                setInlineOpen(false);
                editorRef.current?.focus();
              }}
              className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label="关闭内联编辑"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Inline AI Diff Review Bar (Tab Accept / Esc Reject) */}
        {inlineReviewing && (
          <div
            className="absolute bottom-4 left-1/2 -translate-x-1/2 z-30 rounded-full border px-3.5 py-1.5 flex items-center gap-2.5 rw-popover-up"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <span className="text-footnote font-medium text-[var(--text-primary)]">AI 修改已应用</span>
            <button
              type="button"
              onClick={acceptInlineEdit}
              className="rw-btn rw-btn-primary py-0.5 px-2.5 text-caption rounded-full"
            >
              <span>接受</span>
              <Kbd>Tab</Kbd>
            </button>
            <button
              type="button"
              onClick={rejectInlineEdit}
              className="rw-btn rw-btn-danger py-0.5 px-2.5 text-caption rounded-full"
            >
              <span>拒绝</span>
              <Kbd>Esc</Kbd>
            </button>
          </div>
        )}

        {/* Multi-hit Definition / References Popover (IDEA Style) */}
        {symbolResults && (
          <div
            ref={symbolPickerRef}
            className="absolute right-4 top-12 z-30 w-[440px] max-w-[92%] rounded-[var(--radius-md)] border overflow-hidden rw-popover-right"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <div className="px-3 py-2 border-b flex items-center justify-between text-caption font-semibold text-[var(--text-secondary)]" style={{ borderColor: "var(--border-subtle)" }}>
              <span>{symbolResults.title}</span>
              <span className="flex items-center gap-2 text-micro font-normal text-[var(--text-muted)]">
                <span>↑↓ 选择 · Enter 跳转 · Esc 关闭</span>
                <button type="button" onClick={() => setSymbolResults(null)} className="cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            </div>
            <div className="max-h-[280px] overflow-y-auto rw-scroll p-1.5 space-y-0.5">
              {symbolResults.items.map((hit, idx) => {
                const badge = symbolKindBadge(hit.kind);
                const normPath = hit.path.replace(/\\/g, "/");
                const lastSlash = normPath.lastIndexOf("/");
                const fileName = lastSlash >= 0 ? normPath.slice(lastSlash + 1) : normPath;
                const dirPath = lastSlash >= 0 ? normPath.slice(0, lastSlash) : "";
                const active = idx === activeSymbolIdx;
                return (
                  <button
                    key={`${hit.path}-${hit.line}-${idx}`}
                    type="button"
                    onMouseEnter={() => setActiveSymbolIdx(idx)}
                    onClick={() => {
                      setSymbolResults(null);
                      const curPos = editorRef.current?.getPosition();
                      if (curPos) {
                        latestRef.current.onBeforeJump?.({
                          path: filePath,
                          line: curPos.lineNumber,
                          col: curPos.column,
                        });
                      }
                      if (hit.path === filePath && editorRef.current) {
                        editorRef.current.setPosition({ lineNumber: hit.line, column: hit.col || 1 });
                        editorRef.current.revealLineInCenter(hit.line);
                        editorRef.current.focus();
                      } else {
                        onOpenLocation(hit.path, { line: hit.line, col: hit.col || 1 });
                      }
                    }}
                    className="w-full text-left px-2.5 py-1.5 rounded-[var(--radius-xs)] cursor-pointer space-y-0.5"
                    style={{
                      backgroundColor: active ? "var(--bg-selected)" : "transparent",
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 text-caption font-mono-code">
                      <span className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="w-4 h-4 rounded-[var(--radius-xs)] text-micro font-bold inline-flex items-center justify-center shrink-0"
                          style={{ backgroundColor: "var(--bg-inset)", color: badge.color }}
                        >
                          {badge.label}
                        </span>
                        <span className="font-semibold text-[var(--text-primary)] shrink-0">{fileName}</span>
                        {dirPath && (
                          <span className="text-micro text-[var(--text-muted)] truncate">{dirPath}</span>
                        )}
                      </span>
                      <span className="text-[var(--text-muted)] shrink-0 tabular-nums">:{hit.line}</span>
                    </div>
                    {hit.lineText && (
                      <div className="pl-[22px] text-micro font-mono-code text-[var(--text-secondary)] truncate">
                        {hit.lineText.trim()}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Monaco Editor Surface */}
        <div className="flex-1 min-h-0 min-w-0">
          <Editor
            path={`file:///${filePath.replace(/\\/g, "/").replace(/^\/+/, "")}`}
            value={draftText}
            language={monacoLang}
            theme="rw"
            options={options}
            onChange={(val) => {
              if (!isReadOnly && val !== undefined) onChangeDraft(val);
            }}
            onMount={(editor, m) => {
              editorRef.current = editor;
              syncMonacoTheme(theme);
              decorationsRef.current = editor.createDecorationsCollection();
              highlightDecRef.current = editor.createDecorationsCollection();
              ctrlHoverDecRef.current = editor.createDecorationsCollection();

              for (const d of disposablesRef.current) d.dispose();
              disposablesRef.current = [];

              const model = editor.getModel();
              const targetUriStr = model?.uri.toString();

              // Keybindings inside Monaco
              editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => {
                latestRef.current.onSave();
              });
              editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyL, () => {
                triggerAskAi();
              });
              editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyI, () => {
                openInlineEdit();
              });
              editor.addCommand(m.KeyCode.F12, () => {
                void latestRef.current.lookupSymbol?.("definition");
              });
              editor.addCommand(m.KeyMod.Shift | m.KeyCode.F12, () => {
                void latestRef.current.lookupSymbol?.("usages");
              });

              // IDEA-style Ctrl/Cmd + Hover underline link
              disposablesRef.current.push(
                editor.onMouseMove((e) => {
                  const docModel = editor.getModel();
                  if (!docModel || !(e.event.ctrlKey || e.event.metaKey) || e.event.altKey || !e.target.position) {
                    ctrlHoverDecRef.current?.clear();
                    return;
                  }
                  const word = docModel.getWordAtPosition(e.target.position);
                  if (!word || !isNavigableWord(word.word)) {
                    ctrlHoverDecRef.current?.clear();
                    return;
                  }
                  ctrlHoverDecRef.current?.set([
                    {
                      range: {
                        startLineNumber: e.target.position.lineNumber,
                        startColumn: word.startColumn,
                        endLineNumber: e.target.position.lineNumber,
                        endColumn: word.endColumn,
                      },
                      options: {
                        inlineClassName: "rw-ctrl-hover-link",
                      },
                    },
                  ]);
                })
              );

              disposablesRef.current.push(
                editor.onMouseLeave(() => {
                  ctrlHoverDecRef.current?.clear();
                })
              );

              // IDEA-style Ctrl/Cmd + Left Click Go to Definition / Usages
              disposablesRef.current.push(
                editor.onMouseDown((e) => {
                  const docModel = editor.getModel();
                  if (
                    !docModel ||
                    !(e.event.ctrlKey || e.event.metaKey) ||
                    e.event.altKey ||
                    !e.event.leftButton ||
                    !e.target.position
                  ) {
                    return;
                  }
                  const word = docModel.getWordAtPosition(e.target.position);
                  if (!word || !isNavigableWord(word.word)) return;
                  e.event.preventDefault();
                  e.event.stopPropagation();
                  ctrlHoverDecRef.current?.clear();
                  const qualifier = extractQualifierBeforeWord(
                    docModel.getLineContent(e.target.position.lineNumber),
                    word.startColumn
                  );
                  void latestRef.current.lookupSymbol?.("definition", {
                    position: e.target.position,
                    word: word.word,
                    qualifier,
                  });
                })
              );

              // Context menu actions: Go to Definition / Find Usages / Ask AI
              disposablesRef.current.push(
                editor.addAction({
                  id: "rw.goToDefinition",
                  label: "转到定义 / 声明 (Ctrl+左键)",
                  contextMenuGroupId: "navigation",
                  contextMenuOrder: 1.0,
                  run: () => void latestRef.current.lookupSymbol?.("definition"),
                })
              );
              disposablesRef.current.push(
                editor.addAction({
                  id: "rw.findUsages",
                  label: "查找所有引用",
                  contextMenuGroupId: "navigation",
                  contextMenuOrder: 1.1,
                  run: () => void latestRef.current.lookupSymbol?.("usages"),
                })
              );
              disposablesRef.current.push(
                editor.addAction({
                  id: "rw.askAiSelection",
                  label: "✨ 询问 AI（选区）",
                  contextMenuGroupId: "navigation",
                  contextMenuOrder: 1.5,
                  keybindings: [m.KeyMod.CtrlCmd | m.KeyCode.KeyL],
                  run: () => triggerAskAi(),
                })
              );

              // DocumentSymbolProvider (Quick Outline)
              disposablesRef.current.push(
                m.languages.registerDocumentSymbolProvider(monacoLang, {
                  async provideDocumentSymbols(docModel: Monaco.editor.ITextModel) {
                    if (docModel.uri.toString() !== targetUriStr) return [];
                    const syms = await riffwaveApi
                      .getFileSymbols(docModel.getValue(), latestRef.current.language)
                      .catch(() => []);
                    return syms.map((s) => ({
                      name: s.name,
                      detail: s.detail ?? "",
                      kind: mapSymbolKind(s.kind),
                      tags: [],
                      range: {
                        startLineNumber: Math.max(1, s.line),
                        startColumn: Math.max(1, s.col || 1),
                        endLineNumber: Math.max(1, s.line),
                        endColumn: docModel.getLineMaxColumn(Math.max(1, s.line)),
                      },
                      selectionRange: {
                        startLineNumber: Math.max(1, s.line),
                        startColumn: Math.max(1, s.col || 1),
                        endLineNumber: Math.max(1, s.line),
                        endColumn: Math.max(1, (s.col || 1) + s.name.length),
                      },
                    }));
                  },
                })
              );

              // DocumentFormattingEditProvider (Format Document)
              disposablesRef.current.push(
                m.languages.registerDocumentFormattingEditProvider(monacoLang, {
                  async provideDocumentFormattingEdits(docModel: Monaco.editor.ITextModel) {
                    if (docModel.uri.toString() !== targetUriStr) return [];
                    try {
                      const { root, rel } = splitFileForFs(
                        latestRef.current.workspacePath,
                        latestRef.current.filePath
                      );
                      const res = await riffwaveApi.formatDocument(
                        root,
                        rel,
                        docModel.getValue(),
                        latestRef.current.language,
                        resolveFormatOptionsForLanguage(
                          latestRef.current.preferences,
                          latestRef.current.language
                        )
                      );
                      if (!res.changed) return [];
                      latestRef.current.onNotify("success", "已完成格式化", res.formatter);
                      return [
                        {
                          range: docModel.getFullModelRange(),
                          text: res.formatted,
                        },
                      ];
                    } catch (err) {
                      latestRef.current.onNotify(
                        "warn",
                        "格式化失败",
                        err instanceof Error ? err.message : String(err)
                      );
                      return [];
                    }
                  },
                })
              );

              // Cursor position + active symbol reporting
              disposablesRef.current.push(
                editor.onDidChangeCursorPosition((ev) => {
                  const docModel = editor.getModel();
                  if (!docModel) return;
                  latestRef.current.onCursorReport?.({
                    line: ev.position.lineNumber,
                    col: ev.position.column,
                    totalLines: docModel.getLineCount(),
                    eol: docModel.getEOL() === "\r\n" ? "CRLF" : "LF",
                  });
                  let current: SymbolItem | null = null;
                  for (const s of symbolsCacheRef.current) {
                    if (s.line <= ev.position.lineNumber) current = s;
                  }
                  latestRef.current.onActiveSymbolChange?.(current?.name ?? null);
                })
              );

              // Blur hook for onFocusChange auto-save
              disposablesRef.current.push(
                editor.onDidBlurEditorText(() => {
                  latestRef.current.onBlurEditor?.();
                })
              );

              if (jumpTarget) {
                editor.setPosition({ lineNumber: Math.max(1, jumpTarget.line), column: Math.max(1, jumpTarget.col ?? 1) });
                editor.revealLineInCenter(Math.max(1, jumpTarget.line));
              }
            }}
          />
        </div>
      </div>
    );
  }
);
