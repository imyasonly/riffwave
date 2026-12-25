import { findMatchingHunkIndex } from "./review";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type * as Monaco from "monaco-editor";
import { Check, ChevronsRight } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import {
  initMonaco,
  mapToMonacoLanguage,
  resolveComputedMonoFont,
  syncMonacoTheme,
} from "@/lib/monaco";

export interface MonacoDiffStats {
  total: number;
  activeIndex: number;
  activeLine: number | null;
}

export interface MonacoDiffHunkLine {
  kind: string;
  oldLine?: number | null;
  newLine?: number | null;
}

export interface MonacoDiffHunkSummary {
  index: number;
  header: string;
  oldStart: number;
  newStart: number;
  lines?: MonacoDiffHunkLine[];
}

export interface MonacoDiffHunkActions {
  hunks: MonacoDiffHunkSummary[];
  staged?: boolean;
  onStageHunk?: (hunkIndex: number) => Promise<void>;
  onStageSelectedLines?: (hunkIndex: number, lineIndices: number[]) => Promise<void>;
}

export interface MonacoDiffViewHandle {
  jumpPrev: () => void;
  jumpNext: () => void;
  revealFirstDiff: () => void;
  focusModified: () => void;
  getModifiedValue: () => string;
}

export interface MonacoDiffViewProps {
  modelKey?: string;
  filePath?: string;
  language?: string;
  original: string;
  modified: string;
  sideBySide: boolean;
  wordWrap: boolean;
  ignoreTrimWhitespace: boolean;
  contextLines?: number;
  readOnly?: boolean;
  leftTitle?: string;
  rightTitle?: string;
  hunkActions?: MonacoDiffHunkActions;
  onChangeModified?: (next: string) => void;
  onSave?: () => void;
  onBlurEditor?: () => void;
  onDiffStatsChange?: (stats: MonacoDiffStats) => void;
  onDoubleClickLine?: (lineNumber: number) => void;
}

interface PositionedArrow {
  key: string;
  changeIndex: number;
  hunkIndex: number | null;
  top: number;
}

interface SelectionStageTarget {
  hunkIndex: number;
  lineIndices: number[];
  top: number;
}

interface OverlayGeometry {
  left: number;
  top: number;
  width: number;
  height: number;
  gutterOffsetLeft: number;
}

function mapSelectionToHunkLines(
  hunks: MonacoDiffHunkSummary[],
  selStart: number,
  selEnd: number
): { hunkIndex: number; lineIndices: number[] } | null {
  const lo = Math.min(selStart, selEnd);
  const hi = Math.max(selStart, selEnd);

  let best: { hunkIndex: number; lineIndices: number[] } | null = null;
  for (const hunk of hunks) {
    const lines = hunk.lines;
    if (!lines || lines.length === 0) continue;

    const matchedIndices = new Set<number>();
    let hasDirectChangeInRange = false;

    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const isAdd = ln.kind === "add" || ln.kind === "added";
      if (isAdd && typeof ln.newLine === "number" && ln.newLine >= lo && ln.newLine <= hi) {
        matchedIndices.add(i);
        hasDirectChangeInRange = true;
      }
    }

    let lastSeenNew = Math.max(0, hunk.newStart - 1);
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const isDel = ln.kind === "del" || ln.kind === "removed";
      if (typeof ln.newLine === "number" && ln.newLine > 0) {
        lastSeenNew = ln.newLine;
      } else if (isDel) {
        const nextAnchor = lastSeenNew + 1;
        if (nextAnchor >= lo && nextAnchor <= hi) {
          matchedIndices.add(i);
          hasDirectChangeInRange = true;
        }
      }
    }

    if (hasDirectChangeInRange) {
      let i = 0;
      while (i < lines.length) {
        if (lines[i].kind === "context") {
          i += 1;
          continue;
        }
        const blockDels: number[] = [];
        const blockAdds: number[] = [];
        while (i < lines.length && lines[i].kind !== "context") {
          if (lines[i].kind === "del" || lines[i].kind === "removed") blockDels.push(i);
          else if (lines[i].kind === "add" || lines[i].kind === "added") blockAdds.push(i);
          i += 1;
        }
        if (blockAdds.length > 0 && blockAdds.every((idx) => matchedIndices.has(idx))) {
          for (const d of blockDels) matchedIndices.add(d);
        }
      }
      const sorted = Array.from(matchedIndices).sort((a, b) => a - b);
      if (sorted.length > 0) {
        if (!best || sorted.length > best.lineIndices.length) {
          best = { hunkIndex: hunk.index, lineIndices: sorted };
        }
      }
    }
  }
  return best;
}

/**
 * Compute exact Monaco Range + replacement text to copy a left-side diff change
 * onto the right-side (modified) model via Monaco's native undoable edit stack.
 */
function buildApplyLineChangeEdit(
  m: typeof Monaco,
  origModel: Monaco.editor.ITextModel,
  modModel: Monaco.editor.ITextModel,
  ch: Monaco.editor.ILineChange
): { range: Monaco.Range; text: string } {
  const eol = modModel.getEOL();
  const hasOrig = ch.originalEndLineNumber > 0;
  const hasMod = ch.modifiedEndLineNumber > 0;
  const modLineCount = modModel.getLineCount();

  const origLines: string[] = [];
  if (hasOrig) {
    for (let ln = ch.originalStartLineNumber; ln <= ch.originalEndLineNumber; ln++) {
      origLines.push(origModel.getLineContent(ln));
    }
  }
  const origText = origLines.join(eol);

  // Case 1: Replace modified lines with original lines
  if (hasOrig && hasMod) {
    const startLine = ch.modifiedStartLineNumber;
    const endLine = ch.modifiedEndLineNumber;
    return {
      range: new m.Range(startLine, 1, endLine, modModel.getLineMaxColumn(endLine)),
      text: origText,
    };
  }

  // Case 2: Pure insertion on modified side -> remove those lines
  if (!hasOrig && hasMod) {
    const startLine = ch.modifiedStartLineNumber;
    const endLine = ch.modifiedEndLineNumber;
    if (endLine < modLineCount) {
      return {
        range: new m.Range(startLine, 1, endLine + 1, 1),
        text: "",
      };
    }
    if (startLine > 1) {
      return {
        range: new m.Range(
          startLine - 1,
          modModel.getLineMaxColumn(startLine - 1),
          endLine,
          modModel.getLineMaxColumn(endLine)
        ),
        text: "",
      };
    }
    return {
      range: new m.Range(1, 1, endLine, modModel.getLineMaxColumn(endLine)),
      text: "",
    };
  }

  // Case 3: Pure deletion on modified side -> re-insert original lines
  if (ch.modifiedStartLineNumber <= 0) {
    return {
      range: new m.Range(1, 1, 1, 1),
      text: `${origText}${eol}`,
    };
  }
  const anchorLine = Math.min(modLineCount, ch.modifiedStartLineNumber);
  return {
    range: new m.Range(
      anchorLine,
      modModel.getLineMaxColumn(anchorLine),
      anchorLine,
      modModel.getLineMaxColumn(anchorLine)
    ),
    text: `${eol}${origText}`,
  };
}

function mapOriginalLineToModifiedLine(
  changes: Monaco.editor.ILineChange[],
  origLine: number
): number {
  let delta = 0;
  for (const ch of changes) {
    const oStart = ch.originalStartLineNumber;
    const oEnd = ch.originalEndLineNumber;
    const oCount = oEnd > 0 && oStart > 0 ? oEnd - oStart + 1 : 0;
    const mStart = ch.modifiedStartLineNumber;
    const mEnd = ch.modifiedEndLineNumber;
    const mCount = mEnd > 0 && mStart > 0 ? mEnd - mStart + 1 : 0;

    if (oCount > 0 && origLine >= oStart && origLine <= oEnd) {
      if (mCount > 0) {
        const offset = Math.min(origLine - oStart, mCount - 1);
        return Math.max(1, mStart + offset);
      }
      return Math.max(1, mStart > 0 ? mStart : origLine + delta);
    }
    if (oStart > 0 && origLine < oStart) {
      break;
    }
    delta += mCount - oCount;
  }
  return Math.max(1, origLine + delta);
}

export const MonacoDiffView = forwardRef<MonacoDiffViewHandle, MonacoDiffViewProps>(
  function MonacoDiffView(
    {
      modelKey,
      filePath = "diff.txt",
      language,
      original,
      modified,
      sideBySide,
      wordWrap,
      ignoreTrimWhitespace,
      contextLines,
      readOnly = true,
      leftTitle,
      rightTitle,
      hunkActions,
      onChangeModified,
      onSave,
      onBlurEditor,
      onDiffStatsChange,
      onDoubleClickLine,
    },
    ref
  ) {
    const { theme, themePreset, preferences } = useWorkbench();
    const { tr } = useI18n();

    const wrapperRef = useRef<HTMLDivElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const monacoRef = useRef<typeof Monaco | null>(null);
    const diffEditorRef = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null);
    const modelsRef = useRef<{
      key: string;
      view: Monaco.editor.IDiffEditorViewModel;
      original: Monaco.editor.ITextModel;
      modified: Monaco.editor.ITextModel;
    } | null>(null);

    const suppressEmitRef = useRef(false);
    const pendingRevealRef = useRef<string | null>(null);
    const activeIndexRef = useRef(0);

    const [overlayGeom, setOverlayGeom] = useState<OverlayGeometry | null>(null);
    const [arrows, setArrows] = useState<PositionedArrow[]>([]);
    const [selectionTarget, setSelectionTarget] = useState<SelectionStageTarget | null>(null);
    const [editorReady, setEditorReady] = useState(false);
    const [busyAction, setBusyAction] = useState(false);

    const readOnlyRef = useRef(readOnly);
    readOnlyRef.current = readOnly;
    const sideBySideRef = useRef(sideBySide);
    sideBySideRef.current = sideBySide;
    const hunkActionsRef = useRef(hunkActions);
    hunkActionsRef.current = hunkActions;
    const onChangeRef = useRef(onChangeModified);
    onChangeRef.current = onChangeModified;
    const onSaveRef = useRef(onSave);
    onSaveRef.current = onSave;
    const onBlurRef = useRef(onBlurEditor);
    onBlurRef.current = onBlurEditor;
    const onStatsRef = useRef(onDiffStatsChange);
    onStatsRef.current = onDiffStatsChange;
    const onDoubleClickRef = useRef(onDoubleClickLine);
    onDoubleClickRef.current = onDoubleClickLine;

    const initialPropsRef = useRef({ original, modified, theme });
    initialPropsRef.current = { original, modified, theme };

    const effectiveModelKey = modelKey ?? filePath;

    const monacoLang = useMemo(
      () => mapToMonacoLanguage(filePath, language),
      [filePath, language]
    );

    const fontFamily = useMemo(
      () => resolveComputedMonoFont(),
      [preferences.codeFont, preferences.cjkFont]
    );

    const buildDiffOptions = useMemo(
      () => (): Monaco.editor.IDiffEditorConstructionOptions => ({
        readOnly,
        originalEditable: false,
        contextmenu: false,
        renderMarginRevertIcon: false,
        renderSideBySide: sideBySide,
        wordWrap: wordWrap ? "on" : "off",
        diffWordWrap: wordWrap ? "on" : "off",
        ignoreTrimWhitespace,
        enableSplitViewResizing: true,
        hideUnchangedRegions:
          contextLines !== undefined && contextLines >= 1000
            ? { enabled: false }
            : {
                enabled: true,
                contextLineCount: contextLines ?? 3,
                revealLineCount: 20,
                minimumLineCount: 3,
              },
        automaticLayout: true,
        scrollBeyondLastLine: false,
        smoothScrolling: true,
        minimap: { enabled: false },
        renderOverviewRuler: true,
        fontFamily,
        fontSize: preferences.codeFontSize,
        lineHeight: Math.round(preferences.codeFontSize * preferences.codeLineHeight),
        fontWeight: String(preferences.codeFontWeight),
        fontLigatures: preferences.codeLigatures,
        padding: { top: 8, bottom: 12 },
      }),
      [
        contextLines,
        fontFamily,
        ignoreTrimWhitespace,
        preferences.codeFontSize,
        preferences.codeFontWeight,
        preferences.codeLigatures,
        preferences.codeLineHeight,
        readOnly,
        sideBySide,
        wordWrap,
      ]
    );

    const recomputeOverlayPositions = useCallback(() => {
      const editor = diffEditorRef.current;
      const host = containerRef.current;
      if (!editor || !host) {
        setArrows([]);
        setSelectionTarget(null);
        return;
      }

      const modEditor = editor.getModifiedEditor();
      const origEditor = editor.getOriginalEditor();
      const modDom = modEditor.getDomNode();
      const modModel = modEditor.getModel();
      if (!modDom || !modModel) {
        setArrows([]);
        setSelectionTarget(null);
        return;
      }

      const hostRect = host.getBoundingClientRect();
      const modRect = modDom.getBoundingClientRect();
      const gutterOffsetLeft = modRect.left - hostRect.left;

      const geom: OverlayGeometry = {
        left: 0,
        top: modRect.top - hostRect.top,
        width: hostRect.width,
        height: modRect.height,
        gutterOffsetLeft,
      };
      setOverlayGeom(geom);

      const modScrollTop = modEditor.getScrollTop();
      const origScrollTop = origEditor.getScrollTop();
      const actions = hunkActionsRef.current;
      const showUnstageArrows = Boolean(readOnlyRef.current && actions?.staged && actions?.onStageHunk);
      const showApplyArrows = !readOnlyRef.current;

      // 1. Winc/Rebased-style center-gutter arrows (`»` apply left->right + `✓` stage, or `«` unstage)
      if (showApplyArrows || showUnstageArrows) {
        const changes = editor.getLineChanges() ?? [];
        const hunks = actions?.hunks ?? [];
        const nextArrows: PositionedArrow[] = [];
        for (let i = 0; i < changes.length; i++) {
          const ch = changes[i];
          let rawTop: number;
          if (ch.modifiedEndLineNumber > 0) {
            rawTop = modEditor.getTopForLineNumber(ch.modifiedStartLineNumber) - modScrollTop;
          } else {
            const origLine = Math.max(1, ch.originalStartLineNumber);
            rawTop = sideBySideRef.current
              ? origEditor.getTopForLineNumber(origLine) - origScrollTop
              : modEditor.getTopForLineNumber(Math.max(1, ch.modifiedStartLineNumber)) - modScrollTop;
          }
          if (rawTop < -20 || rawTop > geom.height - 2) continue;
          const top = Math.max(2, Math.min(geom.height - 22, rawTop));
          nextArrows.push({
            key: `${i}-${ch.originalStartLineNumber}-${ch.modifiedStartLineNumber}`,
            changeIndex: i,
            hunkIndex: findMatchingHunkIndex(ch, hunks),
            top,
          });
        }
        setArrows(nextArrows);
      } else {
        setArrows([]);
      }

      // 2. Selection-based staging pill when enabled
      if (actions?.onStageSelectedLines && actions.hunks.length > 0) {
        const sel = modEditor.getSelection();
        if (sel && !sel.isEmpty()) {
          const mapped = mapSelectionToHunkLines(
            actions.hunks,
            sel.startLineNumber,
            sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber
          );
          if (mapped) {
            const top = Math.max(
              4,
              Math.min(geom.height - 28, modEditor.getTopForLineNumber(sel.startLineNumber) - modScrollTop - 26)
            );
            setSelectionTarget({
              hunkIndex: mapped.hunkIndex,
              lineIndices: mapped.lineIndices,
              top,
            });
            return;
          }
        }
      }
      setSelectionTarget(null);
    }, []);

    const handleApplyChangeByIndex = useCallback((changeIndex: number) => {
      const editor = diffEditorRef.current;
      const m = monacoRef.current;
      if (!editor || !m || readOnlyRef.current) return;
      const changes = editor.getLineChanges() ?? [];
      const ch = changes[changeIndex];
      if (!ch) return;

      const origModel = editor.getOriginalEditor().getModel();
      const modEditor = editor.getModifiedEditor();
      const modModel = modEditor.getModel();
      if (!origModel || !modModel) return;

      const edit = buildApplyLineChangeEdit(m, origModel, modModel, ch);

      // Native Monaco edit with explicit undo stops -> Ctrl+Z / Cmd+Z cleanly reverses this block!
      modEditor.pushUndoStop();
      modEditor.executeEdits("riffwave-apply-left-hunk", [
        {
          range: edit.range,
          text: edit.text,
          forceMoveMarkers: true,
        },
      ]);
      modEditor.pushUndoStop();
      modEditor.focus();
    }, []);

    const handleStageHunkByIndex = useCallback(async (hunkIndex: number | null) => {
      const handler = hunkActionsRef.current?.onStageHunk;
      if (hunkIndex === null || !handler || busyAction) return;
      setBusyAction(true);
      try {
        await handler(hunkIndex);
      } finally {
        setBusyAction(false);
      }
    }, [busyAction]);

    const emitStats = (editor: Monaco.editor.IStandaloneDiffEditor) => {
      const changes = editor.getLineChanges() ?? [];
      if (changes.length === 0) {
        activeIndexRef.current = 0;
        onStatsRef.current?.({ total: 0, activeIndex: 0, activeLine: null });
        return;
      }
      const clamped = Math.min(Math.max(0, activeIndexRef.current), changes.length - 1);
      activeIndexRef.current = clamped;
      const ch = changes[clamped];
      const line =
        ch.modifiedStartLineNumber > 0
          ? ch.modifiedStartLineNumber
          : ch.originalStartLineNumber > 0
            ? ch.originalStartLineNumber
            : null;
      onStatsRef.current?.({
        total: changes.length,
        activeIndex: clamped,
        activeLine: line,
      });
    };

    const jumpToDiff = (direction: "next" | "previous") => {
      const editor = diffEditorRef.current;
      if (!editor) return;
      const changes = editor.getLineChanges() ?? [];
      if (changes.length === 0) return;
      editor.goToDiff(direction);
      const nextIdx =
        direction === "next"
          ? (activeIndexRef.current + 1) % changes.length
          : (activeIndexRef.current - 1 + changes.length) % changes.length;
      activeIndexRef.current = nextIdx;
      const ch = changes[nextIdx];
      const line =
        ch.modifiedStartLineNumber > 0
          ? ch.modifiedStartLineNumber
          : ch.originalStartLineNumber > 0
            ? ch.originalStartLineNumber
            : null;
      onStatsRef.current?.({
        total: changes.length,
        activeIndex: nextIdx,
        activeLine: line,
      });
    };

    useImperativeHandle(
      ref,
      () => ({
        jumpPrev: () => jumpToDiff("previous"),
        jumpNext: () => jumpToDiff("next"),
        revealFirstDiff: () => {
          diffEditorRef.current?.revealFirstDiff();
        },
        focusModified: () => {
          diffEditorRef.current?.getModifiedEditor().focus();
        },
        getModifiedValue: () => {
          return diffEditorRef.current?.getModifiedEditor().getValue() ?? "";
        },
      }),
      []
    );

    // Mount standalone Monaco DiffEditor directly
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      const m = initMonaco();
      monacoRef.current = m;
      syncMonacoTheme(initialPropsRef.current.theme);

      const editor = m.editor.createDiffEditor(el, buildDiffOptions());
      diffEditorRef.current = editor;
      // 等挂载稳定后再绑定模型，避免严格模式的首次清理销毁正在发送给工作线程的模型。
      setEditorReady(true);

      const origEditor = editor.getOriginalEditor();
      const modEditor = editor.getModifiedEditor();
      const disposables: Monaco.IDisposable[] = [];

      let rafPending = false;
      let delayedTimer: number | null = null;
      const scheduleOverlaySync = () => {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
          rafPending = false;
          recomputeOverlayPositions();
        });
      };
      const scheduleDelayedOverlaySync = () => {
        scheduleOverlaySync();
        if (delayedTimer !== null) window.clearTimeout(delayedTimer);
        delayedTimer = window.setTimeout(() => {
          delayedTimer = null;
          recomputeOverlayPositions();
        }, 70);
      };

      disposables.push(
        modEditor.onDidChangeModelContent(() => {
          if (!suppressEmitRef.current && !readOnlyRef.current) {
            onChangeRef.current?.(modEditor.getValue());
          }
          scheduleDelayedOverlaySync();
        })
      );

      disposables.push(modEditor.onDidScrollChange(scheduleOverlaySync));
      disposables.push(origEditor.onDidScrollChange(scheduleOverlaySync));
      disposables.push(modEditor.onDidContentSizeChange(scheduleDelayedOverlaySync));
      disposables.push(origEditor.onDidContentSizeChange(scheduleDelayedOverlaySync));
      disposables.push(modEditor.onDidLayoutChange(scheduleOverlaySync));
      disposables.push(modEditor.onDidChangeCursorSelection(scheduleOverlaySync));

      disposables.push(
        modEditor.onDidBlurEditorWidget(() => {
          onBlurRef.current?.();
        })
      );

      const isGutterTarget = (targetType: Monaco.editor.MouseTargetType) =>
        targetType === m.editor.MouseTargetType.GUTTER_LINE_NUMBERS ||
        targetType === m.editor.MouseTargetType.GUTTER_GLYPH_MARGIN ||
        targetType === m.editor.MouseTargetType.GUTTER_LINE_DECORATIONS;

      disposables.push(
        modEditor.onMouseDown((e) => {
          if (e.event.detail !== 2) return;
          const line = e.target.position?.lineNumber ?? e.target.range?.startLineNumber;
          if (!line) return;
          if (
            readOnlyRef.current ||
            isGutterTarget(e.target.type) ||
            e.event.ctrlKey ||
            e.event.metaKey
          ) {
            onDoubleClickRef.current?.(line);
          }
        })
      );

      disposables.push(
        origEditor.onMouseDown((e) => {
          if (e.event.detail !== 2) return;
          const origLine = e.target.position?.lineNumber ?? e.target.range?.startLineNumber;
          if (!origLine) return;
          if (
            readOnlyRef.current ||
            isGutterTarget(e.target.type) ||
            e.event.ctrlKey ||
            e.event.metaKey
          ) {
            const changes = editor.getLineChanges() ?? [];
            const mappedLine = mapOriginalLineToModifiedLine(changes, origLine);
            onDoubleClickRef.current?.(mappedLine);
          }
        })
      );

      disposables.push(
        modEditor.onDidChangeCursorPosition((ev) => {
          const changes = editor.getLineChanges() ?? [];
          const clamped =
            changes.length > 0
              ? Math.min(Math.max(0, activeIndexRef.current), changes.length - 1)
              : 0;
          onStatsRef.current?.({
            total: changes.length,
            activeIndex: clamped,
            activeLine: ev.position.lineNumber,
          });
        })
      );

      modEditor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => {
        if (!readOnlyRef.current) {
          onSaveRef.current?.();
        }
      });

      modEditor.addCommand(m.KeyMod.Alt | m.KeyCode.DownArrow, () => {
        jumpToDiff("next");
      });
      modEditor.addCommand(m.KeyCode.F7, () => {
        jumpToDiff("next");
      });
      modEditor.addCommand(m.KeyMod.Alt | m.KeyCode.UpArrow, () => {
        jumpToDiff("previous");
      });
      modEditor.addCommand(m.KeyMod.Shift | m.KeyCode.F7, () => {
        jumpToDiff("previous");
      });

      disposables.push(
        editor.onDidUpdateDiff(() => {
          emitStats(editor);
          const curKey = modelsRef.current?.key ?? null;
          if (pendingRevealRef.current && pendingRevealRef.current === curKey) {
            const changes = editor.getLineChanges() ?? [];
            if (changes.length > 0) {
              pendingRevealRef.current = null;
              editor.revealFirstDiff();
            }
          }
          scheduleDelayedOverlaySync();
        })
      );

      const ro = new ResizeObserver(() => {
        editor.layout();
        scheduleDelayedOverlaySync();
      });
      ro.observe(el);

      return () => {
        if (delayedTimer !== null) window.clearTimeout(delayedTimer);
        ro.disconnect();
        for (const d of disposables) d.dispose();
        editor.setModel(null);
        editor.dispose();
        // 必须先取消后台差异计算，再销毁两侧文本，否则快速切换时工作线程读不到模型。
        modelsRef.current?.view.dispose();
        modelsRef.current?.original.dispose();
        modelsRef.current?.modified.dispose();
        modelsRef.current = null;
        diffEditorRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Theme sync
    useEffect(() => {
      syncMonacoTheme(theme);
    }, [theme, themePreset]);

    // Update options live without recreating editor
    useEffect(() => {
      const editor = diffEditorRef.current;
      if (!editor) return;
      editor.updateOptions(buildDiffOptions());
      editor.getModifiedEditor().updateOptions({ readOnly });
      const t = window.setTimeout(() => recomputeOverlayPositions(), 60);
      return () => window.clearTimeout(t);
    }, [buildDiffOptions, readOnly, recomputeOverlayPositions]);

    // Re-sync overlay whenever hunk actions payload updates
    useEffect(() => {
      const t = window.setTimeout(() => recomputeOverlayPositions(), 60);
      return () => window.clearTimeout(t);
    }, [hunkActions?.hunks, hunkActions?.staged, recomputeOverlayPositions]);

    // 文件变化时再替换模型，普通编辑保留撤销记录。
    useEffect(() => {
      if (!editorReady) return;
      const editor = diffEditorRef.current;
      const m = monacoRef.current;
      if (!editor || !m) return;

      const prev = modelsRef.current;
      if (!prev || prev.key !== effectiveModelKey) {
        const nextOriginal = m.editor.createModel(original, monacoLang);
        const nextModified = m.editor.createModel(modified, monacoLang);
        const view = editor.createViewModel({ original: nextOriginal, modified: nextModified });

        activeIndexRef.current = 0;
        pendingRevealRef.current = effectiveModelKey;

        suppressEmitRef.current = true;
        try {
          editor.setModel(view);
        } finally {
          suppressEmitRef.current = false;
        }

        modelsRef.current = {
          key: effectiveModelKey,
          view,
          original: nextOriginal,
          modified: nextModified,
        };

        prev?.view.dispose();
        prev?.original.dispose();
        prev?.modified.dispose();
        const t = window.setTimeout(() => recomputeOverlayPositions(), 80);
        return () => window.clearTimeout(t);
      }

      if (prev.original.getLanguageId() !== monacoLang) {
        m.editor.setModelLanguage(prev.original, monacoLang);
      }
      if (prev.modified.getLanguageId() !== monacoLang) {
        m.editor.setModelLanguage(prev.modified, monacoLang);
      }

      if (prev.original.getValue() !== original) {
        prev.original.setValue(original);
      }

      if (prev.modified.getValue() !== modified) {
        suppressEmitRef.current = true;
        try {
          if (readOnlyRef.current) {
            prev.modified.setValue(modified);
          } else {
            const modEditor = editor.getModifiedEditor();
            modEditor.pushUndoStop();
            modEditor.executeEdits("riffwave-sync", [
              {
                range: prev.modified.getFullModelRange(),
                text: modified,
                forceMoveMarkers: true,
              },
            ]);
            modEditor.pushUndoStop();
          }
        } finally {
          suppressEmitRef.current = false;
        }
      }
      const t = window.setTimeout(() => recomputeOverlayPositions(), 60);
      return () => window.clearTimeout(t);
    }, [editorReady, effectiveModelKey, monacoLang, original, modified, recomputeOverlayPositions]);

    const showHeader = Boolean(leftTitle || rightTitle);
    const hasUnstageArrows = Boolean(readOnly && hunkActions?.staged && hunkActions?.onStageHunk);
    const hasApplyArrows = !readOnly;
    const hasStageButton = Boolean(!readOnly && hunkActions?.onStageHunk);
    const showOverlay = Boolean(
      overlayGeom && (hasApplyArrows || hasUnstageArrows || selectionTarget)
    );

    const handleStageSelectionClick = async () => {
      if (!selectionTarget || !hunkActions?.onStageSelectedLines || busyAction) return;
      setBusyAction(true);
      try {
        await hunkActions.onStageSelectedLines(
          selectionTarget.hunkIndex,
          selectionTarget.lineIndices
        );
        setSelectionTarget(null);
      } finally {
        setBusyAction(false);
      }
    };

    return (
      <div
        ref={wrapperRef}
        className="flex-1 flex flex-col min-h-0 min-w-0 w-full h-full overflow-hidden"
      >
        {showHeader && (
          <div
            className="h-[26px] shrink-0 border-b text-caption font-mono-code select-none flex items-center"
            style={{
              backgroundColor: "var(--code-header-bg)",
              borderColor: "var(--code-border)",
              color: "var(--text-muted)",
            }}
          >
            {sideBySide ? (
              <>
                <div
                  className="flex-1 min-w-0 px-3 truncate border-r"
                  style={{ borderColor: "var(--code-border)" }}
                  title={leftTitle}
                >
                  {leftTitle || tr("旧版本", "Before")}
                </div>
                <div className="flex-1 min-w-0 px-3 truncate" title={rightTitle}>
                  {rightTitle || tr("新版本", "After")}
                </div>
              </>
            ) : (
              <div className="flex-1 min-w-0 px-3 truncate">
                {leftTitle || tr("旧版本", "Before")} → {rightTitle || tr("新版本", "After")}
              </div>
            )}
          </div>
        )}

        <div className="relative flex-1 min-h-0 min-w-0 w-full">
          <div ref={containerRef} className="w-full h-full" />

          {/* Winc / Rebased Center-Gutter Arrows (`»` apply left->right, `✓` stage, `«` unstage) */}
          {showOverlay && overlayGeom && (
            <div
              className="absolute pointer-events-none overflow-hidden z-20"
              style={{
                left: overlayGeom.left,
                top: overlayGeom.top,
                width: overlayGeom.width,
                height: overlayGeom.height,
              }}
            >
              {(hasApplyArrows || hasUnstageArrows) &&
                arrows.map((arrow) => {
                  const pillWidth = hasApplyArrows && hasStageButton ? 44 : 22;
                  const seamLeft = sideBySide
                    ? Math.max(2, overlayGeom.gutterOffsetLeft - Math.round(pillWidth / 2))
                    : 4;
                  return (
                    <div
                      key={arrow.key}
                      className="pointer-events-auto absolute h-[21px] rounded-[5px] border flex items-center justify-center gap-0.5 px-0.5"
                      style={{
                        left: seamLeft,
                        top: arrow.top,
                        backgroundColor: "var(--bg-elevated)",
                        borderColor: "var(--border-strong)",
                        boxShadow: "0 2px 8px rgba(0,0,0,0.22)",
                      }}
                    >
                      {hasApplyArrows && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleApplyChangeByIndex(arrow.changeIndex);
                          }}
                          className="w-[18px] h-[17px] rounded-[3px] inline-flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                          style={{ color: "var(--accent-primary)" }}
                          title={tr("用左侧内容替换右侧 (Ctrl+Z 可撤销)", "Apply left change to right (Ctrl+Z to undo)")}
                          aria-label={tr("应用左侧更改到右侧", "Apply left change to right")}
                        >
                          <ChevronsRight className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {hasStageButton && arrow.hunkIndex !== null && (
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleStageHunkByIndex(arrow.hunkIndex);
                          }}
                          className="w-[18px] h-[17px] rounded-[3px] inline-flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
                          style={{ color: "var(--status-ok)" }}
                          title={tr("将此改动块加入待提交区（暂存）", "Stage this hunk")}
                          aria-label={tr("暂存此块", "Stage this hunk")}
                        >
                          <Check className="w-3 h-3" />
                        </button>
                      )}
                      {hasUnstageArrows && arrow.hunkIndex !== null && (
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleStageHunkByIndex(arrow.hunkIndex);
                          }}
                          className="w-[18px] h-[17px] rounded-[3px] inline-flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
                          style={{ color: "var(--status-warn)" }}
                          title={tr("将左侧 HEAD 应用到右侧（移出待提交区）", "Apply HEAD to staged (unstage hunk)")}
                          aria-label={tr("移出暂存区", "Unstage this hunk")}
                        >
                          <ChevronsRight className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  );
                })}

              {selectionTarget && hunkActions?.onStageSelectedLines && (
                <div
                  className="pointer-events-auto absolute right-[20px] flex items-center rounded-[var(--radius-sm)] border px-1.5 py-0.5 backdrop-blur-sm"
                  style={{
                    top: selectionTarget.top,
                    backgroundColor: "var(--accent-primary)",
                    borderColor: "var(--accent-primary)",
                    color: "var(--accent-fg)",
                    boxShadow: "0 4px 12px rgba(0,0,0,0.28)",
                  }}
                >
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void handleStageSelectionClick()}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold cursor-pointer disabled:opacity-60"
                  >
                    <Check className="w-3 h-3" />
                    <span>
                      {hunkActions.staged
                        ? tr(
                            `移出选中 ${selectionTarget.lineIndices.length} 行`,
                            `Unstage ${selectionTarget.lineIndices.length} lines`
                          )
                        : tr(
                            `暂存选中 ${selectionTarget.lineIndices.length} 行`,
                            `Stage ${selectionTarget.lineIndices.length} lines`
                          )}
                    </span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }
);
