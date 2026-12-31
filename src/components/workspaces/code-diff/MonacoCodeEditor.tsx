import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type * as Monaco from "monaco-editor";
import {
  ArrowLeft,
  ArrowRight,
  BoxSelect,
  Check,
  Clipboard,
  Code2,
  Columns2,
  Copy,
  Eye,
  FileCode2,
  GitCompareArrows,
  History,
  Loader2,
  MoreHorizontal,
  RotateCcw,
  Save,
  Scissors,
  Search,
  Sparkles,
  Wand2,
  WrapText,
  X,
} from "lucide-react";
import { AiPatchReview } from "./AiPatchReview";
import { applyInlinePatch, inlineBlocks, type FilePatch } from "./aiPatch";
import { computeMinimapHoverLine, MinimapLoupe } from "./MinimapLoupe";
import {
  readStoredMarkdownLayout,
  resolveInitialPreviewLayout,
  resolvePreviewSpec,
  saveStoredMarkdownLayout,
  type PreviewLayout,
} from "./previewMode";
import {
  DataTablePreview,
  HtmlLivePreview,
  ImageZoomPreview,
  MarkdownRichPreview,
  SqlSchemaPreview,
  StructuredTreePreview,
} from "./RichPreviewPane";
import { getFileName, inferLanguageTag } from "./types";
import { Skeleton } from "@/components/ui";
import { resolveFormatOptionsForLanguage, useWorkbench } from "@/context/WorkbenchContext";
import { isAbsoluteFilePath, splitFileForFs } from "@/lib/file-path";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import {
  initMonaco,
  mapToMonacoLanguage,
  monaco as monacoApi,
  resolveComputedMonoFont,
  syncMonacoTheme,
} from "@/lib/monaco";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { DocumentInspection, SymbolItem, SymbolLocation } from "@/types/riffwave";
import type { EditorBufferState } from "./types";
import type { UnifiedCodeEditorHandle } from "./UnifiedCodeEditor";

export interface AskAiSelectionPayload {
  path: string;
  startLine: number;
  endLine: number;
  truncated: boolean;
  excerpt: string;
  language: string;
}

export interface MonacoCodeEditorProps {
  paneId: "left" | "right";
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
  reviewActions?: { staged: boolean; working: boolean; open: (staged: boolean) => void };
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
  toolbarSlotEl?: HTMLDivElement | null;
  extraMenuActions?: {
    onQuickOpen?: () => void;
    onNewDiffTab?: () => void;
    canReopenClosed?: boolean;
    onReopenClosedTab?: () => void;
    canCloseOthers?: boolean;
    onCloseOtherTabs?: () => void;
  };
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
  return match ? match[1] : raw.replace(/\r?\n$/, "");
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

// 只持久化光标与滚动偏移，不把源文件内容写入本地存储。
const viewKey = "rw.editor.positions.v1";
type Position = { lineNumber: number; column: number; top: number; left: number };
const positions = new Map<string, Position>();
try {
  const stored: [string, Position][] = JSON.parse(localStorage.getItem(viewKey) || "[]");
  for (const [key, pos] of stored.slice(-120)) {
    if ([pos.lineNumber, pos.column, pos.top, pos.left].every(Number.isFinite)) positions.set(key, pos);
  }
} catch {
  positions.clear();
}

function rememberPosition(key: string, editor: Monaco.editor.IStandaloneCodeEditor) {
  const pos = editor.getPosition();
  if (!pos) return;
  positions.delete(key);
  positions.set(key, { lineNumber: pos.lineNumber, column: pos.column, top: editor.getScrollTop(), left: editor.getScrollLeft() });
  if (positions.size > 120) positions.delete(positions.keys().next().value!);
  try {
    localStorage.setItem(viewKey, JSON.stringify([...positions]));
  } catch {
    // 存储不可用时，本轮会话仍可从内存恢复。
  }
}

// 恢复编辑器时，已消费的跳转请求不再覆盖保存的光标位置。
const appliedJumps = new WeakSet<object>();

const MAX_DETACHED_MONACO_MODELS = 20;
const MAX_CACHED_VIEW_STATES = 40;
const recentModelUris: string[] = [];

function touchAndPruneMonacoModels(m: typeof Monaco, activeUri: string): string[] {
  const idx = recentModelUris.indexOf(activeUri);
  if (idx >= 0) recentModelUris.splice(idx, 1);
  recentModelUris.push(activeUri);

  const attached = new Set<string>();
  for (const ed of m.editor.getEditors()) {
    const u = ed.getModel()?.uri.toString();
    if (u) attached.add(u);
  }

  const detached = m.editor
    .getModels()
    .filter((mdl) => !mdl.isDisposed() && !attached.has(mdl.uri.toString()));
  if (detached.length <= MAX_DETACHED_MONACO_MODELS) return [];

  const disposedUris: string[] = [];
  detached.sort((a, b) => {
    const ia = recentModelUris.indexOf(a.uri.toString());
    const ib = recentModelUris.indexOf(b.uri.toString());
    return (ia === -1 ? -1 : ia) - (ib === -1 ? -1 : ib);
  });
  const excess = detached.length - MAX_DETACHED_MONACO_MODELS;
  for (let i = 0; i < excess; i++) {
    const mdl = detached[i];
    const u = mdl.uri.toString();
    mdl.dispose();
    disposedUris.push(u);
    const rIdx = recentModelUris.indexOf(u);
    if (rIdx >= 0) recentModelUris.splice(rIdx, 1);
  }
  return disposedUris;
}

export const MonacoCodeEditor = forwardRef<UnifiedCodeEditorHandle, MonacoCodeEditorProps>(
  function MonacoCodeEditor(
    {
      paneId,
      workspacePath,
      filePath,
      buffer,
      highlightLine,
      jumpTarget,
      saving,
      isFocusedPane,
      onFocusPane,
      onChangeDraft,
      onSave,
      onRevert,
      reviewActions,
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
      toolbarSlotEl = null,
      extraMenuActions,
      onNotify,
    },
    ref
  ) {
    const { theme, themePreset, preferences, providers } = useWorkbench();
    const { tr } = useI18n();
    const containerRef = useRef<HTMLDivElement>(null);
    const monacoRef = useRef<typeof Monaco | null>(null);
    const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
    const suppressEmitRef = useRef(false);
    const viewStatesRef = useRef<Map<string, Monaco.editor.ICodeEditorViewState>>(new Map());
    const activeUriRef = useRef<string | null>(null);
    const loadedOnceRef = useRef<Set<string>>(new Set());
    const pendingJumpRef = useRef<{ line: number; col?: number; token: number } | null>(jumpTarget);
    pendingJumpRef.current = jumpTarget;
    const symbolsCacheRef = useRef<SymbolItem[]>([]);
    const highlightDecRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
    const ctrlHoverDecRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
    const symbolPickerRef = useRef<HTMLDivElement>(null);

    const [wordWrap, setWordWrap] = useState(false);
    const [formatting, setFormatting] = useState(false);
    const [moreMenuOpen, setMoreMenuOpen] = useState(false);
    const moreMenuRef = useRef<HTMLDivElement>(null);
    const [editorContextMenu, setEditorContextMenu] = useState<{
      x: number;
      y: number;
      hasSelection: boolean;
      word: string | null;
      qualifier: string | null;
      position: Monaco.IPosition | null;
    } | null>(null);
    const editorContextMenuRef = useRef<HTMLDivElement>(null);
    const [symbolResults, setSymbolResults] = useState<{ title: string; items: SymbolLocation[] } | null>(null);
    const [activeSymbolIdx, setActiveSymbolIdx] = useState(0);
    const [inspection, setInspection] = useState<DocumentInspection | null>(null);
    const [minimapLoupe, setMinimapLoupe] = useState<{
      targetLine: number;
      startLine: number;
      endLine: number;
      lines: string[];
      symbolName: string | null;
      anchorY: number;
      containerHeight: number;
      minimapWidth: number;
    } | null>(null);

    // Inline AI Edit (Ctrl+I) state
    const [inlineOpen, setInlineOpen] = useState(false);
    const [inlinePrompt, setInlinePrompt] = useState("");
    const [inlineBusy, setInlineBusy] = useState(false);
    const [proposal, setProposal] = useState<{
      file: FilePatch;
      range: Monaco.IRange;
      original: string;
      model: Monaco.editor.ITextModel;
      version: number;
    } | null>(null);
    const inlineRequest = useRef<string | null>(null);
    const inlineVersion = useRef(0);
    const inlineRangeRef = useRef<Monaco.IRange | null>(null);
    const inlineInputRef = useRef<HTMLInputElement>(null);

    const language = buffer?.language || "text";
    const resolvedLang = useMemo(() => inferLanguageTag(filePath, buffer?.language), [filePath, buffer?.language]);
    const previewSpec = useMemo(() => resolvePreviewSpec(filePath, buffer?.language), [filePath, buffer?.language]);
    const [previewLayout, setPreviewLayout] = useState<PreviewLayout>(() =>
      resolveInitialPreviewLayout(
        resolvePreviewSpec(filePath, buffer?.language),
        readStoredMarkdownLayout(),
        Boolean(jumpTarget && !appliedJumps.has(jumpTarget))
      )
    );
    const previewLayoutRef = useRef<PreviewLayout>(previewLayout);
    previewLayoutRef.current = previewLayout;
    const previewSpecRef = useRef(previewSpec);
    previewSpecRef.current = previewSpec;
    const applyPreviewLayout = useCallback(
      (next: PreviewLayout) => {
        setPreviewLayout(next);
        if (previewSpecRef.current?.kind === "markdown") {
          saveStoredMarkdownLayout(next);
        }
      },
      []
    );
    const monacoLang = useMemo(() => mapToMonacoLanguage(filePath, language), [filePath, language]);
    const isReadOnly = Boolean(buffer?.readOnly || buffer?.blockedReason);
    const isBufferLoaded = Boolean(buffer?.loaded);
    const draftText = isBufferLoaded ? buffer!.draftContent : "";
    const isDirty = Boolean(isBufferLoaded && !isReadOnly && buffer!.draftContent !== buffer!.savedContent);
    const uriString = useMemo(() => monacoApi.Uri.file(
      (isAbsoluteFilePath(filePath) ? filePath : `${workspacePath}/${filePath}`).replace(/\\/g, "/")
    ).toString(), [workspacePath, filePath]);
    const positionKey = (uri: string) => `${paneId}:${uri}`;

    const readyProvider = useMemo(
      () =>
        providers.find(
          (p) => p.enabled && (p.hasApiKey || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(p.baseUrl))
        ),
      [providers]
    );

    const fontFamily = useMemo(
      () => resolveComputedMonoFont(),
      [preferences.codeFont, preferences.cjkFont]
    );

    const buildOptions = useMemo(
      () => (): Monaco.editor.IStandaloneEditorConstructionOptions => ({
        readOnly: isReadOnly || !isBufferLoaded,
        contextmenu: false,
        fontFamily,
        fontSize: preferences.codeFontSize,
        lineHeight: Math.round(preferences.codeFontSize * preferences.codeLineHeight),
        fontWeight: String(preferences.codeFontWeight),
        fontLigatures: preferences.codeLigatures,
        stickyScroll: { enabled: true },
        minimap: { enabled: true, renderCharacters: false, maxColumn: 80, showSlider: "always" },
        scrollbar: {
          vertical: "hidden",
          horizontal: "auto",
          verticalScrollbarSize: 0,
          verticalSliderSize: 0,
          horizontalScrollbarSize: 10,
          horizontalSliderSize: 8,
          useShadows: false,
        },
        overviewRulerLanes: 0,
        overviewRulerBorder: false,
        smoothScrolling: true,
        cursorSmoothCaretAnimation: "on",
        bracketPairColorization: { enabled: true },
        automaticLayout: false,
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
        isBufferLoaded,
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

    const latestRef = useRef({
      tr,
      onSave,
      onChangeDraft,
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
      isReadOnly,
      isBufferLoaded,
      wordWrap,
      preferences,
      lookupSymbol: null as null | ((mode: "definition" | "usages", override?: { position: Monaco.IPosition; word: string; qualifier: string | null }) => Promise<void>),
      triggerAskAi: null as null | (() => void),
      openInlineEdit: null as null | (() => void),
      togglePreview: null as null | (() => void),
    });
    latestRef.current = {
      tr,
      onSave,
      onChangeDraft,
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
      isReadOnly,
      isBufferLoaded,
      wordWrap,
      preferences,
      lookupSymbol: latestRef.current.lookupSymbol,
      triggerAskAi: latestRef.current.triggerAskAi,
      openInlineEdit: latestRef.current.openInlineEdit,
      togglePreview: latestRef.current.togglePreview,
    };

    const togglePreviewMode = useCallback(() => {
      if (!previewSpecRef.current) return;
      const next: PreviewLayout = previewLayoutRef.current === "preview" ? "code" : "preview";
      applyPreviewLayout(next);
    }, [applyPreviewLayout]);
    latestRef.current.togglePreview = togglePreviewMode;

    // Reset preview mode & dismiss minimap loupe when switching file or preview kind
    useEffect(() => {
      setInspection(null);
      setMinimapLoupe(null);
      const spec = resolvePreviewSpec(filePath, buffer?.language);
      setPreviewLayout(
        resolveInitialPreviewLayout(
          spec,
          readStoredMarkdownLayout(),
          Boolean(pendingJumpRef.current && !appliedJumps.has(pendingJumpRef.current))
        )
      );
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [filePath, previewSpec?.kind]);

      // Close custom editor context menu on outside click / Escape / window blur
    useEffect(() => {
      if (!editorContextMenu) return;
      const close = () => setEditorContextMenu(null);
      const onPointerDown = (e: PointerEvent) => {
        if (editorContextMenuRef.current && !editorContextMenuRef.current.contains(e.target as Node)) {
          setEditorContextMenu(null);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") setEditorContextMenu(null);
      };
      window.addEventListener("pointerdown", onPointerDown, true);
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("blur", close);
      return () => {
        window.removeEventListener("pointerdown", onPointerDown, true);
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("blur", close);
      };
    }, [editorContextMenu]);

    const handleContextCopy = useCallback(async (cut: boolean) => {
      const editor = editorRef.current;
      const model = editor?.getModel();
      if (!editor || !model) return;
      const sel = editor.getSelection();
      let text = "";
      let targetRange: Monaco.IRange | null = null;
      if (sel && !sel.isEmpty()) {
        text = model.getValueInRange(sel);
        targetRange = sel;
      } else {
        const line = editor.getPosition()?.lineNumber ?? 1;
        text = model.getLineContent(line);
        targetRange = {
          startLineNumber: line,
          startColumn: 1,
          endLineNumber: line < model.getLineCount() ? line + 1 : line,
          endColumn: line < model.getLineCount() ? 1 : model.getLineMaxColumn(line),
        };
      }
      try {
        await navigator.clipboard.writeText(text);
        if (cut && !isReadOnly && targetRange) {
          editor.pushUndoStop();
          editor.executeEdits("rw-ctx-cut", [{ range: targetRange, text: "", forceMoveMarkers: true }]);
          editor.pushUndoStop();
        }
      } catch {
        editor.trigger("rw-ctx", cut ? "editor.action.clipboardCutAction" : "editor.action.clipboardCopyAction", null);
      }
      editor.focus();
    }, [isReadOnly]);

    const handleContextPaste = useCallback(async () => {
      const editor = editorRef.current;
      const model = editor?.getModel();
      if (!editor || !model || isReadOnly) return;
      try {
        const text = await navigator.clipboard.readText();
        if (!text) return;
        const sel = editor.getSelection();
        const pos = editor.getPosition() ?? { lineNumber: 1, column: 1 };
        const range = sel ?? {
          startLineNumber: pos.lineNumber,
          startColumn: pos.column,
          endLineNumber: pos.lineNumber,
          endColumn: pos.column,
        };
        editor.pushUndoStop();
        editor.executeEdits("rw-ctx-paste", [{ range, text, forceMoveMarkers: true }]);
        editor.pushUndoStop();
      } catch {
        onNotify("warn", tr("无法读取剪贴板，请使用 Ctrl+V 粘贴", "Clipboard unavailable; press Ctrl+V to paste"));
      }
      editor.focus();
    }, [isReadOnly, onNotify, tr]);

    // Ctrl+Shift+V shortcut works even when Monaco is hidden in pure preview mode
    useEffect(() => {
      if (!isFocusedPane || !previewSpec) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "v") {
          e.preventDefault();
          togglePreviewMode();
        }
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }, [isFocusedPane, previewSpec, togglePreviewMode]);

    // Ensure Monaco recalculates layout when coming back from pure preview mode or switching split
    useEffect(() => {
      if (previewLayout !== "preview") {
        const rafId = requestAnimationFrame(() => editorRef.current?.layout());
        return () => cancelAnimationFrame(rafId);
      }
    }, [previewLayout]);

    // Lazy structural inspection for SQL / table / tree previews
    useEffect(() => {
      if (
        !isBufferLoaded ||
        previewLayout === "code" ||
        !previewSpec ||
        (previewSpec.kind !== "sql" && previewSpec.kind !== "table" && previewSpec.kind !== "tree")
      ) {
        return;
      }
      let cancelled = false;
      const timer = window.setTimeout(() => {
        void riffwaveApi
          .inspectDocument(draftText, resolvedLang)
          .then((res) => {
            if (!cancelled) setInspection(res);
          })
          .catch(() => {
            if (!cancelled) setInspection(null);
          });
      }, 250);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [draftText, isBufferLoaded, previewLayout, previewSpec, resolvedLang]);

    // Load symbols lazily in background for breadcrumb tracking
    useEffect(() => {
      if (!isBufferLoaded || !draftText) {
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
    }, [isBufferLoaded, draftText, language, onActiveSymbolChange]);

    const triggerAskAi = useCallback(() => {
      const editor = editorRef.current;
      const model = editor?.getModel();
      if (!editor || !model) {
        onHandoffToAi();
        return;
      }
      const sel = editor.getSelection();
      const selected = sel && !sel.isEmpty() ? sel : null;
      const cursor = editor.getPosition()?.lineNumber ?? 1;
      const startLine = selected?.startLineNumber ?? Math.max(1, cursor - 15);
      const lastLine = selected?.endLineNumber ?? Math.min(model.getLineCount(), cursor + 25);
      const from = { lineNumber: startLine, column: selected?.startColumn ?? 1 };
      const to = { lineNumber: lastLine, column: selected?.endColumn ?? model.getLineMaxColumn(lastLine) };
      // 先限定读取范围，避免全选大文件后为提问复制整个模型。
      const limit = model.getOffsetAt(from) + 8000;
      const truncated = model.getOffsetAt(to) > limit;
      const end = truncated ? model.getPositionAt(limit) : to;
      const excerpt = model.getValueInRange({
        startLineNumber: startLine, startColumn: from.column,
        endLineNumber: end.lineNumber, endColumn: end.column,
      }).replace(/[\uD800-\uDBFF]$/, "");
      if (latestRef.current.onAskAiSelection) {
        latestRef.current.onAskAiSelection({
          path: latestRef.current.filePath,
          startLine,
          endLine: Math.max(startLine, end.lineNumber - (end.column === 1 ? 1 : 0)),
          excerpt,
          truncated,
          language: latestRef.current.language,
        });
      } else {
        onHandoffToAi();
      }
    }, [onHandoffToAi]);
    latestRef.current.triggerAskAi = triggerAskAi;

    const cancelInline = useCallback(() => {
      const id = inlineRequest.current;
      inlineRequest.current = null;
      if (id) void riffwaveApi.cancelAiSession(id).catch(() => undefined);
      setInlineBusy(false);
      setInlineOpen(false);
      setProposal(null);
    }, []);

    useEffect(() => {
      cancelInline();
      return () => {
        const id = inlineRequest.current;
        inlineRequest.current = null;
        if (id) void riffwaveApi.cancelAiSession(id).catch(() => undefined);
      };
    }, [uriString, cancelInline]);

    const openInlineEdit = useCallback(() => {
      const editor = editorRef.current;
      const model = editor?.getModel();
      if (!editor || !model || isReadOnly || !isBufferLoaded || inlineRequest.current || proposal) return;
      inlineVersion.current = model.getVersionId();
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
    }, [isBufferLoaded, isReadOnly, proposal]);
    latestRef.current.openInlineEdit = openInlineEdit;

    const applyInline = ([file]: FilePatch[]) => {
      const editor = editorRef.current;
      if (!proposal || !editor || isReadOnly || editor.getModel() !== proposal.model ||
          proposal.model.getVersionId() !== proposal.version) {
        throw new Error(tr("原文件已编辑，请关闭预览并重新生成", "Source file changed — close preview and regenerate"));
      }
      const text = applyInlinePatch(proposal.original, file.blocks);
      editor.pushUndoStop();
      if (!editor.executeEdits("rw-inline-ai", [{ range: proposal.range, text, forceMoveMarkers: true }])) {
        throw new Error(tr("编辑器无法应用选中部分", "Editor could not apply the selected edit"));
      }
      editor.pushUndoStop();
      editor.focus();
    };

    const submitInlineEdit = useCallback(async () => {
      const editor = editorRef.current;
      const model = editor?.getModel();
      const range = inlineRangeRef.current;
      const instruction = inlinePrompt.trim();
      if (!editor || !model || !range || !instruction || inlineBusy) return;
      if (!readyProvider) {
        onNotify("warn", tr("尚未配置可用模型", "No model provider configured"), tr("请先在「设置 → 模型与路由」配置 API Key。", "Configure an API key in Settings → Models & Routing first."));
        return;
      }

      const version = model.getVersionId();
      if (version !== inlineVersion.current) {
        onNotify("warn", tr("代码已变化，请重新选择要修改的内容", "Code changed — reselect the target snippet"));
        return;
      }
      if (model.getValueLengthInRange(range) > 64000) {
        onNotify("warn", tr("选区超过 64000 字符，请缩小修改范围", "Selection exceeds 64,000 characters; narrow the range"));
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

      const sessionId = `inline-${crypto.randomUUID()}`;
      inlineRequest.current = sessionId;
      setInlineBusy(true);
      try {
        const res = await riffwaveApi.sendAiPrompt({
          workspacePath,
          sessionId,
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

        if (inlineRequest.current !== sessionId) return;
        const raw = stripMarkdownFences(res.reply);
        if (!raw.trim() || raw.length > 128000) {
          onNotify("warn", tr("AI 返回的代码为空或过长，请缩小选区重试", "AI returned empty or oversized output; narrow your selection and retry"));
          return;
        }
        const replacement = raw.replace(/\r?\n/g, model.getEOL()) +
          (selectedText.endsWith("\n") && !raw.endsWith("\n") ? model.getEOL() : "");
        if (replacement === selectedText) {
          onNotify("info", tr("选中代码没有变化", "No changes in selected code"));
          return;
        }
        const diff = await riffwaveApi.computeWordDiff(selectedText, replacement, { contextLines: 1 });
        if (inlineRequest.current !== sessionId) return;
        if (editor.getModel() !== model || model.getVersionId() !== version) {
          setInlineOpen(false);
          onNotify("warn", tr("生成期间代码已变化，请重新选择", "Code changed during generation — please reselect"));
          return;
        }
        setProposal({
          model, version, range, original: selectedText,
          file: { path: filePath, firstLine: range.startLineNumber, blocks: inlineBlocks(selectedText, replacement, diff) },
        });
        setInlineOpen(false);
      } catch (err) {
        if (inlineRequest.current === sessionId) onNotify("error", tr("内联 AI 编辑失败", "Inline AI edit failed"), err instanceof Error ? err.message : String(err));
      } finally {
        if (inlineRequest.current === sessionId) {
          inlineRequest.current = null;
          setInlineBusy(false);
        }
      }
    }, [filePath, inlineBusy, inlinePrompt, language, onNotify, readyProvider, tr, workspacePath]);

    const runFormat = useCallback(async () => {
      const editor = editorRef.current;
      if (!editor || isReadOnly || !isBufferLoaded || formatting) return;
      setFormatting(true);
      try {
        await editor.getAction("editor.action.formatDocument")?.run();
      } finally {
        setFormatting(false);
      }
    }, [formatting, isBufferLoaded, isReadOnly]);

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
            latestRef.current.onNotify("info", latestRef.current.tr("请将光标放在方法或符号名称上", "Place the cursor on a symbol name"));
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
          latestRef.current.onNotify("info", latestRef.current.tr("跨文件跳转定义与引用需要先打开所在项目目录", "Open a project folder to navigate across files"));
          return;
        }

        if (mode === "usages") {
          const usages = await riffwaveApi.findSymbolUsages(workspacePath, symbol, 120);
          if (usages.length === 0) {
            latestRef.current.onNotify("info", latestRef.current.tr("未找到引用", "No usages found"), symbol);
            return;
          }
          if (usages.length === 1) {
            navigateToHit(usages[0]);
            return;
          }
          setActiveSymbolIdx(0);
          setSymbolResults({ title: latestRef.current.tr(`引用 · ${symbol} (${usages.length})`, `Usages · ${symbol} (${usages.length})`), items: usages });
          return;
        }

        const defs = await riffwaveApi.findSymbolDefinitions(
          workspacePath,
          symbol,
          filePath,
          qualifier
        );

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
              title: latestRef.current.tr(`调用处 · ${symbol} (${others.length})`, `Callers · ${symbol} (${others.length})`),
              items: others,
            });
            return;
          }
          latestRef.current.onNotify("info", latestRef.current.tr("当前位置即为唯一声明，暂无其他调用", "Only declaration — no other usages found"), symbol);
          return;
        }

        if (defs.length === 0) {
          latestRef.current.onNotify("info", latestRef.current.tr("未找到定义", "Definition not found"), latestRef.current.tr(`${symbol}（可尝试查找引用）`, `${symbol} (try Find Usages)`));
          return;
        }
        if (defs.length === 1) {
          navigateToHit(defs[0]);
          return;
        }
        setActiveSymbolIdx(0);
        setSymbolResults({
          title: latestRef.current.tr(`选择定义 · ${symbol} (${defs.length})`, `Definitions · ${symbol} (${defs.length})`),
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

    const ensureEditorVisible = useCallback((fn: () => void) => {
      if (previewSpecRef.current && previewLayoutRef.current === "preview") {
        applyPreviewLayout("split");
        requestAnimationFrame(() => {
          editorRef.current?.layout();
          fn();
        });
      } else {
        fn();
      }
    }, [applyPreviewLayout]);

    useImperativeHandle(
      ref,
      () => ({
        openFind: () => ensureEditorVisible(() => editorRef.current?.trigger("rw", "actions.find", null)),
        openReplace: () => ensureEditorVisible(() => editorRef.current?.trigger("rw", "editor.action.startFindReplaceAction", null)),
        openGoToLine: () => ensureEditorVisible(() => editorRef.current?.trigger("rw", "editor.action.gotoLine", null)),
        openOutline: () => ensureEditorVisible(() => editorRef.current?.trigger("rw", "editor.action.quickOutline", null)),
        goToDefinition: () => void lookupSymbol("definition"),
        findUsages: () => void lookupSymbol("usages"),
        formatDocument: () => void runFormat(),
        save: () => latestRef.current.onSave(),
        jumpToLine: (line: number, col?: number) => {
          ensureEditorVisible(() => {
            const editor = editorRef.current;
            const model = editor?.getModel();
            if (!editor || !model) return;
            const safeLine = Math.min(model.getLineCount(), Math.max(1, line));
            editor.setPosition({ lineNumber: safeLine, column: Math.max(1, col ?? 1) });
            editor.revealLineInCenter(safeLine);
            editor.focus();
          });
        },
        focus: () => ensureEditorVisible(() => editorRef.current?.focus()),
      }),
      [ensureEditorVisible, lookupSymbol, runFormat]
    );

    // Mount standalone Monaco Editor directly (eliminates @monaco-editor/react blank-file race forever!)
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      const m = initMonaco();
      monacoRef.current = m;
      const themeName = syncMonacoTheme(theme, themePreset);

      const editor = m.editor.create(el, { ...buildOptions(), theme: themeName, model: null });
      editorRef.current = editor;
      highlightDecRef.current = editor.createDecorationsCollection();
      ctrlHoverDecRef.current = editor.createDecorationsCollection();

      const disposables: Monaco.IDisposable[] = [];

      disposables.push(
        editor.onDidChangeModelContent(() => {
          if (suppressEmitRef.current || latestRef.current.isReadOnly || !latestRef.current.isBufferLoaded) {
            return;
          }
          const model = editor.getModel();
          if (model && model.uri.toString() === activeUriRef.current) {
            latestRef.current.onChangeDraft(model.getValue());
          }
        })
      );

      // Keybindings inside Monaco (no built-in context menu!)
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => latestRef.current.onSave());
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyL, () => latestRef.current.triggerAskAi?.());
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyI, () => latestRef.current.openInlineEdit?.());
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyMod.Shift | m.KeyCode.KeyV, () => latestRef.current.togglePreview?.());
      editor.addCommand(m.KeyCode.F12, () => void latestRef.current.lookupSymbol?.("definition"));
      editor.addCommand(m.KeyMod.Shift | m.KeyCode.F12, () => void latestRef.current.lookupSymbol?.("usages"));

      // IDEA-style Ctrl/Cmd + Hover underline link
      disposables.push(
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
              options: { inlineClassName: "rw-ctrl-hover-link" },
            },
          ]);
        })
      );

      disposables.push(editor.onMouseLeave(() => ctrlHoverDecRef.current?.clear()));

      // IDEA-style Ctrl/Cmd + Left Click Go to Definition / Usages
      disposables.push(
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

      // Cursor position + active symbol reporting
      disposables.push(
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
      disposables.push(
        editor.onDidBlurEditorText(() => {
          latestRef.current.onBlurEditor?.();
        })
      );

      // Custom RiffWave context menu (keeps Monaco's built-in contextmenu disabled)
      disposables.push(
        editor.onContextMenu((e) => {
          e.event.preventDefault();
          e.event.stopPropagation();
          if (!latestRef.current.isBufferLoaded) return;
          const docModel = editor.getModel();
          const pos = e.target.position ?? editor.getPosition();
          const sel = editor.getSelection();
          const clickInsideSelection = Boolean(
            sel && !sel.isEmpty() && pos && sel.containsPosition(pos)
          );
          if (pos && !clickInsideSelection) {
            editor.setPosition(pos);
          }
          const activeSel = editor.getSelection();
          const hasSelection = Boolean(activeSel && !activeSel.isEmpty());
          let word: string | null = null;
          let qualifier: string | null = null;
          if (docModel && pos) {
            const w = docModel.getWordAtPosition(pos);
            if (w && isNavigableWord(w.word)) {
              word = w.word;
              qualifier = extractQualifierBeforeWord(docModel.getLineContent(pos.lineNumber), w.startColumn);
            }
          }
          const menuW = 224;
          const menuH = 380;
          const x = Math.min(e.event.posx, Math.max(8, window.innerWidth - menuW - 8));
          const y = Math.min(e.event.posy, Math.max(8, window.innerHeight - menuH - 8));
          setEditorContextMenu({
            x,
            y,
            hasSelection,
            word,
            qualifier,
            position: pos ?? null,
          });
        })
      );

      disposables.push(
        editor.onDidScrollChange(() => {
          setEditorContextMenu(null);
        })
      );

      // Minimap hover magnifier (loupe): inspect code at any minimap position before clicking
      let isDraggingMinimap = false;
      let lastHoverClientY: number | null = null;
      let hoverRaf = 0;

      const updateMinimapLoupe = (clientY: number) => {
        const docModel = editor.getModel();
        if (!docModel || !latestRef.current.isBufferLoaded) {
          setMinimapLoupe(null);
          return;
        }
        const minimapEl = el.querySelector(".minimap") as HTMLElement | null;
        if (!minimapEl) {
          setMinimapLoupe(null);
          return;
        }
        const minimapRect = minimapEl.getBoundingClientRect();
        if (minimapRect.width <= 0 || minimapRect.height <= 0) {
          setMinimapLoupe(null);
          return;
        }
        const sliderEl = minimapEl.querySelector(".minimap-slider") as HTMLElement | null;
        const sliderRect = sliderEl?.getBoundingClientRect();
        const containerRect = el.getBoundingClientRect();
        const visibleRanges = editor.getVisibleRanges();
        const firstRange = visibleRanges[0];
        const totalLines = docModel.getLineCount();
        const visibleStartLine = firstRange?.startLineNumber ?? 1;
        const visibleEndLine = firstRange?.endLineNumber ?? totalLines;
        const layoutInfo = editor.getLayoutInfo();
        const lineHeight = editor.getOption(m.editor.EditorOption.lineHeight);

        const hit = computeMinimapHoverLine({
          mouseY: clientY - minimapRect.top,
          sliderTop: sliderRect ? sliderRect.top - minimapRect.top : 0,
          sliderHeight: sliderRect ? sliderRect.height : 0,
          visibleStartLine,
          visibleEndLine,
          scrollTop: editor.getScrollTop(),
          firstVisibleLineTop: editor.getTopForLineNumber(visibleStartLine),
          lineHeight,
          minimapLineHeight: layoutInfo.minimap.minimapLineHeight,
          canvasInnerHeight: layoutInfo.minimap.minimapCanvasInnerHeight,
          canvasOuterHeight: layoutInfo.minimap.minimapCanvasOuterHeight,
          totalLines,
          wordWrap: latestRef.current.wordWrap,
        });

        if (!hit) {
          setMinimapLoupe(null);
          return;
        }

        const lines: string[] = [];
        for (let ln = hit.startLine; ln <= hit.endLine; ln += 1) {
          lines.push(docModel.getLineContent(ln));
        }

        let symbolName: string | null = null;
        for (const s of symbolsCacheRef.current) {
          if (s.line <= hit.lineNumber) symbolName = s.name;
          else break;
        }

        const anchorY = Math.min(
          containerRect.height - 4,
          Math.max(4, clientY - containerRect.top)
        );
        setMinimapLoupe({
          targetLine: hit.lineNumber,
          startLine: hit.startLine,
          endLine: hit.endLine,
          lines,
          symbolName,
          anchorY,
          containerHeight: containerRect.height,
          minimapWidth: minimapRect.width,
        });
      };

      const scheduleLoupeUpdate = (clientY: number) => {
        if (hoverRaf) cancelAnimationFrame(hoverRaf);
        hoverRaf = requestAnimationFrame(() => {
          hoverRaf = 0;
          updateMinimapLoupe(clientY);
        });
      };

      const hideMinimapLoupe = () => {
        lastHoverClientY = null;
        if (hoverRaf) {
          cancelAnimationFrame(hoverRaf);
          hoverRaf = 0;
        }
        setMinimapLoupe(null);
      };

      const onMinimapPointerMove = (e: PointerEvent) => {
        if ((e.buttons & 1) !== 0 || isDraggingMinimap) {
          hideMinimapLoupe();
          return;
        }
        const target = e.target as HTMLElement | null;
        if (target?.closest(".minimap")) {
          lastHoverClientY = e.clientY;
          scheduleLoupeUpdate(e.clientY);
        } else if (lastHoverClientY !== null) {
          hideMinimapLoupe();
        }
      };

      const onMinimapPointerDown = (e: PointerEvent) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest(".minimap")) {
          isDraggingMinimap = true;
          hideMinimapLoupe();
        }
      };

      const onWindowPointerUp = () => {
        isDraggingMinimap = false;
      };

      el.addEventListener("pointermove", onMinimapPointerMove);
      el.addEventListener("pointerdown", onMinimapPointerDown, true);
      el.addEventListener("pointerleave", hideMinimapLoupe);
      window.addEventListener("pointerup", onWindowPointerUp);
      window.addEventListener("pointercancel", onWindowPointerUp);

      disposables.push(
        editor.onDidScrollChange(() => {
          if (lastHoverClientY !== null && !isDraggingMinimap) {
            scheduleLoupeUpdate(lastHoverClientY);
          }
        })
      );

      let lastW = el.clientWidth;
      let lastH = el.clientHeight;
      let layoutRaf = 0;
      const ro = new ResizeObserver(() => {
        const w = el.clientWidth;
        const h = el.clientHeight;
        if (w <= 0 || h <= 0 || (w === lastW && h === lastH)) return;
        lastW = w;
        lastH = h;
        if (layoutRaf) cancelAnimationFrame(layoutRaf);
        layoutRaf = requestAnimationFrame(() => {
          layoutRaf = 0;
          editor.layout();
        });
      });
      ro.observe(el);

      return () => {
        if (hoverRaf) cancelAnimationFrame(hoverRaf);
        el.removeEventListener("pointermove", onMinimapPointerMove);
        el.removeEventListener("pointerdown", onMinimapPointerDown, true);
        el.removeEventListener("pointerleave", hideMinimapLoupe);
        window.removeEventListener("pointerup", onWindowPointerUp);
        window.removeEventListener("pointercancel", onWindowPointerUp);
        if (layoutRaf) cancelAnimationFrame(layoutRaf);
        ro.disconnect();
        for (const d of disposables) d.dispose();
        const currentModel = editor.getModel();
        if (activeUriRef.current) {
          rememberPosition(positionKey(activeUriRef.current), editor);
          const vs = editor.saveViewState();
          if (vs) viewStatesRef.current.set(activeUriRef.current, vs);
        }
        editor.setModel(null);
        editor.dispose();
        // Only dispose the model if no other live editor instance (e.g. split pane) holds it
        if (currentModel && !currentModel.isDisposed()) {
          const stillUsed = m.editor
            .getEditors()
            .some((other) => other !== editor && other.getModel() === currentModel);
          if (!stillUsed) {
            currentModel.dispose();
          }
        }
        editorRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Register outline & formatting providers per active language
    useEffect(() => {
      const m = monacoRef.current;
      if (!m) return;
      const symDisp = m.languages.registerDocumentSymbolProvider(monacoLang, {
        async provideDocumentSymbols(docModel: Monaco.editor.ITextModel) {
          if (docModel.uri.toString() !== activeUriRef.current) return [];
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
      });
      const fmtDisp = m.languages.registerDocumentFormattingEditProvider(monacoLang, {
        async provideDocumentFormattingEdits(docModel: Monaco.editor.ITextModel) {
          if (docModel.uri.toString() !== activeUriRef.current) return [];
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
            latestRef.current.onNotify("success", latestRef.current.tr("已完成格式化", "Formatted"), res.formatter);
            return [
              {
                range: docModel.getFullModelRange(),
                text: res.formatted,
              },
            ];
          } catch (err) {
            latestRef.current.onNotify(
              "warn",
              latestRef.current.tr("格式化失败", "Format failed"),
              err instanceof Error ? err.message : String(err)
            );
            return [];
          }
        },
      });
      return () => {
        symDisp.dispose();
        fmtDisp.dispose();
      };
    }, [monacoLang]);

    // Theme sync
    useEffect(() => {
      syncMonacoTheme(theme, themePreset);
    }, [theme, themePreset]);

    // Options sync
    useEffect(() => {
      editorRef.current?.updateOptions(buildOptions());
    }, [buildOptions]);

    // Model + content sync (ALWAYS guarantees freshly loaded buffer paints cleanly!)
    useEffect(() => {
      const editor = editorRef.current;
      const m = monacoRef.current;
      if (!editor || !m || !isBufferLoaded) return;

      const uri = m.Uri.parse(uriString);
      let model = m.editor.getModel(uri);
      const isNewModel = !model;
      if (!model) {
        model = m.editor.createModel(draftText, monacoLang, uri);
        loadedOnceRef.current.add(uriString);
      }

      if (editor.getModel() !== model) {
        if (activeUriRef.current && activeUriRef.current !== uriString) {
          rememberPosition(positionKey(activeUriRef.current), editor);
          const prevState = editor.saveViewState();
          if (prevState) viewStatesRef.current.set(activeUriRef.current, prevState);
        }
        suppressEmitRef.current = true;
        try {
          editor.setModel(model);
        } finally {
          suppressEmitRef.current = false;
        }
        activeUriRef.current = uriString;
        const disposedUris = touchAndPruneMonacoModels(m, uriString);
        for (const du of disposedUris) {
          viewStatesRef.current.delete(du);
          loadedOnceRef.current.delete(du);
        }
        while (viewStatesRef.current.size > MAX_CACHED_VIEW_STATES) {
          const oldest = viewStatesRef.current.keys().next().value;
          if (!oldest) break;
          viewStatesRef.current.delete(oldest);
        }
        const hasPendingJump =
          pendingJumpRef.current !== null &&
          !appliedJumps.has(pendingJumpRef.current);
        const savedView = viewStatesRef.current.get(uriString);
        editor.layout();
        if (!hasPendingJump) {
          const pos = positions.get(positionKey(uriString));
          if (savedView) editor.restoreViewState(savedView);
          else if (pos) {
            editor.setPosition(model.validatePosition(pos));
            editor.setScrollPosition({ scrollTop: pos.top, scrollLeft: pos.left }, m.editor.ScrollType.Immediate);
          }
        }
      }

      if (model.getLanguageId() !== monacoLang) {
        m.editor.setModelLanguage(model, monacoLang);
      }

      if (!isNewModel && model.getValue() !== draftText) {
        suppressEmitRef.current = true;
        try {
          const wasEmpty = model.getValue() === "";
          const shouldHardReset =
            isReadOnly ||
            wasEmpty ||
            !loadedOnceRef.current.has(uriString);
          if (shouldHardReset) {
            model.setValue(draftText);
            loadedOnceRef.current.add(uriString);
            if (wasEmpty) {
              editor.layout();
            }
          } else {
            editor.pushUndoStop();
            editor.executeEdits("riffwave-sync", [
              {
                range: model.getFullModelRange(),
                text: draftText,
                forceMoveMarkers: true,
              },
            ]);
            editor.pushUndoStop();
          }
        } finally {
          suppressEmitRef.current = false;
        }
      }
    }, [draftText, isBufferLoaded, isReadOnly, monacoLang, uriString]);

    useEffect(() => {
      const save = () => {
        if (editorRef.current && activeUriRef.current) rememberPosition(positionKey(activeUriRef.current), editorRef.current);
      };
      window.addEventListener("pagehide", save);
      return () => window.removeEventListener("pagehide", save);
    }, [paneId]);

    // Respond to jumpTarget once buffer is actually loaded into the model!
    useEffect(() => {
      const editor = editorRef.current;
      const m = monacoRef.current;
      const model = editor?.getModel();
      if (
        !editor ||
        !m ||
        !model ||
        !isBufferLoaded ||
        !jumpTarget ||
        model.uri.toString() !== uriString
      ) {
        return;
      }
      if (appliedJumps.has(jumpTarget)) return;
      if (previewSpec && previewLayout === "preview") {
        setPreviewLayout("split");
        return;
      }
      appliedJumps.add(jumpTarget);

      const safeLine = Math.min(model.getLineCount(), Math.max(1, jumpTarget.line));
      const safeCol = Math.max(1, jumpTarget.col ?? 1);
      editor.layout();
      editor.setPosition({ lineNumber: safeLine, column: safeCol });
      editor.revealLineInCenter(safeLine, m.editor.ScrollType.Immediate);
      editor.focus();

      const rafId = requestAnimationFrame(() => {
        if (editorRef.current === editor && editor.getModel() === model) {
          editor.layout();
          editor.revealLineInCenter(safeLine, m.editor.ScrollType.Immediate);
        }
      });
      const timerId = window.setTimeout(() => {
        if (editorRef.current === editor && editor.getModel() === model) {
          editor.layout();
          editor.revealLineInCenter(safeLine, m.editor.ScrollType.Immediate);
        }
      }, 60);

      return () => {
        cancelAnimationFrame(rafId);
        window.clearTimeout(timerId);
      };
    }, [draftText, isBufferLoaded, jumpTarget, previewLayout, previewSpec, uriString]);

    useEffect(() => {
      const col = highlightDecRef.current;
      const model = editorRef.current?.getModel();
      if (!col) return;
      if (
        !highlightLine ||
        !isBufferLoaded ||
        !model ||
        model.getValueLength() === 0 ||
        highlightLine < 1 ||
        highlightLine > model.getLineCount()
      ) {
        col.clear();
        return;
      }
      col.set([
        {
          range: { startLineNumber: highlightLine, startColumn: 1, endLineNumber: highlightLine, endColumn: 1 },
          options: { isWholeLine: true, className: "rw-monaco-ai-add" },
        },
      ]);
    }, [draftText, highlightLine, isBufferLoaded, uriString]);

    useEffect(() => {
      if (!moreMenuOpen) return;
      const onDown = (e: MouseEvent) => {
        if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
          setMoreMenuOpen(false);
        }
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") setMoreMenuOpen(false);
      };
      window.addEventListener("mousedown", onDown, true);
      window.addEventListener("keydown", onKey, true);
      return () => {
        window.removeEventListener("mousedown", onDown, true);
        window.removeEventListener("keydown", onKey, true);
      };
    }, [moreMenuOpen]);

    const mergedTabBarActions = (
      <div className="flex items-center gap-1 shrink-0 select-none">
        {reviewActions && (
          <div className="flex shrink-0 items-center gap-1">
            {reviewActions.staged && (
              <button
                type="button"
                className="rw-btn text-caption px-1.5 py-0.5 text-[var(--status-ok)]"
                onClick={() => reviewActions.open(true)}
                title={tr("查看 HEAD 与暂存区的差异", "View diff between HEAD and staged")}
              >
                {tr("已暂存", "Staged")}
              </button>
            )}
            {reviewActions.working && (
              <button
                type="button"
                className="rw-btn text-caption px-1.5 py-0.5 text-[var(--status-warn)]"
                onClick={() => reviewActions.open(false)}
                title={tr("查看暂存区与工作区的差异", "View diff between staged and working tree")}
              >
                {tr("工作区", "Working")}
              </button>
            )}
          </div>
        )}
        {isReadOnly && (
          <span className="text-caption font-mono-code text-[var(--text-muted)] px-1">{tr("只读", "Read-only")}</span>
        )}
        {isDirty && !isReadOnly && (
          <button
            type="button"
            disabled={saving}
            onClick={onSave}
            className="rw-btn py-0.5 px-2 text-caption"
            style={{
              backgroundColor: "var(--accent-primary-soft)",
              borderColor: "var(--accent-primary)",
              color: "var(--accent-primary)",
            }}
            title={tr("保存未保存的修改 (Ctrl+S)", "Save changes (Ctrl+S)")}
          >
            <Save className="w-3 h-3" />
            <span>{saving ? tr("保存中", "Saving") : tr("保存", "Save")}</span>
          </button>
        )}
        <button
          type="button"
          onClick={triggerAskAi}
          className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
          title={tr("将选中代码发送到 AI Studio (Ctrl+L)", "Send selection to AI Studio (Ctrl+L)")}
        >
          <Sparkles className="w-3 h-3" />
          <span className="hidden lg:inline">{tr("问 AI", "Ask AI")}</span>
        </button>

        {/* Secondary Editor & Tab Actions Overflow Menu */}
        <div ref={moreMenuRef} className="relative">
          <button
            type="button"
            onClick={() => setMoreMenuOpen((v) => !v)}
            className="rw-btn rw-btn-ghost p-1"
            style={
              moreMenuOpen
                ? { backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }
                : undefined
            }
            title={tr("更多操作（AI 编辑、格式化、自动换行、差异对比、标签管理）", "More actions (AI edit, format, wrap, diff, tabs)")}
            aria-label={tr("更多编辑器操作", "More editor actions")}
            aria-expanded={moreMenuOpen}
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </button>

          {moreMenuOpen && (
            <div
              role="menu"
              aria-label={tr("编辑器操作菜单", "Editor actions")}
              className="absolute right-0 top-full mt-1 w-[224px] rounded-[var(--radius-md)] border py-1 z-50 rw-popover"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-default)",
                boxShadow: "var(--shadow-popover)",
              }}
            >
              {!isReadOnly && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    openInlineEdit();
                  }}
                  className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-footnote text-[var(--accent-primary)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                >
                  <span className="flex items-center gap-2">
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{tr("内联 AI 编辑", "Inline AI Edit")}</span>
                  </span>
                  <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+I</span>
                </button>
              )}
              {!isReadOnly && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={formatting}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    void runFormat();
                  }}
                  className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer text-left"
                >
                  <span className="flex items-center gap-2">
                    <Wand2 className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    <span>{tr("格式化文档", "Format Document")}</span>
                  </span>
                  <span className="text-micro font-mono-code text-[var(--text-muted)]">Shift+Alt+F</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setWordWrap((v) => !v);
                  setMoreMenuOpen(false);
                }}
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
              >
                <span className="flex items-center gap-2">
                  <WrapText className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{tr("自动换行", "Word Wrap")}</span>
                </span>
                {wordWrap && <Check className="w-3.5 h-3.5 text-[var(--accent-primary)]" />}
              </button>
              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreMenuOpen(false);
                  onCompareWithSaved();
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
              >
                <GitCompareArrows className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                <span>{tr("与已保存版本对比", "Compare with Saved")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreMenuOpen(false);
                  onCompareWithGitHead();
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
              >
                <History className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                <span>{tr("与 Git HEAD 对比", "Compare with Git HEAD")}</span>
              </button>
              {extraMenuActions?.onNewDiffTab && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    extraMenuActions.onNewDiffTab?.();
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                >
                  <GitCompareArrows className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{tr("新建差异比对标签", "New Diff Tab")}</span>
                </button>
              )}
              {!isReadOnly && (
                <>
                  <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={saving || !isDirty}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onSave();
                    }}
                    className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer text-left"
                  >
                    <span className="flex items-center gap-2">
                      <Save className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>{saving ? tr("保存中…", "Saving…") : tr("保存文件", "Save File")}</span>
                    </span>
                    <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+S</span>
                  </button>
                  {isDirty && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onRevert();
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 text-footnote text-[var(--status-warn)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>{tr("还原为磁盘内容", "Revert to Disk")}</span>
                    </button>
                  )}
                </>
              )}
              {(extraMenuActions?.onQuickOpen ||
                (extraMenuActions?.canReopenClosed && extraMenuActions.onReopenClosedTab) ||
                (extraMenuActions?.canCloseOthers && extraMenuActions.onCloseOtherTabs)) && (
                <>
                  <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
                  {extraMenuActions?.onQuickOpen && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        extraMenuActions.onQuickOpen?.();
                      }}
                      className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                    >
                      <span className="flex items-center gap-2">
                        <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                        <span>{tr("快速打开文件", "Quick Open File")}</span>
                      </span>
                      <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+P</span>
                    </button>
                  )}
                  {extraMenuActions?.canReopenClosed && extraMenuActions.onReopenClosedTab && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        extraMenuActions.onReopenClosedTab?.();
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                    >
                      <RotateCcw className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>{tr("重新打开已关闭标签", "Reopen Closed Tab")}</span>
                    </button>
                  )}
                  {extraMenuActions?.canCloseOthers && extraMenuActions.onCloseOtherTabs && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        extraMenuActions.onCloseOtherTabs?.();
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                    >
                      <X className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>{tr("关闭其他标签", "Close Other Tabs")}</span>
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    );

    return (
      <div
        className="relative flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden"
        style={{ backgroundColor: "var(--bg-canvas)" }}
        onMouseDown={onFocusPane}
      >
        {toolbarSlotEl ? (
          createPortal(mergedTabBarActions, toolbarSlotEl)
        ) : (
          /* Fallback Toolbar when rendered standalone outside OpenTabsStrip */
          <div
            className="min-h-9 py-1 px-2 border-b flex flex-wrap items-center justify-between gap-1 shrink-0 select-none"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex flex-[1_1_220px] overflow-x-auto rw-scroll items-center gap-1.5 min-w-0 text-caption font-mono-code text-[var(--text-muted)]">
              <div className="flex items-center gap-0.5 mr-1 shrink-0">
                <button
                  type="button"
                  disabled={!canGoBack}
                  onClick={onGoBack}
                  className="rw-btn rw-btn-ghost p-1"
                  title={tr("后退到上一个位置 (Alt+← 或鼠标侧键)", "Go back (Alt+← or mouse side button)")}
                  aria-label={tr("后退", "Back")}
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={!canGoForward}
                  onClick={onGoForward}
                  className="rw-btn rw-btn-ghost p-1"
                  title={tr("前进到下一个位置 (Alt+→ 或鼠标侧键)", "Go forward (Alt+→ or mouse side button)")}
                  aria-label={tr("前进", "Forward")}
                >
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
              <span className="truncate text-[var(--text-secondary)]" title={filePath} dir="rtl">
                <bdi dir="ltr">{filePath}</bdi>
              </span>
            </div>
            {mergedTabBarActions}
          </div>
        )}

        {/* Inline AI Edit Floating Bar (Ctrl+I) */}
        {inlineOpen && (
          <div
            className={`absolute ${toolbarSlotEl ? "top-3" : "top-12"} left-1/2 -translate-x-1/2 z-30 w-[520px] max-w-[92%] rounded-[var(--radius-md)] border p-2 flex items-center gap-2 rw-popover`}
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
                  cancelInline();
                  editorRef.current?.focus();
                } else if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  void submitInlineEdit();
                }
              }}
              placeholder={tr("描述如何修改选中代码（Enter 生成，Esc 取消）…", "Describe how to edit the selection (Enter to generate, Esc to cancel)…")}
              className="flex-1 bg-transparent border-0 outline-none text-body-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            <button
              type="button"
              disabled={inlineBusy || !inlinePrompt.trim()}
              onClick={() => void submitInlineEdit()}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-caption shrink-0"
            >
              {inlineBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : tr("生成", "Generate")}
            </button>
            <button
              type="button"
              onClick={() => {
                cancelInline();
                editorRef.current?.focus();
              }}
              className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label={tr("关闭内联编辑", "Close inline edit")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {proposal && proposal.file.path === filePath && (
          <AiPatchReview inline files={[proposal.file]} onApply={applyInline} onClose={() => {
            setProposal(null);
            editorRef.current?.focus();
          }} />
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
                <span>{tr("↑↓ 选择 · Enter 跳转 · Esc 关闭", "↑↓ Select · Enter Jump · Esc Close")}</span>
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

        {/* Standalone Monaco Editor + Optional Rich Preview Split Surface */}
        <div className="relative flex-1 min-h-0 min-w-0 flex overflow-hidden">
          {previewSpec && previewLayout === "preview" && (
            <div
              className="absolute bottom-3 right-4 z-20 flex items-center p-0.5 rounded-[var(--radius-sm)] border backdrop-blur-md transition-opacity opacity-85 hover:opacity-100 select-none"
              style={{
                backgroundColor: "color-mix(in srgb, var(--bg-elevated) 88%, transparent)",
                borderColor: "var(--border-default)",
                boxShadow: "var(--shadow-sm, 0 2px 8px rgba(0,0,0,0.08))",
              }}
              role="tablist"
              aria-label={tr("文档预览模式", "Document preview mode")}
            >
              {(
                [
                  { id: "code", label: tr("源码", "Code"), Icon: Code2 },
                  { id: "split", label: tr("分栏", "Split"), Icon: Columns2 },
                  {
                    id: "preview",
                    label:
                      previewSpec.kind === "sql"
                        ? tr("结构/ER", "Schema/ER")
                        : previewSpec.kind === "table"
                          ? tr("表格", "Table")
                          : previewSpec.kind === "tree"
                            ? tr("结构树", "Tree")
                            : tr("预览", "Preview"),
                    Icon: Eye,
                  },
                ] as const
              ).map(({ id, label, Icon }) => {
                const active = previewLayout === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => applyPreviewLayout(id)}
                    className="flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer transition-colors whitespace-nowrap"
                    style={{
                      backgroundColor: active ? "var(--bg-selected)" : "transparent",
                      color: active ? "var(--text-primary)" : "var(--text-muted)",
                      fontWeight: active ? 600 : 500,
                    }}
                    title={tr(`${label} (Ctrl+Shift+V 切换)`, `${label} (Ctrl+Shift+V)`)}
                  >
                    <Icon className="w-3 h-3 shrink-0" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          )}
          <div
            className={
              previewSpec && previewLayout === "preview"
                ? "hidden"
                : previewSpec && previewLayout === "split"
                  ? "relative w-1/2 min-w-0 min-h-0 border-r"
                  : "relative flex-1 min-w-0 min-h-0"
            }
            style={previewSpec && previewLayout === "split" ? { borderColor: "var(--border-subtle)" } : undefined}
          >
            {/* Floating Preview Mode Pill pinned to top-right of Monaco pane (never overlaps preview pane toolbar) */}
            {previewSpec && previewLayout !== "preview" && (
              <div
                className="absolute top-2.5 right-[96px] z-20 flex items-center p-0.5 rounded-[var(--radius-sm)] border backdrop-blur-md transition-opacity opacity-80 hover:opacity-100 select-none"
                style={{
                  backgroundColor: "color-mix(in srgb, var(--bg-elevated) 86%, transparent)",
                  borderColor: "var(--border-default)",
                  boxShadow: "var(--shadow-sm, 0 2px 8px rgba(0,0,0,0.08))",
                }}
                role="tablist"
                aria-label={tr("文档预览模式", "Document preview mode")}
              >
                {(
                  [
                    { id: "code", label: tr("源码", "Code"), Icon: Code2 },
                    { id: "split", label: tr("分栏", "Split"), Icon: Columns2 },
                    {
                      id: "preview",
                      label:
                        previewSpec.kind === "sql"
                          ? tr("结构/ER", "Schema/ER")
                          : previewSpec.kind === "table"
                            ? tr("表格", "Table")
                            : previewSpec.kind === "tree"
                              ? tr("结构树", "Tree")
                              : tr("预览", "Preview"),
                      Icon: Eye,
                    },
                  ] as const
                ).map(({ id, label, Icon }) => {
                  const active = previewLayout === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => applyPreviewLayout(id)}
                      className="flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer transition-colors whitespace-nowrap"
                      style={{
                        backgroundColor: active ? "var(--bg-selected)" : "transparent",
                        color: active ? "var(--text-primary)" : "var(--text-muted)",
                        fontWeight: active ? 600 : 500,
                      }}
                      title={tr(`${label} (Ctrl+Shift+V 切换)`, `${label} (Ctrl+Shift+V)`)}
                    >
                      <Icon className="w-3 h-3 shrink-0" />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <div
              ref={containerRef}
              className="w-full h-full"
              onContextMenu={(e) => e.preventDefault()}
            />
            {minimapLoupe && isBufferLoaded && previewLayout !== "preview" && (
              <MinimapLoupe
                targetLine={minimapLoupe.targetLine}
                startLine={minimapLoupe.startLine}
                endLine={minimapLoupe.endLine}
                lines={minimapLoupe.lines}
                language={resolvedLang}
                symbolName={minimapLoupe.symbolName}
                anchorY={minimapLoupe.anchorY}
                containerHeight={minimapLoupe.containerHeight}
                minimapWidth={minimapLoupe.minimapWidth}
                fontSize={preferences.codeFontSize}
              />
            )}
            {!isBufferLoaded && !buffer?.blockedReason && (
              <div
                className="absolute inset-0 p-4 space-y-2.5 z-10"
                style={{ backgroundColor: "var(--bg-canvas)" }}
              >
                <Skeleton height={14} width="35%" />
                <Skeleton height={14} width="72%" />
                <Skeleton height={14} width="58%" />
                <Skeleton height={14} width="84%" />
                <Skeleton height={14} width="46%" />
              </div>
            )}
          </div>

          {previewSpec && previewLayout !== "code" && (
            <div
              className={
                previewLayout === "split"
                  ? "w-1/2 min-w-0 min-h-0 flex flex-col overflow-hidden"
                  : "flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden"
              }
              style={{ backgroundColor: "var(--bg-canvas)" }}
            >
              {!isBufferLoaded && !buffer?.blockedReason ? (
                <div className="p-6 space-y-2.5">
                  <Skeleton height={18} width="40%" />
                  <Skeleton height={14} width="85%" />
                  <Skeleton height={14} width="76%" />
                  <Skeleton height={14} width="64%" />
                </div>
              ) : previewSpec.kind === "markdown" ? (
                <MarkdownRichPreview
                  content={draftText}
                  onJumpToLine={(ln) => {
                    if (previewLayout === "split") {
                      const editor = editorRef.current;
                      const model = editor?.getModel();
                      if (editor && model) {
                        const safeLine = Math.min(model.getLineCount(), Math.max(1, ln));
                        editor.setPosition({ lineNumber: safeLine, column: 1 });
                        editor.revealLineInCenter(safeLine);
                      }
                    }
                  }}
                />
              ) : previewSpec.kind === "svg" ? (
                <ImageZoomPreview
                  src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(draftText)}`}
                  alt={getFileName(filePath)}
                  fileSize={buffer?.fileSize}
                />
              ) : previewSpec.kind === "html" ? (
                <HtmlLivePreview content={draftText} />
              ) : previewSpec.kind === "sql" ? (
                inspection?.payload.kind === "sql" ? (
                  <SqlSchemaPreview
                    statements={inspection.payload.statements}
                    tables={inspection.payload.tables}
                    views={inspection.payload.views}
                    indexes={inspection.payload.indexes}
                    routines={inspection.payload.routines}
                    triggers={inspection.payload.triggers}
                    ctes={inspection.payload.ctes}
                    diagnostics={inspection.diagnostics}
                    onJumpToLine={(ln) => {
                      ensureEditorVisible(() => {
                        const editor = editorRef.current;
                        const model = editor?.getModel();
                        if (!editor || !model) return;
                        const safeLine = Math.min(model.getLineCount(), Math.max(1, ln));
                        editor.setPosition({ lineNumber: safeLine, column: 1 });
                        editor.revealLineInCenter(safeLine);
                        editor.focus();
                      });
                    }}
                  />
                ) : (
                  <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                    <Loader2 className="w-4 h-4 animate-spin mr-2" />
                    {tr("正在解析 SQL 结构...", "Parsing SQL schema...")}
                  </div>
                )
              ) : previewSpec.kind === "table" ? (
                inspection?.payload.kind === "table" ? (
                  <DataTablePreview
                    headers={inspection.payload.headers}
                    columnTypes={inspection.payload.columnTypes}
                    rows={inspection.payload.rows}
                    totalRows={inspection.payload.totalRows}
                    truncated={inspection.payload.truncated}
                    delimiterLabel={inspection.payload.delimiter === "\t" ? "TAB" : inspection.payload.delimiter}
                    onCopyCell={(v) => onNotify("info", tr("已复制单元格", "Copied cell"), v)}
                  />
                ) : (
                  <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                    <Loader2 className="w-4 h-4 animate-spin mr-2" />
                    {tr("正在解析表格数据...", "Parsing table data...")}
                  </div>
                )
              ) : previewSpec.kind === "tree" ? (
                inspection?.payload.kind === "tree" ? (
                  <StructuredTreePreview
                    value={inspection.payload.value}
                    rootType={inspection.payload.rootType}
                    nodeCount={inspection.payload.nodeCount}
                    maxDepth={inspection.payload.maxDepth}
                    diagnostics={inspection.diagnostics}
                    onJumpToLine={(ln) => {
                      ensureEditorVisible(() => {
                        const editor = editorRef.current;
                        const model = editor?.getModel();
                        if (!editor || !model) return;
                        const safeLine = Math.min(model.getLineCount(), Math.max(1, ln));
                        editor.setPosition({ lineNumber: safeLine, column: 1 });
                        editor.revealLineInCenter(safeLine);
                        editor.focus();
                      });
                    }}
                    onCopyPath={(p) => onNotify("info", tr("已复制节点路径", "Copied path"), p)}
                  />
                ) : inspection && !inspection.valid ? (
                  <div className="flex-1 flex items-center justify-center p-6">
                    <div
                      className="max-w-[440px] w-full rounded-[var(--radius-md)] border p-4 space-y-2"
                      style={{ backgroundColor: "var(--status-err-soft)", borderColor: "var(--status-err)" }}
                    >
                      <div className="text-body-sm font-semibold" style={{ color: "var(--status-err)" }}>
                        {inspection.summary || tr("文档存在语法错误", "Document contains syntax errors")}
                      </div>
                      {inspection.diagnostics.map((d, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => {
                            ensureEditorVisible(() => {
                              const editor = editorRef.current;
                              const model = editor?.getModel();
                              if (!editor || !model) return;
                              const safeLine = Math.min(model.getLineCount(), Math.max(1, d.line));
                              editor.setPosition({ lineNumber: safeLine, column: Math.max(1, d.col) });
                              editor.revealLineInCenter(safeLine);
                              editor.focus();
                            });
                          }}
                          className="block text-left font-mono-code text-footnote text-[var(--text-primary)] hover:underline cursor-pointer"
                        >
                          L{d.line}:{d.col} {d.message}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                    <Loader2 className="w-4 h-4 animate-spin mr-2" />
                    {tr("正在解析文档结构...", "Parsing document structure...")}
                  </div>
                )
              ) : null}
            </div>
          )}
        </div>

        {/* Custom RiffWave Editor Context Menu */}
        {editorContextMenu &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              ref={editorContextMenuRef}
              role="menu"
              aria-label={tr("编辑器右键菜单", "Editor context menu")}
              onContextMenu={(e) => e.preventDefault()}
              className="fixed z-[120] w-[224px] rounded-[var(--radius-md)] border p-1.5 text-caption select-none"
              style={{
                left: `${editorContextMenu.x}px`,
                top: `${editorContextMenu.y}px`,
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-default)",
                boxShadow: "var(--shadow-popover)",
              }}
            >
              {/* Navigation */}
              <button
                type="button"
                role="menuitem"
                disabled={!editorContextMenu.word}
                onClick={() => {
                  const ctx = editorContextMenu;
                  setEditorContextMenu(null);
                  if (ctx.word && ctx.position) {
                    void lookupSymbol("definition", {
                      position: ctx.position,
                      word: ctx.word,
                      qualifier: ctx.qualifier,
                    });
                  }
                }}
                className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
              >
                <span className="flex items-center gap-2 text-[var(--text-primary)]">
                  <Code2 className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{tr("转到定义", "Go to Definition")}</span>
                </span>
                <span className="text-micro font-mono-code text-[var(--text-muted)]">F12</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!editorContextMenu.word}
                onClick={() => {
                  const ctx = editorContextMenu;
                  setEditorContextMenu(null);
                  if (ctx.word && ctx.position) {
                    void lookupSymbol("usages", {
                      position: ctx.position,
                      word: ctx.word,
                      qualifier: ctx.qualifier,
                    });
                  }
                }}
                className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
              >
                <span className="flex items-center gap-2 text-[var(--text-primary)]">
                  <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{tr("查找所有引用", "Find References")}</span>
                </span>
                <span className="text-micro font-mono-code text-[var(--text-muted)]">Shift+F12</span>
              </button>

              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

              {/* AI Actions */}
              {!isReadOnly && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setEditorContextMenu(null);
                    openInlineEdit();
                  }}
                  className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <span className="flex items-center gap-2 text-[var(--accent-primary)] font-medium">
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{tr("内联 AI 编辑", "Inline AI Edit")}</span>
                  </span>
                  <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+I</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setEditorContextMenu(null);
                  triggerAskAi();
                }}
                className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="flex items-center gap-2 text-[var(--text-primary)]">
                  <Sparkles className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{tr("发送到 AI 提问", "Ask AI about Selection")}</span>
                </span>
                <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+L</span>
              </button>

              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

              {/* Clipboard & Selection */}
              {!isReadOnly && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setEditorContextMenu(null);
                    void handleContextCopy(true);
                  }}
                  className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <span className="flex items-center gap-2 text-[var(--text-primary)]">
                    <Scissors className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    <span>{editorContextMenu.hasSelection ? tr("剪切", "Cut") : tr("剪切当前行", "Cut Line")}</span>
                  </span>
                  <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+X</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setEditorContextMenu(null);
                  void handleContextCopy(false);
                }}
                className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="flex items-center gap-2 text-[var(--text-primary)]">
                  <Copy className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{editorContextMenu.hasSelection ? tr("复制", "Copy") : tr("复制当前行", "Copy Line")}</span>
                </span>
                <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+C</span>
              </button>
              {!isReadOnly && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setEditorContextMenu(null);
                    void handleContextPaste();
                  }}
                  className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <span className="flex items-center gap-2 text-[var(--text-primary)]">
                    <Clipboard className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    <span>{tr("粘贴", "Paste")}</span>
                  </span>
                  <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+V</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setEditorContextMenu(null);
                  const ed = editorRef.current;
                  const mdl = ed?.getModel();
                  if (ed && mdl) {
                    ed.setSelection(mdl.getFullModelRange());
                    ed.focus();
                  }
                }}
                className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="flex items-center gap-2 text-[var(--text-primary)]">
                  <BoxSelect className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{tr("全选", "Select All")}</span>
                </span>
                <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+A</span>
              </button>

              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

              {/* Editor Tools */}
              {!isReadOnly && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setEditorContextMenu(null);
                    void runFormat();
                  }}
                  className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <span className="flex items-center gap-2 text-[var(--text-primary)]">
                    <Wand2 className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    <span>{tr("格式化文档", "Format Document")}</span>
                  </span>
                  <span className="text-micro font-mono-code text-[var(--text-muted)]">Alt+Shift+F</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setEditorContextMenu(null);
                  editorRef.current?.focus();
                  void editorRef.current?.getAction("actions.find")?.run();
                }}
                className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="flex items-center gap-2 text-[var(--text-primary)]">
                  <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{tr("查找 / 替换", "Find / Replace")}</span>
                </span>
                <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+F</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setEditorContextMenu(null);
                  setWordWrap((v) => !v);
                }}
                className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="flex items-center gap-2 text-[var(--text-primary)]">
                  <WrapText className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{wordWrap ? tr("关闭自动换行", "Disable Word Wrap") : tr("开启自动换行", "Enable Word Wrap")}</span>
                </span>
              </button>

              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

              {/* File & Git */}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setEditorContextMenu(null);
                  void navigator.clipboard.writeText(filePath).then(() => {
                    onNotify("info", tr("已复制文件路径", "Copied file path"), filePath);
                  });
                }}
                className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="flex items-center gap-2 text-[var(--text-primary)]">
                  <FileCode2 className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{tr("复制相对路径", "Copy Relative Path")}</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setEditorContextMenu(null);
                  onCompareWithGitHead();
                }}
                className="w-full px-2 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="flex items-center gap-2 text-[var(--text-primary)]">
                  <GitCompareArrows className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{tr("与 Git HEAD 对比", "Compare with Git HEAD")}</span>
                </span>
              </button>
            </div>,
            document.body
          )}
      </div>
    );
  }
);
