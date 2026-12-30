import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Code2,
  Columns2,
  Copy,
  Eye,
  FileWarning,
  GitCompareArrows,
  ListTree,
  Loader2,
  Replace,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Wand2,
  WrapText,
  X,
} from "lucide-react";
import { resolveFormatOptionsForLanguage, useWorkbench } from "@/context/WorkbenchContext";
import { splitFileForFs } from "@/lib/file-path";
import { useI18n } from "@/lib/i18n";
import { t } from "@/lib/i18n-core";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import {
  extractColorSwatches,
  formatBytes,
  tokenizeCodeLine,
  tokenizeDocument,
  type SyntaxToken,
} from "@/lib/syntax";
import type {
  BinaryInspectionDto,
  DocumentInspection,
  HexWindowDto,
  SymbolItem,
  SymbolLocation,
  WindowedFileContent,
} from "@/types/riffwave";
import {
  ArchivePreview,
  DataTablePreview,
  DocxPreview,
  HexInspectorView,
  HtmlLivePreview,
  ImageZoomPreview,
  MarkdownRichPreview,
  PdfPreview,
  SqlSchemaPreview,
  StructuredTreePreview,
} from "./RichPreviewPane";
import {
  getFileName,
  getSymbolKindBadge,
  inferLanguageTag,
  sanitizeTokenClass,
  type EditorBufferState,
} from "./types";

const INSPECTABLE_LANGS = new Set([
  "sql",
  "json",
  "jsonc",
  "jsonl",
  "toml",
  "yaml",
  "ini",
  "dotenv",
  "properties",
  "csv",
  "tsv",
  "xml",
  "html",
  "svg",
]);

const TREE_PREVIEW_LANGS = new Set([
  "json",
  "jsonc",
  "jsonl",
  "toml",
  "yaml",
  "ini",
  "dotenv",
  "properties",
]);

const COLOR_SWATCH_LANGS = new Set(["css", "scss", "less", "svg"]);

const LINE_HEIGHT_PX = 21;
const FONT_SIZE_PX = 12.5;
const EDITOR_PAD_PX = 12;
const LARGE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_UNDO_STEPS = 150;

export interface UnifiedCodeEditorHandle {
  openFind: () => void;
  openReplace: () => void;
  openGoToLine: () => void;
  openOutline: () => void;
  goToDefinition: () => void;
  findUsages: () => void;
  formatDocument: () => void;
  save: () => void;
  jumpToLine: (line: number, col?: number) => void;
  focus: () => void;
}

interface UnifiedCodeEditorProps {
  workspacePath: string;
  isTauri: boolean;
  filePath: string;
  buffer: EditorBufferState | undefined;
  windowData: WindowedFileContent | null;
  windowLoading: boolean;
  windowError: string | null;
  startLine: number;
  windowLimit: number;
  highlightLine: number | null;
  jumpTarget: { line: number; col?: number; token: number } | null;
  saving: boolean;
  isFocusedPane: boolean;
  onFocusPane: () => void;
  onChangeStartLine: (nextLine: number) => void;
  onChangeWindowLimit: (nextLimit: number) => void;
  onChangeDraft: (nextText: string) => void;
  onSave: () => void;
  onRevert: () => void;
  onCompareWithSaved: () => void;
  onCompareWithGitHead: () => void;
  onOpenLocation: (path: string, opts?: { line?: number; col?: number }) => void;
  onActiveSymbolChange?: (symbol: string | null) => void;
  onHandoffToAi: () => void;
  onNotify: (
    tone: "info" | "success" | "warn" | "error",
    title: string,
    detail?: string
  ) => void;
}

interface HistorySnapshot {
  text: string;
  selStart: number;
  selEnd: number;
}

interface MatchSpan {
  start: number;
  end: number;
}

type PreviewLayout = "code" | "split" | "preview";

function offsetToLineCol(text: string, offset: number): { line: number; col: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNl = i;
    }
  }
  return { line, col: clamped - lastNl };
}

function lineColToOffset(text: string, line: number, col = 1): number {
  const targetLine = Math.max(1, line);
  let curLine = 1;
  let idx = 0;
  while (curLine < targetLine && idx < text.length) {
    if (text.charCodeAt(idx) === 10) curLine += 1;
    idx += 1;
  }
  const lineEnd = text.indexOf("\n", idx);
  const maxCol = (lineEnd === -1 ? text.length : lineEnd) - idx;
  return idx + Math.max(0, Math.min(Math.max(0, col - 1), maxCol));
}

function extractWordAtOffset(text: string, offset: number): string {
  const isIdent = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
  let s = Math.max(0, Math.min(offset, text.length));
  let e = s;
  if (s === text.length || !isIdent(text[s])) {
    if (s > 0 && isIdent(text[s - 1])) s -= 1;
    else return "";
    e = s;
  }
  while (s > 0 && isIdent(text[s - 1])) s -= 1;
  while (e < text.length && isIdent(text[e])) e += 1;
  const word = text.slice(s, e);
  if (/^\d+$/.test(word) || word.length < 1) return "";
  return word;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileSearchRegex(
  query: string,
  opts: { isRegex: boolean; caseSensitive: boolean; wholeWord: boolean }
): { regex: RegExp | null; error: string | null } {
  if (!query) return { regex: null, error: null };
  let source = opts.isRegex ? query : escapeRegExp(query);
  if (opts.wholeWord) source = `\\b(?:${source})\\b`;
  const flags = opts.caseSensitive ? "g" : "gi";
  try {
    return { regex: new RegExp(source, flags), error: null };
  } catch (err) {
    return {
      regex: null,
      error: err instanceof Error ? err.message : t("无效正则表达式", "Invalid regular expression"),
    };
  }
}

/** Render a single line with syntax tokens AND optional search match highlight spans */
function renderHighlightedCodeLine(
  line: string,
  language: string,
  lineMatches: Array<{ start: number; end: number; active: boolean }> | undefined,
  precomputedTokens?: SyntaxToken[]
) {
  if (line.length === 0) return "\u00A0";

  // Safety cap for minified single-line giants
  if (line.length > 4000) {
    return <span>{line}</span>;
  }

  const tokens = precomputedTokens ?? tokenizeCodeLine(line, language);
  if (!lineMatches || lineMatches.length === 0) {
    return tokens.map((tok, ti) => (
      <span
        key={ti}
        className={sanitizeTokenClass(tok.cls)}
        style={{ fontStyle: "normal" }}
      >
        {tok.text}
      </span>
    ));
  }

  // Merge syntax token slices with match overlay ranges
  const nodes: React.ReactNode[] = [];
  let charPos = 0;
  let mIdx = 0;
  let k = 0;

  for (const tok of tokens) {
    const tokStart = charPos;
    const tokEnd = tokStart + tok.text.length;
    const cls = sanitizeTokenClass(tok.cls);

    while (mIdx < lineMatches.length && lineMatches[mIdx].end <= tokStart) {
      mIdx += 1;
    }

    let cursor = tokStart;
    let scan = mIdx;
    while (scan < lineMatches.length && lineMatches[scan].start < tokEnd) {
      const m = lineMatches[scan];
      const hs = Math.max(cursor, m.start);
      const he = Math.min(tokEnd, m.end);
      if (hs > cursor) {
        nodes.push(
          <span key={k++} className={cls} style={{ fontStyle: "normal" }}>
            {line.slice(cursor, hs)}
          </span>
        );
      }
      if (he > hs) {
        nodes.push(
          <span
            key={k++}
            className={`${cls ?? ""} rounded-[2px]`}
            style={{
              fontStyle: "normal",
              backgroundColor: m.active
                ? "color-mix(in srgb, var(--accent-primary) 42%, transparent)"
                : "color-mix(in srgb, var(--syn-fn) 24%, transparent)",
              boxShadow: m.active
                ? "inset 0 0 0 1px var(--accent-primary)"
                : undefined,
            }}
          >
            {line.slice(hs, he)}
          </span>
        );
        cursor = he;
      }
      if (m.end <= tokEnd) {
        scan += 1;
      } else {
        break;
      }
    }

    if (cursor < tokEnd) {
      nodes.push(
        <span key={k++} className={cls} style={{ fontStyle: "normal" }}>
          {line.slice(cursor, tokEnd)}
        </span>
      );
    }
    charPos = tokEnd;
  }

  return nodes;
}

export const UnifiedCodeEditor = forwardRef<UnifiedCodeEditorHandle, UnifiedCodeEditorProps>(
  function UnifiedCodeEditor(
    {
      workspacePath,
      isTauri,
      filePath,
      buffer,
      windowData,
      windowLoading,
      windowError,
      startLine,
      windowLimit,
      highlightLine,
      jumpTarget,
      saving,
      isFocusedPane,
      onFocusPane,
      onChangeStartLine,
      onChangeWindowLimit,
      onChangeDraft,
      onSave,
      onRevert,
      onCompareWithSaved,
      onCompareWithGitHead,
      onOpenLocation,
      onActiveSymbolChange,
      onHandoffToAi,
      onNotify,
    },
    ref
  ) {
    const [wordWrap, setWordWrap] = useState(false);
    const [confirmRevert, setConfirmRevert] = useState(false);
    const [copied, setCopied] = useState(false);
    const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({
      line: 1,
      col: 1,
    });
    const [formatting, setFormatting] = useState(false);
    const [lastFormatter, setLastFormatter] = useState<string | null>(null);
    const [previewLayout, setPreviewLayout] = useState<PreviewLayout>("code");
    const [inspection, setInspection] = useState<DocumentInspection | null>(null);

    // Rich Binary / Media / Office / Archive / Hex state
    const [binaryInfo, setBinaryInfo] = useState<BinaryInspectionDto | null>(null);
    const [binaryLoading, setBinaryLoading] = useState(false);
    const [binaryError, setBinaryError] = useState<string | null>(null);
    const [binaryViewMode, setBinaryViewMode] = useState<"rich" | "hex">("rich");
    const [hexWindow, setHexWindow] = useState<HexWindowDto | null>(null);
    const [hexLoading, setHexLoading] = useState(false);
    const [hexError, setHexError] = useState<string | null>(null);
    const [hexOffset, setHexOffset] = useState(0);

    // In-file Find & Replace bar
    const [findOpen, setFindOpen] = useState(false);
    const [replaceOpen, setReplaceOpen] = useState(false);
    const [findQuery, setFindQuery] = useState("");
    const [replaceText, setReplaceText] = useState("");
    const [findCase, setFindCase] = useState(false);
    const [findWord, setFindWord] = useState(false);
    const [findRegex, setFindRegex] = useState(false);
    const [activeMatchIdx, setActiveMatchIdx] = useState(0);

    // Go to Line bar
    const [goLineOpen, setGoLineOpen] = useState(false);
    const [goLineInput, setGoLineInput] = useState("1");

    // Windowed Mmap Read-Only jump input
    const [mmapJumpInput, setMmapJumpInput] = useState(String(startLine));

    // File Outline / Structure popover
    const [outlineOpen, setOutlineOpen] = useState(false);
    const [outlineFilter, setOutlineFilter] = useState("");
    const [symbols, setSymbols] = useState<SymbolItem[]>([]);
    const [symbolsLoading, setSymbolsLoading] = useState(false);

    // Navigation results popover (Definitions / Usages)
    const [navPopover, setNavPopover] = useState<{
      title: string;
      symbol: string;
      items: SymbolLocation[];
      loading: boolean;
    } | null>(null);

    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const highlightPreRef = useRef<HTMLPreElement | null>(null);
    const gutterRef = useRef<HTMLDivElement | null>(null);
    const findInputRef = useRef<HTMLInputElement | null>(null);
    const goLineInputRef = useRef<HTMLInputElement | null>(null);
    const mmapJumpInputRef = useRef<HTMLInputElement | null>(null);
    const highlightRowRef = useRef<HTMLDivElement | null>(null);
    const outlineRef = useRef<HTMLDivElement | null>(null);

    // Multi-step Undo / Redo history stack per mounted file
    const historyRef = useRef<HistorySnapshot[]>([]);
    const historyIdxRef = useRef(-1);
    const { preferences } = useWorkbench();
    const { tr } = useI18n();
    const lastHistoryPushTimeRef = useRef(0);
    const historyFileRef = useRef<string | null>(null);
    const lastHandledJumpRef = useRef<number | null>(null);

    const language = inferLanguageTag(
      filePath,
      buffer?.loaded ? buffer.language : windowData?.language
    );
    const previewSpec = useMemo<{
      kind: "markdown" | "sql" | "table" | "tree" | "html" | "svg";
      label: string;
    } | null>(() => {
      if (language === "markdown") return { kind: "markdown", label: tr("预览", "Preview") };
      if (language === "sql") return { kind: "sql", label: tr("结构/ER", "Schema/ER") };
      if (language === "csv" || language === "tsv") return { kind: "table", label: tr("表格", "Table") };
      if (TREE_PREVIEW_LANGS.has(language)) return { kind: "tree", label: tr("结构树", "Tree") };
      if (language === "html") return { kind: "html", label: tr("预览", "Preview") };
      if (language === "svg") return { kind: "svg", label: tr("预览", "Preview") };
      return null;
    }, [language, tr]);
    const supportsPreview = previewSpec !== null;

    const isBinary = Boolean(windowData?.isBinary || buffer?.isBinary);
    const effectiveSize = buffer?.loaded
      ? buffer.fileSize
      : windowData?.fileSize ?? 0;
    const isLargeMmapFile = effectiveSize > LARGE_FILE_BYTES;
    const isReadOnlyMode =
      isBinary ||
      isLargeMmapFile ||
      Boolean(buffer?.readOnly) ||
      Boolean(buffer?.blockedReason);

    const draftText = buffer?.loaded ? buffer.draftContent : "";
    const isDirty = Boolean(
      buffer?.loaded && !isReadOnlyMode && buffer.draftContent !== buffer.savedContent
    );

    const colorSwatches = useMemo(
      () =>
        !isReadOnlyMode && COLOR_SWATCH_LANGS.has(language) && draftText
          ? extractColorSwatches(draftText, 12)
          : [],
      [isReadOnlyMode, language, draftText]
    );

    // Reset per-file ephemeral UI cleanly when switching files
    useEffect(() => {
      setConfirmRevert(false);
      setOutlineOpen(false);
      setOutlineFilter("");
      setNavPopover(null);
      setLastFormatter(null);
      setPreviewLayout("code");
      setInspection(null);
      setBinaryInfo(null);
      setBinaryError(null);
      setBinaryViewMode("rich");
      setHexWindow(null);
      setHexError(null);
      setHexOffset(0);
      setActiveMatchIdx(0);
      setCursorPos({ line: 1, col: 1 });
      historyFileRef.current = null;
      historyRef.current = [];
      historyIdxRef.current = -1;
      lastHandledJumpRef.current = null;
    }, [filePath]);

    // Debounced live structural inspection & diagnostics for SQL / JSON / TOML / YAML / CSV / XML / HTML
    useEffect(() => {
      if (!buffer?.loaded || isReadOnlyMode || !INSPECTABLE_LANGS.has(language)) {
        setInspection(null);
        return;
      }
      let cancelled = false;
      const timer = window.setTimeout(async () => {
        try {
          const res = await riffwaveApi.inspectDocument(draftText, language);
          if (!cancelled) setInspection(res);
        } catch {
          if (!cancelled) setInspection(null);
        }
      }, 280);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [buffer?.loaded, isReadOnlyMode, draftText, language]);

    // Inspect binary / image / PDF / XLSX / DOCX / ZIP files
    useEffect(() => {
      if (!isBinary || !isTauri || !filePath) {
        setBinaryInfo(null);
        setBinaryError(null);
        setBinaryLoading(false);
        return;
      }
      const { root, rel, isExternal } = splitFileForFs(workspacePath, filePath);
      if (!isExternal && !root) {
        setBinaryInfo(null);
        setBinaryError(null);
        setBinaryLoading(false);
        return;
      }
      let cancelled = false;
      setBinaryLoading(true);
      setBinaryError(null);
      riffwaveApi
        .inspectBinaryFile(root, rel)
        .then((res) => {
          if (!cancelled) setBinaryInfo(res);
        })
        .catch((err) => {
          if (!cancelled) {
            setBinaryInfo(null);
            setBinaryError(err instanceof Error ? err.message : String(err));
          }
        })
        .finally(() => {
          if (!cancelled) setBinaryLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }, [isBinary, isTauri, workspacePath, filePath]);

    // Windowed Hex reader for binary files (or when user toggles Hex view)
    useEffect(() => {
      const needHex =
        isBinary &&
        isTauri &&
        filePath &&
        (binaryViewMode === "hex" || binaryInfo?.kind === "binary");
      if (!needHex) return;
      const { root, rel, isExternal } = splitFileForFs(workspacePath, filePath);
      if (!isExternal && !root) return;
      let cancelled = false;
      setHexLoading(true);
      setHexError(null);
      riffwaveApi
        .readHexWindow(root, rel, hexOffset, 4096)
        .then((res) => {
          if (!cancelled) setHexWindow(res);
        })
        .catch((err) => {
          if (!cancelled) setHexError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setHexLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }, [isBinary, isTauri, workspacePath, filePath, binaryViewMode, binaryInfo?.kind, hexOffset]);

    // Initialize undo history once buffer loads for current file
    useEffect(() => {
      if (buffer?.loaded && historyFileRef.current !== filePath) {
        historyFileRef.current = filePath;
        historyRef.current = [
          { text: buffer.draftContent, selStart: 0, selEnd: 0 },
        ];
        historyIdxRef.current = 0;
      }
    }, [buffer?.loaded, buffer?.draftContent, filePath]);

    useEffect(() => {
      setConfirmRevert(false);
    }, [isDirty]);

    useEffect(() => {
      setMmapJumpInput(String(windowData?.startLine ?? startLine));
    }, [windowData?.startLine, startLine]);

    useEffect(() => {
      if (highlightLine && highlightRowRef.current) {
        highlightRowRef.current.scrollIntoView({
          block: "center",
          behavior: "smooth",
        });
      }
    }, [highlightLine, windowData]);

    // Dismiss outline popover on outside click
    useEffect(() => {
      if (!outlineOpen) return;
      const onDown = (e: MouseEvent) => {
        if (outlineRef.current && !outlineRef.current.contains(e.target as Node)) {
          setOutlineOpen(false);
        }
      };
      window.addEventListener("mousedown", onDown);
      return () => window.removeEventListener("mousedown", onDown);
    }, [outlineOpen]);

    // Lazy background symbol extraction for Breadcrumb & Outline
    useEffect(() => {
      if (!buffer?.loaded || isReadOnlyMode) {
        setSymbols([]);
        onActiveSymbolChange?.(null);
        return;
      }
      let cancelled = false;
      const timer = window.setTimeout(async () => {
        setSymbolsLoading(true);
        try {
          const res = await riffwaveApi.getFileSymbols(draftText, language);
          if (!cancelled) setSymbols(res);
        } catch {
          if (!cancelled) setSymbols([]);
        } finally {
          if (!cancelled) setSymbolsLoading(false);
        }
      }, 260);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [buffer?.loaded, isReadOnlyMode, draftText, language, onActiveSymbolChange]);

    // Update active symbol for Breadcrumb based on cursor line
    useEffect(() => {
      if (!onActiveSymbolChange) return;
      if (symbols.length === 0 || isReadOnlyMode) {
        onActiveSymbolChange(null);
        return;
      }
      let current: SymbolItem | null = null;
      for (const s of symbols) {
        if (s.line <= cursorPos.line) {
          current = s;
        } else {
          break;
        }
      }
      onActiveSymbolChange(current ? current.name : null);
    }, [cursorPos.line, symbols, isReadOnlyMode, onActiveSymbolChange]);

    const pushHistory = useCallback(
      (nextText: string, selStart: number, selEnd: number, coalesce = false) => {
        const stack = historyRef.current;
        const idx = historyIdxRef.current;
        const now = Date.now();
        if (
          coalesce &&
          idx >= 0 &&
          stack[idx] &&
          now - lastHistoryPushTimeRef.current < 480
        ) {
          stack[idx] = { text: nextText, selStart, selEnd };
          lastHistoryPushTimeRef.current = now;
          return;
        }
        const sliced = stack.slice(0, idx + 1);
        if (sliced.length > 0 && sliced[sliced.length - 1].text === nextText) {
          sliced[sliced.length - 1] = { text: nextText, selStart, selEnd };
          historyRef.current = sliced;
          historyIdxRef.current = sliced.length - 1;
          lastHistoryPushTimeRef.current = now;
          return;
        }
        sliced.push({ text: nextText, selStart, selEnd });
        if (sliced.length > MAX_UNDO_STEPS) {
          sliced.shift();
        }
        historyRef.current = sliced;
        historyIdxRef.current = sliced.length - 1;
        lastHistoryPushTimeRef.current = now;
      },
      []
    );

    const applyEdit = useCallback(
      (
        nextText: string,
        selStart: number,
        selEnd = selStart,
        opts?: { coalesce?: boolean; focus?: boolean }
      ) => {
        pushHistory(nextText, selStart, selEnd, Boolean(opts?.coalesce));
        onChangeDraft(nextText);
        window.requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          if (opts?.focus !== false) el.focus();
          el.setSelectionRange(selStart, selEnd);
          setCursorPos(offsetToLineCol(nextText, selStart));
        });
      },
      [onChangeDraft, pushHistory]
    );

    const handleUndo = useCallback(() => {
      if (historyIdxRef.current <= 0) return;
      historyIdxRef.current -= 1;
      const snap = historyRef.current[historyIdxRef.current];
      if (!snap) return;
      onChangeDraft(snap.text);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(snap.selStart, snap.selEnd);
        setCursorPos(offsetToLineCol(snap.text, snap.selStart));
      });
    }, [onChangeDraft]);

    const handleRedo = useCallback(() => {
      if (historyIdxRef.current >= historyRef.current.length - 1) return;
      historyIdxRef.current += 1;
      const snap = historyRef.current[historyIdxRef.current];
      if (!snap) return;
      onChangeDraft(snap.text);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(snap.selStart, snap.selEnd);
        setCursorPos(offsetToLineCol(snap.text, snap.selStart));
      });
    }, [onChangeDraft]);

    const scrollLineIntoView = useCallback((line: number, col = 1) => {
      const el = textareaRef.current;
      if (!el) return;
      const offset = lineColToOffset(el.value, line, col);
      el.focus();
      el.setSelectionRange(offset, offset);
      setCursorPos({ line: Math.max(1, line), col: Math.max(1, col) });
      const targetTop = Math.max(
        0,
        (Math.max(1, line) - 1) * LINE_HEIGHT_PX - el.clientHeight * 0.35
      );
      el.scrollTop = targetTop;
      if (highlightPreRef.current) highlightPreRef.current.scrollTop = targetTop;
      if (gutterRef.current) gutterRef.current.scrollTop = targetTop;
    }, []);

    // Handle external jumpTarget (from Quick Open, Find in Files, Find Usages)
    useEffect(() => {
      if (!jumpTarget || lastHandledJumpRef.current === jumpTarget.token) return;
      if (isReadOnlyMode) {
        lastHandledJumpRef.current = jumpTarget.token;
        return;
      }
      if (!buffer?.loaded) return;
      lastHandledJumpRef.current = jumpTarget.token;
      window.requestAnimationFrame(() => {
        scrollLineIntoView(jumpTarget.line, jumpTarget.col ?? 1);
      });
    }, [jumpTarget, buffer?.loaded, isReadOnlyMode, scrollLineIntoView]);

    // In-file Find matches
    const compiledFind = useMemo(
      () =>
        findOpen && findQuery
          ? compileSearchRegex(findQuery, {
              isRegex: findRegex,
              caseSensitive: findCase,
              wholeWord: findWord,
            })
          : { regex: null, error: null },
      [findOpen, findQuery, findRegex, findCase, findWord]
    );

    const matches = useMemo<MatchSpan[]>(() => {
      if (!compiledFind.regex || !draftText || isReadOnlyMode) return [];
      const re = new RegExp(compiledFind.regex.source, compiledFind.regex.flags);
      const out: MatchSpan[] = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(draftText)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        out.push({ start: m.index, end: m.index + m[0].length });
        if (out.length >= 2000) break;
      }
      return out;
    }, [compiledFind.regex, draftText, isReadOnlyMode]);

    useEffect(() => {
      if (matches.length === 0) {
        setActiveMatchIdx(0);
      } else if (activeMatchIdx >= matches.length) {
        setActiveMatchIdx(0);
      }
    }, [matches.length, activeMatchIdx]);

    const jumpToMatch = useCallback(
      (idx: number) => {
        if (matches.length === 0) return;
        const wrapped = ((idx % matches.length) + matches.length) % matches.length;
        setActiveMatchIdx(wrapped);
        const target = matches[wrapped];
        const el = textareaRef.current;
        if (!el) return;
        el.setSelectionRange(target.start, target.end);
        const pos = offsetToLineCol(el.value, target.start);
        setCursorPos(pos);
        const targetTop = Math.max(
          0,
          (pos.line - 1) * LINE_HEIGHT_PX - el.clientHeight * 0.35
        );
        el.scrollTop = targetTop;
        if (highlightPreRef.current) highlightPreRef.current.scrollTop = targetTop;
        if (gutterRef.current) gutterRef.current.scrollTop = targetTop;
      },
      [matches]
    );

    const handleReplaceOne = useCallback(() => {
      if (matches.length === 0 || isReadOnlyMode) return;
      const target = matches[activeMatchIdx] ?? matches[0];
      if (!target) return;
      let replacement = replaceText;
      if (findRegex && compiledFind.regex) {
        try {
          const singleRe = new RegExp(
            compiledFind.regex.source,
            compiledFind.regex.flags.replace("g", "")
          );
          replacement = draftText
            .slice(target.start, target.end)
            .replace(singleRe, replaceText);
        } catch {
          replacement = replaceText;
        }
      }
      const next =
        draftText.slice(0, target.start) + replacement + draftText.slice(target.end);
      applyEdit(next, target.start, target.start + replacement.length);
    }, [
      matches,
      activeMatchIdx,
      isReadOnlyMode,
      replaceText,
      findRegex,
      compiledFind.regex,
      draftText,
      applyEdit,
    ]);

    const handleReplaceAll = useCallback(() => {
      if (!compiledFind.regex || matches.length === 0 || isReadOnlyMode) return;
      const count = matches.length;
      const next = draftText.replace(compiledFind.regex, replaceText);
      const caret = textareaRef.current?.selectionStart ?? 0;
      applyEdit(next, Math.min(caret, next.length), Math.min(caret, next.length));
      onNotify("success", tr(`已替换 ${count} 处匹配`, `Replaced ${count} matches`), getFileName(filePath));
    }, [compiledFind.regex, matches.length, isReadOnlyMode, draftText, replaceText, applyEdit, onNotify, filePath, tr]);

    // Format Document (records into Undo stack!)
    const handleFormatDocument = useCallback(async () => {
      if (!buffer?.loaded || isReadOnlyMode || formatting) return;
      setFormatting(true);
      try {
        const { root, rel } = splitFileForFs(workspacePath, filePath);
        const res = await riffwaveApi.formatDocument(
          root,
          rel,
          buffer.draftContent,
          language,
          resolveFormatOptionsForLanguage(preferences, language)
        );
        setLastFormatter(res.formatter);
        if (res.changed) {
          const caret = Math.min(
            textareaRef.current?.selectionStart ?? 0,
            res.formatted.length
          );
          applyEdit(res.formatted, caret, caret);
          onNotify("success", tr(`已使用 ${res.formatter} 格式化`, `Formatted with ${res.formatter}`), getFileName(filePath));
        } else {
          onNotify("info", tr(`代码已符合 ${res.formatter} 规范`, `Already formatted (${res.formatter})`), getFileName(filePath));
        }
      } catch (err) {
        onNotify(
          "warn",
          tr("格式化失败或未安装格式化器", "Formatting failed or formatter unavailable"),
          err instanceof Error ? err.message : String(err)
        );
      } finally {
        setFormatting(false);
      }
    }, [buffer, isReadOnlyMode, formatting, workspacePath, filePath, language, preferences, applyEdit, onNotify, tr]);

    // Go to Definition (Ctrl+B or Ctrl+Click)
    const runGoToDefinition = useCallback(
      async (explicitOffset?: number) => {
        if (!buffer?.loaded || isReadOnlyMode) return;
        const { isExternal } = splitFileForFs(workspacePath, filePath);
        if (!workspacePath.trim() || isExternal) {
          onNotify("info", tr("跨文件跳转定义需要先打开所在项目目录", "Open a project folder to go to definition across files"));
          return;
        }
        const offset =
          typeof explicitOffset === "number"
            ? explicitOffset
            : textareaRef.current?.selectionStart ?? 0;
        const symbol = extractWordAtOffset(buffer.draftContent, offset);
        if (!symbol) {
          onNotify("info", tr("请将光标放在标识符上再跳转定义", "Place cursor on an identifier to go to definition"));
          return;
        }
        setNavPopover({
          title: tr("跳转到定义", "Go to Definition"),
          symbol,
          items: [],
          loading: true,
        });
        try {
          const defs = await riffwaveApi.findSymbolDefinitions(
            workspacePath,
            symbol,
            filePath
          );
          if (defs.length === 0) {
            setNavPopover(null);
            onNotify("info", tr(`未找到「${symbol}」的定义`, `Definition not found for "${symbol}"`));
          } else if (defs.length === 1) {
            setNavPopover(null);
            const target = defs[0];
            if (target.isCurrentFile || target.path === filePath) {
              scrollLineIntoView(target.line, target.col);
            } else {
              onOpenLocation(target.path, { line: target.line, col: target.col });
            }
          } else {
            setNavPopover({
              title: tr("选择定义位置", "Select Definition"),
              symbol,
              items: defs,
              loading: false,
            });
          }
        } catch (err) {
          setNavPopover(null);
          onNotify(
            "error",
            tr("查找定义失败", "Failed to find definitions"),
            err instanceof Error ? err.message : String(err)
          );
        }
      },
      [buffer, isReadOnlyMode, workspacePath, filePath, scrollLineIntoView, onOpenLocation, onNotify, tr]
    );

    // Find Usages (Alt+F7)
    const runFindUsages = useCallback(async () => {
      if (!buffer?.loaded || isReadOnlyMode) return;
      const { isExternal } = splitFileForFs(workspacePath, filePath);
      if (!workspacePath.trim() || isExternal) {
        onNotify("info", tr("跨文件查找引用需要先打开所在项目目录", "Open a project folder to find usages across files"));
        return;
      }
      const offset = textareaRef.current?.selectionStart ?? 0;
      const symbol = extractWordAtOffset(buffer.draftContent, offset);
      if (!symbol) {
        onNotify("info", tr("请将光标放在标识符上再查找引用", "Place cursor on an identifier to find usages"));
        return;
      }
      setNavPopover({
        title: tr("查找引用", "Find Usages"),
        symbol,
        items: [],
        loading: true,
      });
      try {
        const items = await riffwaveApi.findSymbolUsages(workspacePath, symbol, 200);
        setNavPopover({
          title: tr(`引用结果（${items.length}）`, `Usages (${items.length})`),
          symbol,
          items,
          loading: false,
        });
      } catch (err) {
        setNavPopover(null);
        onNotify(
          "error",
          tr("查找引用失败", "Failed to find usages"),
          err instanceof Error ? err.message : String(err)
        );
      }
    }, [buffer, isReadOnlyMode, workspacePath, filePath, onNotify, tr]);

    const openFindBar = useCallback(
      (withReplace: boolean) => {
        if (isReadOnlyMode) {
          mmapJumpInputRef.current?.focus();
          return;
        }
        const el = textareaRef.current;
        if (el && el.selectionEnd > el.selectionStart) {
          const sel = el.value.slice(el.selectionStart, el.selectionEnd);
          if (sel && !sel.includes("\n") && sel.length <= 120) {
            setFindQuery(sel);
          }
        }
        setFindOpen(true);
        setReplaceOpen(withReplace);
        window.requestAnimationFrame(() => findInputRef.current?.focus());
      },
      [isReadOnlyMode]
    );

    const openGoToLineBar = useCallback(() => {
      if (isReadOnlyMode) {
        mmapJumpInputRef.current?.focus();
        mmapJumpInputRef.current?.select();
        return;
      }
      setGoLineInput(String(cursorPos.line));
      setGoLineOpen(true);
      window.requestAnimationFrame(() => {
        goLineInputRef.current?.focus();
        goLineInputRef.current?.select();
      });
    }, [isReadOnlyMode, cursorPos.line]);

    useImperativeHandle(
      ref,
      () => ({
        openFind: () => openFindBar(false),
        openReplace: () => openFindBar(true),
        openGoToLine: () => openGoToLineBar(),
        openOutline: () => {
          if (!isReadOnlyMode) setOutlineOpen((v) => !v);
        },
        goToDefinition: () => void runGoToDefinition(),
        findUsages: () => void runFindUsages(),
        formatDocument: () => void handleFormatDocument(),
        save: () => {
          if (!isReadOnlyMode && isDirty && !saving) onSave();
        },
        jumpToLine: (line: number, col?: number) => {
          if (isReadOnlyMode) {
            onChangeStartLine(Math.max(1, line - 12));
          } else {
            scrollLineIntoView(line, col ?? 1);
          }
        },
        focus: () => textareaRef.current?.focus(),
      }),
      [
        openFindBar,
        openGoToLineBar,
        isReadOnlyMode,
        runGoToDefinition,
        runFindUsages,
        handleFormatDocument,
        isDirty,
        saving,
        onSave,
        onChangeStartLine,
        scrollLineIntoView,
      ]
    );

    // Split lines & build per-line match overlay map for syntax backdrop
    const lines = useMemo(
      () => (isReadOnlyMode ? [] : draftText.split("\n")),
      [isReadOnlyMode, draftText]
    );

    const lineMatchesMap = useMemo(() => {
      if (matches.length === 0 || isReadOnlyMode) return null;
      const map = new Map<number, Array<{ start: number; end: number; active: boolean }>>();
      // Precompute line start offsets
      const starts: number[] = new Array(lines.length);
      let acc = 0;
      for (let i = 0; i < lines.length; i += 1) {
        starts[i] = acc;
        acc += lines[i].length + 1;
      }
      let lineIdx = 0;
      for (let mi = 0; mi < matches.length; mi += 1) {
        const m = matches[mi];
        while (lineIdx + 1 < starts.length && starts[lineIdx + 1] <= m.start) {
          lineIdx += 1;
        }
        let scanLine = lineIdx;
        while (scanLine < lines.length && starts[scanLine] < m.end) {
          const ls = Math.max(0, m.start - starts[scanLine]);
          const le = Math.min(lines[scanLine].length, m.end - starts[scanLine]);
          if (le > ls) {
            const existing = map.get(scanLine) ?? [];
            existing.push({ start: ls, end: le, active: mi === activeMatchIdx });
            map.set(scanLine, existing);
          }
          scanLine += 1;
        }
      }
      return map;
    }, [matches, activeMatchIdx, lines, isReadOnlyMode]);

    // Stateful multi-line tokenization for editable documents (fast plain fallback for >6000 lines)
    const tokenizedLines = useMemo(
      () => (isReadOnlyMode || lines.length > 6000 ? null : tokenizeDocument(draftText, language)),
      [isReadOnlyMode, lines.length, draftText, language]
    );

    // Stateful tokenization for visible Mmap read-only window
    const mmapTokenizedLines = useMemo(
      () =>
        !isReadOnlyMode || !windowData || windowData.isBinary
          ? null
          : tokenizeDocument(windowData.lines.join("\n"), language),
      [isReadOnlyMode, windowData, language]
    );

    // Memoize rendered syntax lines cleanly (zero italics)
    const renderedHighlightLines = useMemo(() => {
      if (isReadOnlyMode) return null;
      return lines.map((line, i) => {
        const lm = lineMatchesMap?.get(i);
        const isActiveLine = i + 1 === cursorPos.line;
        return (
          <div
            key={i}
            style={{
              height: wordWrap ? undefined : `${LINE_HEIGHT_PX}px`,
              minHeight: `${LINE_HEIGHT_PX}px`,
              lineHeight: `${LINE_HEIGHT_PX}px`,
              backgroundColor: isActiveLine
                ? "color-mix(in srgb, var(--syn-fn) 8%, transparent)"
                : "transparent",
            }}
          >
            {renderHighlightedCodeLine(line, language, lm, tokenizedLines?.[i])}
          </div>
        );
      });
    }, [isReadOnlyMode, lines, lineMatchesMap, cursorPos.line, wordWrap, language, tokenizedLines]);

    const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      const mod = e.ctrlKey || e.metaKey;

      // Custom Undo / Redo (preserves programmatic edits like Format / Replace All / Tab)
      if (mod && !e.altKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "y") {
        e.preventDefault();
        handleRedo();
        return;
      }

      // Tab / Shift+Tab block indent & outdent (2 spaces)
      if (e.key === "Tab") {
        e.preventDefault();
        const el = e.currentTarget;
        const val = el.value;
        const start = el.selectionStart;
        const end = el.selectionEnd;

        if (!e.shiftKey && start === end) {
          const next = `${val.slice(0, start)}  ${val.slice(end)}`;
          applyEdit(next, start + 2, start + 2);
          return;
        }

        const blockStart = val.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
        const blockEndIdx = val.indexOf("\n", end);
        const blockEnd = blockEndIdx === -1 ? val.length : blockEndIdx;
        const block = val.slice(blockStart, blockEnd);
        const blockLines = block.split("\n");

        let startDelta = 0;
        let totalDelta = 0;
        const updatedLines = blockLines.map((ln, idx) => {
          if (e.shiftKey) {
            const removed = ln.startsWith("  ") ? 2 : ln.startsWith(" ") || ln.startsWith("\t") ? 1 : 0;
            if (idx === 0) startDelta = -removed;
            totalDelta -= removed;
            return ln.slice(removed);
          }
          if (idx === 0) startDelta = 2;
          totalDelta += 2;
          return `  ${ln}`;
        });

        const next = `${val.slice(0, blockStart)}${updatedLines.join("\n")}${val.slice(blockEnd)}`;
        const nextStart = Math.max(blockStart, start + startDelta);
        const nextEnd = Math.max(nextStart, end + totalDelta);
        applyEdit(next, nextStart, nextEnd);
        return;
      }

      // Enter auto-indent matching leading whitespace (+2 after block opener)
      if (e.key === "Enter" && !mod && !e.altKey && !isImeComposing(e)) {
        e.preventDefault();
        const el = e.currentTarget;
        const val = el.value;
        const start = el.selectionStart;
        const end = el.selectionEnd;
        const lineStart = val.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
        const currentLineBefore = val.slice(lineStart, start);
        const indent = currentLineBefore.match(/^\s*/)?.[0] ?? "";
        const trimmedBefore = currentLineBefore.trimEnd();
        const opener = trimmedBefore[trimmedBefore.length - 1];
        const extra =
          opener === "{" || opener === "[" || opener === "(" || opener === ":"
            ? "  "
            : "";
        const insertion = `\n${indent}${extra}`;
        const next = `${val.slice(0, start)}${insertion}${val.slice(end)}`;
        applyEdit(next, start + insertion.length, start + insertion.length);
        return;
      }

      if (e.key === "Escape") {
        if (navPopover) {
          e.preventDefault();
          setNavPopover(null);
        } else if (outlineOpen) {
          e.preventDefault();
          setOutlineOpen(false);
        } else if (goLineOpen) {
          e.preventDefault();
          setGoLineOpen(false);
        } else if (findOpen) {
          e.preventDefault();
          setFindOpen(false);
        }
      }
    };

    const syncScroll = (el: HTMLTextAreaElement) => {
      if (highlightPreRef.current) {
        highlightPreRef.current.scrollTop = el.scrollTop;
        highlightPreRef.current.scrollLeft = el.scrollLeft;
      }
      if (gutterRef.current) {
        gutterRef.current.scrollTop = el.scrollTop;
      }
    };

    const filteredSymbols = useMemo(() => {
      const q = outlineFilter.trim().toLowerCase();
      if (!q) return symbols;
      return symbols.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.kind.toLowerCase().includes(q) ||
          (s.detail?.toLowerCase().includes(q) ?? false)
      );
    }, [symbols, outlineFilter]);

    const handleCopyVisible = async () => {
      const text = isReadOnlyMode
        ? windowData?.lines.join("\n") ?? ""
        : draftText;
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      } catch {
        // ignore clipboard denial
      }
    };

    const commitMmapJump = () => {
      const total = windowData?.totalLines ?? 0;
      const parsed = Number.parseInt(mmapJumpInput, 10);
      if (Number.isNaN(parsed)) {
        setMmapJumpInput(String(startLine));
        return;
      }
      const clamped = Math.max(1, Math.min(parsed, Math.max(1, total)));
      onChangeStartLine(clamped);
    };

    const commitGoLine = () => {
      const raw = goLineInput.trim();
      const match = raw.match(/^(\d+)(?::(\d+))?$/);
      if (match) {
        const ln = Number.parseInt(match[1], 10);
        const col = match[2] ? Number.parseInt(match[2], 10) : 1;
        scrollLineIntoView(ln, col);
      }
      setGoLineOpen(false);
    };

    /* ======================== TRANSPARENT WINDOWED MMAP READ-ONLY MODE ======================== */
    if (isReadOnlyMode) {
      const totalLines = windowData?.totalLines ?? 0;
      const endLine = windowData
        ? Math.min(
            totalLines,
            windowData.startLine + Math.max(0, windowData.lines.length - 1)
          )
        : 0;
      const binaryBadge =
        binaryInfo?.kind === "image"
          ? tr("图片预览", "Image")
          : binaryInfo?.kind === "pdf"
            ? "PDF"
            : binaryInfo?.kind === "xlsx"
              ? "Excel"
              : binaryInfo?.kind === "docx"
                ? "Word"
                : binaryInfo?.kind === "archive"
                  ? tr("压缩包", "Archive")
                  : tr("二进制", "Binary");
      const bannerText = isBinary
        ? `${binaryBadge} · ${formatBytes(effectiveSize)}${
            binaryInfo?.kind === "image" && binaryInfo.width && binaryInfo.height
              ? ` · ${binaryInfo.width} × ${binaryInfo.height} px`
              : binaryInfo?.kind === "binary"
                ? ` · ${binaryInfo.magicLabel}`
                : ""
          }`
        : isLargeMmapFile
          ? tr(
              `只读模式 · 超过 2 MB（${formatBytes(effectiveSize)}），已启用 Mmap 零拷贝分片浏览`,
              `Read-only · Exceeds 2 MB (${formatBytes(effectiveSize)}), zero-copy mmap window active`
            )
          : tr(
              `只读模式 · ${buffer?.blockedReason || "无法直接编辑该文件"}`,
              `Read-only · ${buffer?.blockedReason || "Cannot edit this file directly"}`
            );

      return (
        <div
          className="flex-1 flex flex-col min-h-0 min-w-0"
          onMouseDown={onFocusPane}
          style={{
            boxShadow: isFocusedPane
              ? "inset 0 1px 0 color-mix(in srgb, var(--accent-primary) 55%, transparent)"
              : undefined,
          }}
        >
          {/* Subtle Read-Only / Mmap Banner */}
          <div
            className="min-h-9 px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-footnote shrink-0"
            style={{
              backgroundColor: "var(--bg-panel)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span
                className="rw-badge text-caption shrink-0"
                style={{
                  backgroundColor: isBinary
                    ? "var(--status-warn-soft)"
                    : "var(--accent-teal-soft)",
                  color: isBinary ? "var(--status-warn)" : "var(--accent-teal)",
                }}
              >
                {isBinary ? binaryBadge : tr("Mmap 只读", "Mmap Read-Only")}
              </span>
              <span className="text-footnote text-[var(--text-secondary)] truncate">
                {bannerText}
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0 font-mono-code tabular-nums">
              {isBinary && binaryInfo && binaryInfo.kind !== "binary" && (
                <div
                  className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
                  style={{
                    backgroundColor: "var(--bg-inset)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setBinaryViewMode("rich")}
                    className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer transition-colors"
                    style={{
                      backgroundColor: binaryViewMode === "rich" ? "var(--bg-elevated)" : "transparent",
                      color: binaryViewMode === "rich" ? "var(--text-primary)" : "var(--text-muted)",
                    }}
                  >
                    {tr("预览", "Preview")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setBinaryViewMode("hex")}
                    className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer transition-colors"
                    style={{
                      backgroundColor: binaryViewMode === "hex" ? "var(--bg-elevated)" : "transparent",
                      color: binaryViewMode === "hex" ? "var(--text-primary)" : "var(--text-muted)",
                    }}
                  >
                    Hex
                  </button>
                </div>
              )}

              {windowData && !windowData.isBinary && (
                <>
                  <span className="text-caption text-[var(--text-muted)] hidden lg:inline">
                    {windowData.startLine.toLocaleString()}–{endLine.toLocaleString()} /{" "}
                    {totalLines.toLocaleString()}
                  </span>
                  <div className="flex items-center gap-1">
                    <span className="text-caption text-[var(--text-muted)]">{tr("跳至", "Go to")}</span>
                    <input
                      ref={mmapJumpInputRef}
                      type="number"
                      min={1}
                      max={Math.max(1, totalLines)}
                      value={mmapJumpInput}
                      onChange={(e) => setMmapJumpInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !isImeComposing(e)) commitMmapJump();
                      }}
                      onBlur={commitMmapJump}
                      className="rw-input w-[68px] py-0.5 px-1.5 text-caption"
                      aria-label={tr("跳转到指定行号", "Jump to line number")}
                    />
                  </div>
                  <select
                    value={windowLimit}
                    onChange={(e) => onChangeWindowLimit(Number(e.target.value))}
                    className="rw-input py-0.5 px-1.5 text-caption"
                    aria-label={tr("每页加载行数", "Lines per page")}
                  >
                    <option value={120}>{tr("120 行/页", "120 lines/pg")}</option>
                    <option value={300}>{tr("300 行/页", "300 lines/pg")}</option>
                    <option value={800}>{tr("800 行/页", "800 lines/pg")}</option>
                  </select>
                  <button
                    type="button"
                    disabled={startLine <= 1 || windowLoading}
                    onClick={() => onChangeStartLine(Math.max(1, startLine - windowLimit))}
                    className="rw-btn p-1"
                    title={tr("上一窗口分片", "Previous window")}
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={endLine >= totalLines || windowLoading}
                    onClick={() =>
                      onChangeStartLine(
                        Math.min(Math.max(1, totalLines), startLine + windowLimit)
                      )
                    }
                    className="rw-btn p-1"
                    title={tr("下一窗口分片", "Next window")}
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={endLine >= totalLines || windowLoading || totalLines === 0}
                    onClick={() =>
                      onChangeStartLine(Math.max(1, totalLines - windowLimit + 1))
                    }
                    className="rw-btn text-caption py-1 px-2"
                    title={tr("跳至文件末尾（查看最新日志）", "Jump to end of file")}
                  >
                    {tr("末尾", "End")}
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => setWordWrap((w) => !w)}
                className="rw-btn text-caption py-1 px-2"
                style={
                  wordWrap
                    ? {
                        backgroundColor: "var(--bg-selected)",
                        borderColor: "var(--border-strong)",
                      }
                    : undefined
                }
                title={tr("自动换行", "Word wrap")}
              >
                <WrapText className="w-3.5 h-3.5" />
              </button>

              {windowData && !windowData.isBinary && windowData.lines.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleCopyVisible()}
                    className="rw-btn text-caption py-1 px-2"
                    title={tr("复制当前分片内容", "Copy visible slice")}
                  >
                    {copied ? (
                      <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={onHandoffToAi}
                    className="rw-btn rw-btn-primary text-caption py-1 px-2"
                    title={tr("将当前分片移交 AI 审查", "Send slice to AI Studio")}
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">{tr("AI 审查", "AI Review")}</span>
                  </button>
                </>
              )}
            </div>
          </div>

          <div
            className="flex-1 min-h-0 overflow-auto rw-scroll selectable"
            style={{
              backgroundColor: "var(--code-bg)",
              color: "var(--code-text)",
            }}
          >
            {windowLoading && !windowData ? (
              <div className="h-full flex flex-col items-center justify-center gap-2 text-footnote text-[var(--syn-comment)]">
                <Loader2 className="w-5 h-5 animate-spin text-[var(--accent-primary)]" />
                <span>{tr("正在通过 Mmap 窗口读取文件...", "Reading file via mmap window...")}</span>
              </div>
            ) : windowError ? (
              <div className="h-full flex items-center justify-center p-6">
                <div
                  className="max-w-[440px] w-full rounded-[var(--radius-md)] border p-4 space-y-2 text-center"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-default)",
                    color: "var(--text-primary)",
                  }}
                >
                  <AlertTriangle className="w-5 h-5 mx-auto text-[var(--status-warn)]" />
                  <div className="text-body-sm font-semibold">{tr("无法读取该文件内容", "Failed to read file contents")}</div>
                  <p className="m-0 text-footnote text-[var(--text-muted)] break-words">
                    {windowError}
                  </p>
                </div>
              </div>
            ) : isBinary ? (
              binaryLoading && !binaryInfo ? (
                <div className="h-full flex items-center justify-center gap-2 text-footnote text-[var(--syn-comment)]">
                  <Loader2 className="w-5 h-5 animate-spin text-[var(--accent-primary)]" />
                  <span>{tr("正在解析文件内容...", "Inspecting file contents...")}</span>
                </div>
              ) : binaryError ? (
                <div className="h-full flex items-center justify-center p-6">
                  <div
                    className="max-w-[440px] w-full rounded-[var(--radius-md)] border p-5 space-y-2 text-center"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      borderColor: "var(--border-default)",
                      color: "var(--text-primary)",
                    }}
                  >
                    <FileWarning className="w-6 h-6 mx-auto text-[var(--status-warn)]" />
                    <div className="text-body-sm font-semibold">{tr("无法预览该二进制文件", "Unable to preview binary file")}</div>
                    <p className="m-0 text-footnote text-[var(--text-muted)] break-words">
                      {binaryError}
                    </p>
                  </div>
                </div>
              ) : binaryViewMode === "hex" || !binaryInfo || binaryInfo.kind === "binary" ? (
                <HexInspectorView
                  windowData={hexWindow}
                  loading={hexLoading}
                  error={hexError}
                  magicLabel={binaryInfo?.kind === "binary" ? binaryInfo.magicLabel : undefined}
                  onChangeOffset={setHexOffset}
                />
              ) : binaryInfo.kind === "image" ? (
                <ImageZoomPreview
                  src={`data:${binaryInfo.mime};base64,${binaryInfo.base64}`}
                  alt={getFileName(filePath)}
                  fileSize={binaryInfo.fileSize}
                  width={binaryInfo.width}
                  height={binaryInfo.height}
                />
              ) : binaryInfo.kind === "pdf" ? (
                <PdfPreview base64={binaryInfo.base64} fileSize={binaryInfo.fileSize} />
              ) : binaryInfo.kind === "xlsx" ? (
                <DataTablePreview
                  headers={[]}
                  rows={[]}
                  totalRows={0}
                  sheets={binaryInfo.sheets}
                  onCopyCell={(v) => onNotify("info", tr("已复制单元格", "Copied cell"), v)}
                />
              ) : binaryInfo.kind === "docx" ? (
                <DocxPreview blocks={binaryInfo.blocks} fileSize={binaryInfo.fileSize} />
              ) : (
                <ArchivePreview
                  entries={binaryInfo.entries}
                  totalEntries={binaryInfo.totalEntries}
                  totalUncompressed={binaryInfo.totalUncompressed}
                  fileSize={binaryInfo.fileSize}
                />
              )
            ) : (
              <div
                className={`py-2 font-mono-code ${wordWrap ? "w-full" : "min-w-max"}`}
                style={{ fontSize: `${FONT_SIZE_PX}px`, lineHeight: `${LINE_HEIGHT_PX}px` }}
              >
                {windowData?.lines.map((line, i) => {
                  const ln = windowData.startLine + i;
                  const isJumped = highlightLine === ln;
                  const isLogErr = language === "log" && line.includes("ERROR");
                  const isLogWarn = language === "log" && line.includes("WARN");
                  return (
                    <div
                      key={ln}
                      ref={isJumped ? highlightRowRef : undefined}
                      className="flex px-3 hover:bg-neutral-500/10"
                      style={
                        isJumped
                          ? {
                              backgroundColor:
                                "color-mix(in srgb, var(--syn-fn) 16%, transparent)",
                            }
                          : isLogErr
                            ? { backgroundColor: "var(--status-err-soft)" }
                            : isLogWarn
                              ? { backgroundColor: "var(--status-warn-soft)" }
                              : undefined
                      }
                    >
                      <span
                        className="w-12 shrink-0 pr-4 text-right select-none tabular-nums"
                        style={{
                          color: isJumped ? "var(--syn-fn)" : "var(--syn-comment)",
                          fontWeight: isJumped ? 600 : 400,
                        }}
                      >
                        {ln}
                      </span>
                      <span
                        className={`flex-1 ${
                          wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"
                        }`}
                      >
                        {renderHighlightedCodeLine(line, language, undefined, mmapTokenizedLines?.[i])}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      );
    }

    /* ======================== UNIFIED EDITABLE CODE EDITOR ======================== */
    if (!buffer || buffer.loading) {
      return (
        <div
          className="flex-1 flex flex-col items-center justify-center gap-2 text-footnote"
          style={{ backgroundColor: "var(--code-bg)", color: "var(--syn-comment)" }}
          onMouseDown={onFocusPane}
        >
          <Loader2 className="w-5 h-5 animate-spin text-[var(--accent-primary)]" />
          <span>{isTauri ? tr("正在加载文件...", "Loading file...") : tr("等待桌面端读取本地文件...", "Waiting for desktop app to read local file...")}</span>
        </div>
      );
    }

    return (
      <div
        className="flex-1 flex flex-col min-h-0 min-w-0 relative"
        onMouseDown={onFocusPane}
      >
        {/* Compact Action Sub-Bar */}
        <div
          className="min-h-8 px-2.5 py-1 border-b flex flex-wrap items-center justify-between gap-2 text-caption shrink-0"
          style={{
            backgroundColor: "var(--bg-panel)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="flex items-center gap-2 min-w-0 font-mono-code tabular-nums">
            <span
              className="rw-badge py-0 px-1.5 text-micro"
              style={
                isDirty
                  ? {
                      backgroundColor: "var(--accent-primary-soft)",
                      color: "var(--accent-primary)",
                    }
                  : {
                      backgroundColor: "var(--status-ok-soft)",
                      color: "var(--status-ok)",
                    }
              }
            >
              {isDirty ? tr("未保存", "Modified") : tr("已同步", "Synced")}
            </span>
            <button
              type="button"
              onClick={openGoToLineBar}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
              title={tr("跳转到行 (Ctrl+G)", "Go to Line (Ctrl+G)")}
            >
              {tr("行", "Ln")} {cursorPos.line}:{cursorPos.col}
            </button>
            <span className="hidden xl:inline text-[var(--text-muted)]">
              {tr(`${lines.length.toLocaleString()} 行`, `${lines.length.toLocaleString()} lines`)} ·{" "}
              {formatBytes(new TextEncoder().encode(draftText).length)}
            </span>
            {lastFormatter && (
              <span className="hidden 2xl:inline text-[var(--text-muted)]">
                · {lastFormatter}
              </span>
            )}
            {inspection && !inspection.valid && inspection.diagnostics.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const first = inspection.diagnostics[0];
                  if (first) scrollLineIntoView(first.line, first.col);
                }}
                className="rw-badge py-0 px-1.5 text-micro cursor-pointer"
                style={{
                  backgroundColor: "var(--status-err-soft)",
                  color: "var(--status-err)",
                }}
                title={`L${inspection.diagnostics[0].line}:${inspection.diagnostics[0].col} ${inspection.diagnostics[0].message}`}
              >
                {tr(`${inspection.diagnostics.length} 处语法问题`, `${inspection.diagnostics.length} syntax issues`)}
              </button>
            ) : inspection?.summary ? (
              <span
                className="hidden md:inline-flex items-center px-1.5 py-0 rounded text-micro"
                style={{
                  backgroundColor: "var(--bg-inset)",
                  color: "var(--text-muted)",
                }}
                title={inspection.summary}
              >
                {inspection.summary}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {/* Generalized Preview / Structure / Table Switch */}
            {supportsPreview && previewSpec && (
              <div
                className="flex items-center p-0.5 rounded-[var(--radius-sm)] border mr-1"
                style={{
                  backgroundColor: "var(--bg-inset)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                {(
                  [
                    { id: "code", label: tr("代码", "Code"), Icon: Code2 },
                    { id: "split", label: tr("分栏", "Split"), Icon: Columns2 },
                    { id: "preview", label: previewSpec.label, Icon: Eye },
                  ] as const
                ).map(({ id, label, Icon }) => {
                  const active = previewLayout === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setPreviewLayout(id)}
                      className="flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer transition-colors"
                      style={{
                        backgroundColor: active ? "var(--bg-elevated)" : "transparent",
                        color: active ? "var(--text-primary)" : "var(--text-muted)",
                      }}
                      title={label}
                    >
                      <Icon className="w-3 h-3" />
                      <span className="hidden sm:inline">{label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Outline popover trigger */}
            <div ref={outlineRef} className="relative">
              <button
                type="button"
                onClick={() => setOutlineOpen((v) => !v)}
                className="rw-btn rw-btn-ghost p-1 text-caption"
                style={
                  outlineOpen
                    ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                    : undefined
                }
                title={tr("文件结构 / 大纲 (Ctrl+F12)", "File Outline (Ctrl+F12)")}
                aria-label={tr("打开文件大纲", "Open file outline")}
              >
                <ListTree className="w-3.5 h-3.5" />
              </button>

              {outlineOpen && (
                <div
                  className="rw-popover-right absolute right-0 top-full mt-1.5 w-[280px] max-h-[340px] rounded-[var(--radius-md)] border flex flex-col overflow-hidden z-40"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-default)",
                    boxShadow: "var(--shadow-popover)",
                  }}
                >
                  <div
                    className="p-2 border-b flex items-center gap-1.5"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                    <input
                      type="text"
                      value={outlineFilter}
                      onChange={(e) => setOutlineFilter(e.target.value)}
                      placeholder={tr("过滤符号...", "Filter symbols...")}
                      className="rw-input flex-1 py-0.5 px-1.5 text-footnote"
                      autoFocus
                    />
                    {symbolsLoading && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-primary)]" />
                    )}
                  </div>
                  <div className="flex-1 overflow-y-auto rw-scroll p-1 space-y-0.5">
                    {filteredSymbols.length === 0 ? (
                      <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                        {symbolsLoading ? tr("正在解析符号...", "Parsing symbols...") : tr("未识别到结构符号", "No symbols found")}
                      </div>
                    ) : (
                      filteredSymbols.map((sym, idx) => {
                        const badge = getSymbolKindBadge(sym.kind);
                        return (
                          <button
                            key={`${sym.name}-${sym.line}-${idx}`}
                            type="button"
                            onClick={() => {
                              scrollLineIntoView(sym.line, sym.col);
                              setOutlineOpen(false);
                            }}
                            className="w-full px-2 py-1 rounded-[var(--radius-sm)] flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                          >
                            <span className="flex items-center gap-1.5 min-w-0">
                              <span
                                className="w-6 text-center rounded-[var(--radius-xs)] text-micro font-mono-code font-semibold shrink-0"
                                style={{
                                  backgroundColor: "var(--bg-inset)",
                                  color: badge.color,
                                }}
                              >
                                {badge.short}
                              </span>
                              <span className="font-mono-code text-footnote text-[var(--text-primary)] truncate">
                                {sym.name}
                              </span>
                            </span>
                            <span className="font-mono-code text-micro text-[var(--text-muted)] tabular-nums shrink-0">
                              :{sym.line}
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => openFindBar(false)}
              className="rw-btn rw-btn-ghost p-1"
              title={tr("查找与替换 (Ctrl+F / Ctrl+R)", "Find & Replace (Ctrl+F / Ctrl+R)")}
              aria-label={tr("查找", "Find")}
            >
              <Search className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => void handleFormatDocument()}
              disabled={formatting}
              className="rw-btn rw-btn-ghost p-1"
              title={tr("格式化文档 (Ctrl+Alt+L)", "Format Document (Ctrl+Alt+L)")}
              aria-label={tr("格式化文档", "Format document")}
            >
              {formatting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-primary)]" />
              ) : (
                <Wand2 className="w-3.5 h-3.5" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setWordWrap((w) => !w)}
              className="rw-btn rw-btn-ghost p-1"
              style={
                wordWrap
                  ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                  : undefined
              }
              title={wordWrap ? tr("关闭自动换行", "Disable word wrap") : tr("开启自动换行", "Enable word wrap")}
              aria-label={tr("自动换行", "Word wrap")}
            >
              <WrapText className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={isDirty ? onCompareWithSaved : onCompareWithGitHead}
              className="rw-btn rw-btn-ghost p-1"
              title={isDirty ? tr("对比未保存修改与磁盘版本", "Compare unsaved changes with saved") : tr("与 Git HEAD 对比", "Compare with Git HEAD")}
              aria-label={tr("对比差异", "Compare diff")}
            >
              <GitCompareArrows className="w-3.5 h-3.5" />
            </button>

            {isDirty && (
              confirmRevert ? (
                <div className="flex items-center gap-0.5 ml-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmRevert(false);
                      onRevert();
                    }}
                    className="rw-btn rw-btn-danger py-0.5 px-1.5 text-caption"
                  >
                    {tr("确认还原", "Confirm Revert")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRevert(false)}
                    className="rw-btn rw-btn-ghost py-0.5 px-1 text-caption"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmRevert(true)}
                  className="rw-btn rw-btn-ghost p-1"
                  title={tr("还原未保存修改", "Revert unsaved changes")}
                  aria-label={tr("还原修改", "Revert changes")}
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              )
            )}

            <button
              type="button"
              onClick={onHandoffToAi}
              className="rw-btn rw-btn-ghost p-1"
              title={tr("将当前文件移交 AI Studio 审查", "Send file to AI Studio")}
              aria-label={tr("AI 审查", "AI Review")}
            >
              <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            </button>

            <button
              type="button"
              onClick={onSave}
              disabled={saving || !isDirty}
              className="rw-btn rw-btn-primary py-0.5 px-2 text-caption ml-0.5"
              title={tr("原子写入保存 (Ctrl+S)", "Save file (Ctrl+S)")}
            >
              {saving ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Save className="w-3 h-3" />
              )}
              <span>{saving ? tr("保存中", "Saving") : tr("保存", "Save")}</span>
            </button>
          </div>
        </div>

        {/* Compact Color Swatches Bar for CSS / SCSS / LESS / SVG (zero cursor drift) */}
        {colorSwatches.length > 0 && (
          <div
            className="px-2.5 py-1 border-b flex items-center gap-1.5 rw-scroll-x shrink-0"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <span className="text-micro text-[var(--text-muted)] shrink-0">{tr("色板", "Colors")}</span>
            {colorSwatches.map((hex) => (
              <button
                key={hex}
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(hex);
                  onNotify("info", tr("已复制颜色值", "Copied color"), hex);
                }}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] border text-micro font-mono-code text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                }}
                title={tr(`点击复制 ${hex}`, `Click to copy ${hex}`)}
              >
                <span
                  className="w-2.5 h-2.5 rounded-[2px] border shrink-0"
                  style={{ backgroundColor: hex, borderColor: "var(--border-default)" }}
                />
                <span>{hex}</span>
              </button>
            ))}
          </div>
        )}

        {/* Inline Go to Line Bar (Ctrl+G) */}
        {goLineOpen && (
          <div
            className="rw-popover absolute right-3 top-10 z-30 flex items-center gap-1.5 px-2.5 py-1.5 rounded-[var(--radius-md)] border"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <span className="text-caption text-[var(--text-muted)]">{tr("跳转行:列", "Line:Col")}</span>
            <input
              ref={goLineInputRef}
              type="text"
              value={goLineInput}
              onChange={(e) => setGoLineInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  commitGoLine();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setGoLineOpen(false);
                  textareaRef.current?.focus();
                }
              }}
              placeholder={tr("如 42 或 42:12", "e.g. 42 or 42:12")}
              className="rw-input w-[110px] py-0.5 px-1.5 font-mono-code text-footnote"
            />
            <button
              type="button"
              onClick={commitGoLine}
              className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
            >
              {tr("跳转", "Go")}
            </button>
            <button
              type="button"
              onClick={() => setGoLineOpen(false)}
              className="rw-btn rw-btn-ghost p-0.5"
              aria-label={tr("关闭跳转行", "Close Go to Line")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Floating In-File Find & Replace Bar (Ctrl+F / Ctrl+R) */}
        {findOpen && (
          <div
            className="rw-popover-right absolute right-3 top-10 z-30 w-[340px] max-w-[calc(100%-24px)] p-2 rounded-[var(--radius-md)] border space-y-1.5"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setReplaceOpen((v) => !v)}
                className="rw-btn rw-btn-ghost p-1 shrink-0"
                title={replaceOpen ? tr("收起替换栏", "Hide replace") : tr("展开替换栏", "Show replace")}
              >
                {replaceOpen ? (
                  <ChevronDown className="w-3 h-3" />
                ) : (
                  <ChevronRight className="w-3 h-3" />
                )}
              </button>
              <input
                ref={findInputRef}
                type="text"
                value={findQuery}
                onChange={(e) => {
                  setFindQuery(e.target.value);
                  setActiveMatchIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) {
                    e.preventDefault();
                    jumpToMatch(e.shiftKey ? activeMatchIdx - 1 : activeMatchIdx + 1);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setFindOpen(false);
                    textareaRef.current?.focus();
                  }
                }}
                placeholder={tr("查找...", "Find...")}
                className="rw-input flex-1 min-w-0 py-0.5 px-2 font-mono-code text-footnote"
              />
              <button
                type="button"
                onClick={() => setFindCase((v) => !v)}
                className="px-1.5 py-0.5 rounded-[var(--radius-xs)] border font-mono-code text-caption cursor-pointer"
                style={
                  findCase
                    ? {
                        backgroundColor: "var(--accent-primary-soft)",
                        borderColor: "var(--accent-primary)",
                        color: "var(--accent-primary)",
                      }
                    : {
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-muted)",
                      }
                }
                title={tr("区分大小写", "Match case")}
              >
                Aa
              </button>
              <button
                type="button"
                onClick={() => setFindWord((v) => !v)}
                className="px-1.5 py-0.5 rounded-[var(--radius-xs)] border font-mono-code text-caption cursor-pointer"
                style={
                  findWord
                    ? {
                        backgroundColor: "var(--accent-primary-soft)",
                        borderColor: "var(--accent-primary)",
                        color: "var(--accent-primary)",
                      }
                    : {
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-muted)",
                      }
                }
                title={tr("全词匹配", "Match whole word")}
              >
                W
              </button>
              <button
                type="button"
                onClick={() => setFindRegex((v) => !v)}
                className="px-1.5 py-0.5 rounded-[var(--radius-xs)] border font-mono-code text-caption cursor-pointer"
                style={
                  findRegex
                    ? {
                        backgroundColor: "var(--accent-primary-soft)",
                        borderColor: "var(--accent-primary)",
                        color: "var(--accent-primary)",
                      }
                    : {
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-muted)",
                      }
                }
                title={tr("正则表达式", "Use regular expression")}
              >
                .*
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 pl-6">
              <span
                className="text-caption font-mono-code tabular-nums truncate"
                style={{
                  color: compiledFind.error
                    ? "var(--status-err)"
                    : "var(--text-muted)",
                }}
              >
                {compiledFind.error
                  ? tr("正则语法错误", "Invalid regex")
                  : !findQuery
                    ? tr("输入关键词", "Type to search")
                    : matches.length === 0
                      ? tr("无匹配", "No matches")
                      : `${activeMatchIdx + 1} / ${matches.length}`}
              </span>
              <div className="flex items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  disabled={matches.length === 0}
                  onClick={() => jumpToMatch(activeMatchIdx - 1)}
                  className="rw-btn rw-btn-ghost p-0.5"
                  title={tr("上一处 (Shift+Enter)", "Previous match (Shift+Enter)")}
                >
                  <ChevronUp className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={matches.length === 0}
                  onClick={() => jumpToMatch(activeMatchIdx + 1)}
                  className="rw-btn rw-btn-ghost p-0.5"
                  title={tr("下一处 (Enter)", "Next match (Enter)")}
                >
                  <ChevronDown className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFindOpen(false);
                    textareaRef.current?.focus();
                  }}
                  className="rw-btn rw-btn-ghost p-0.5"
                  title={tr("关闭 (Esc)", "Close (Esc)")}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {replaceOpen && (
              <div className="flex items-center gap-1 pl-6">
                <input
                  type="text"
                  value={replaceText}
                  onChange={(e) => setReplaceText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e)) {
                      e.preventDefault();
                      handleReplaceOne();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setFindOpen(false);
                      textareaRef.current?.focus();
                    }
                  }}
                  placeholder={tr("替换为...", "Replace with...")}
                  className="rw-input flex-1 min-w-0 py-0.5 px-2 font-mono-code text-footnote"
                />
                <button
                  type="button"
                  disabled={matches.length === 0}
                  onClick={handleReplaceOne}
                  className="rw-btn py-0.5 px-2 text-caption shrink-0"
                  title={tr("替换当前", "Replace current")}
                >
                  <Replace className="w-3 h-3" />
                  {tr("替换", "Replace")}
                </button>
                <button
                  type="button"
                  disabled={matches.length === 0}
                  onClick={handleReplaceAll}
                  className="rw-btn rw-btn-primary py-0.5 px-2 text-caption shrink-0"
                  title={tr("全部替换", "Replace all")}
                >
                  {tr("全部", "All")}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Go to Definition / Find Usages Floating Results Popover */}
        {navPopover && (
          <div
            className="rw-popover-right absolute right-3 bottom-3 z-30 w-[380px] max-w-[calc(100%-24px)] max-h-[260px] rounded-[var(--radius-md)] border flex flex-col overflow-hidden"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <div
              className="px-3 py-1.5 border-b flex items-center justify-between gap-2 text-footnote"
              style={{
                backgroundColor: "var(--bg-panel)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-semibold text-[var(--text-primary)] truncate">
                  {navPopover.title}
                </span>
                <code
                  className="px-1 rounded-[var(--radius-xs)] font-mono-code text-caption truncate"
                  style={{
                    backgroundColor: "var(--bg-inset)",
                    color: "var(--syn-fn)",
                  }}
                >
                  {navPopover.symbol}
                </code>
              </div>
              <button
                type="button"
                onClick={() => setNavPopover(null)}
                className="rw-btn rw-btn-ghost p-0.5 shrink-0"
                aria-label={tr("关闭结果", "Close results")}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto rw-scroll p-1 space-y-0.5">
              {navPopover.loading ? (
                <div className="py-6 flex items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-primary)]" />
                  {tr("正在搜索...", "Searching...")}
                </div>
              ) : navPopover.items.length === 0 ? (
                <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                  {tr("未找到匹配项", "No matches found")}
                </div>
              ) : (
                navPopover.items.map((item, idx) => (
                  <button
                    key={`${item.path}-${item.line}-${item.col}-${idx}`}
                    type="button"
                    onClick={() => {
                      if (item.isCurrentFile || item.path === filePath) {
                        scrollLineIntoView(item.line, item.col);
                      } else {
                        onOpenLocation(item.path, {
                          line: item.line,
                          col: item.col,
                        });
                      }
                      setNavPopover(null);
                    }}
                    className="w-full px-2 py-1.5 rounded-[var(--radius-sm)] text-left hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                  >
                    <div className="flex items-center justify-between gap-2 text-caption font-mono-code">
                      <span className="text-[var(--text-primary)] truncate font-medium">
                        {item.path}
                      </span>
                      <span className="text-[var(--text-muted)] tabular-nums shrink-0">
                        {item.line}:{item.col}
                      </span>
                    </div>
                    <div className="text-caption font-mono-code text-[var(--text-muted)] truncate mt-0.5">
                      {item.lineText.trim()}
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {/* Editor / Split / Live Preview Main Area */}
        <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden">
          {previewLayout !== "preview" && (
            <div
              className={`flex min-h-0 min-w-0 overflow-hidden ${
                previewLayout === "split" ? "w-1/2 border-r" : "flex-1"
              }`}
              style={{
                backgroundColor: "var(--code-bg)",
                borderColor: "var(--code-border)",
              }}
            >
              {/* Synchronized Line-Number Gutter with Active Line Highlight */}
              <div
                ref={gutterRef}
                aria-hidden="true"
                className="w-14 shrink-0 overflow-hidden select-none text-right border-r font-mono-code tabular-nums"
                style={{
                  backgroundColor: "var(--code-header-bg)",
                  borderColor: "var(--code-border)",
                  paddingTop: `${EDITOR_PAD_PX}px`,
                  paddingBottom: `${EDITOR_PAD_PX}px`,
                  fontSize: `${FONT_SIZE_PX}px`,
                  lineHeight: `${LINE_HEIGHT_PX}px`,
                }}
              >
                {lines.map((_, i) => {
                  const isActiveLine = i + 1 === cursorPos.line;
                  return (
                    <div
                      key={i}
                      className="pr-3"
                      style={{
                        height: `${LINE_HEIGHT_PX}px`,
                        lineHeight: `${LINE_HEIGHT_PX}px`,
                        color: isActiveLine
                          ? "var(--text-primary)"
                          : "var(--syn-comment)",
                        fontWeight: isActiveLine ? 600 : 400,
                        backgroundColor: isActiveLine
                          ? "color-mix(in srgb, var(--syn-fn) 10%, transparent)"
                          : "transparent",
                      }}
                    >
                      {i + 1}
                    </div>
                  );
                })}
              </div>

              {/* Lock-Step Highlight Layer + Transparent Textarea */}
              <div className="relative flex-1 min-w-0 min-h-0 overflow-hidden">
                <pre
                  ref={highlightPreRef}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 m-0 overflow-hidden font-mono-code"
                  style={{
                    padding: `${EDITOR_PAD_PX}px`,
                    fontSize: `${FONT_SIZE_PX}px`,
                    lineHeight: `${LINE_HEIGHT_PX}px`,
                    color: "var(--code-text)",
                    tabSize: 2,
                    whiteSpace: wordWrap ? "pre-wrap" : "pre",
                    wordBreak: wordWrap ? "break-all" : "normal",
                    overflowWrap: wordWrap ? "anywhere" : "normal",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {renderedHighlightLines}
                  {draftText.endsWith("\n") ? "\n" : null}
                </pre>

                <textarea
                  ref={textareaRef}
                  value={draftText}
                  onChange={(e) => {
                    const nextVal = e.currentTarget.value;
                    const selStart = e.currentTarget.selectionStart ?? nextVal.length;
                    const selEnd = e.currentTarget.selectionEnd ?? selStart;
                    pushHistory(nextVal, selStart, selEnd, true);
                    onChangeDraft(nextVal);
                    setCursorPos(offsetToLineCol(nextVal, selStart));
                  }}
                  onKeyDown={handleEditorKeyDown}
                  onClick={(e) => {
                    const el = e.currentTarget;
                    setCursorPos(offsetToLineCol(el.value, el.selectionStart ?? 0));
                    if (e.ctrlKey || e.metaKey) {
                      void runGoToDefinition(el.selectionStart ?? 0);
                    }
                  }}
                  onKeyUp={(e) => {
                    const el = e.currentTarget;
                    setCursorPos(offsetToLineCol(el.value, el.selectionStart ?? 0));
                  }}
                  onScroll={(e) => syncScroll(e.currentTarget)}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  wrap={wordWrap ? "soft" : "off"}
                  aria-label={tr(`编辑 ${filePath}`, `Edit ${filePath}`)}
                  className="absolute inset-0 w-full h-full m-0 border-0 outline-none resize-none overflow-auto rw-scroll bg-transparent font-mono-code"
                  style={{
                    padding: `${EDITOR_PAD_PX}px`,
                    fontSize: `${FONT_SIZE_PX}px`,
                    lineHeight: `${LINE_HEIGHT_PX}px`,
                    color: "transparent",
                    caretColor: "var(--syn-fn)",
                    tabSize: 2,
                    whiteSpace: wordWrap ? "pre-wrap" : "pre",
                    wordBreak: wordWrap ? "break-all" : "normal",
                    overflowWrap: wordWrap ? "anywhere" : "normal",
                    fontVariantNumeric: "tabular-nums",
                  }}
                />
              </div>
            </div>
          )}

          {supportsPreview && previewSpec && previewLayout !== "code" && (
            <div className={previewLayout === "split" ? "w-1/2 flex flex-col min-w-0 min-h-0" : "flex-1 flex flex-col min-w-0 min-h-0"}>
              {previewSpec.kind === "markdown" ? (
                <MarkdownRichPreview
                  content={draftText}
                  onJumpToLine={(ln) => {
                    if (previewLayout === "preview") setPreviewLayout("split");
                    window.requestAnimationFrame(() => scrollLineIntoView(ln, 1));
                  }}
                />
              ) : previewSpec.kind === "svg" ? (
                <ImageZoomPreview
                  src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(draftText)}`}
                  alt={getFileName(filePath)}
                  fileSize={buffer.fileSize}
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
                      if (previewLayout === "preview") setPreviewLayout("split");
                      window.requestAnimationFrame(() => scrollLineIntoView(ln, 1));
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
                      if (previewLayout === "preview") setPreviewLayout("split");
                      window.requestAnimationFrame(() => scrollLineIntoView(ln, 1));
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
                            if (previewLayout === "preview") setPreviewLayout("split");
                            window.requestAnimationFrame(() => scrollLineIntoView(d.line, d.col));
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
      </div>
    );
  }
);
