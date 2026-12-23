import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from "react";
import type * as Monaco from "monaco-editor";
import { useWorkbench } from "@/context/WorkbenchContext";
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
  onChangeModified?: (next: string) => void;
  onSave?: () => void;
  onBlurEditor?: () => void;
  onDiffStatsChange?: (stats: MonacoDiffStats) => void;
  onDoubleClickLine?: (lineNumber: number) => void;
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
      onChangeModified,
      onSave,
      onBlurEditor,
      onDiffStatsChange,
      onDoubleClickLine,
    },
    ref
  ) {
    const { theme, themePreset, preferences } = useWorkbench();

    const containerRef = useRef<HTMLDivElement>(null);
    const monacoRef = useRef<typeof Monaco | null>(null);
    const diffEditorRef = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null);
    const modelsRef = useRef<{
      key: string;
      original: Monaco.editor.ITextModel;
      modified: Monaco.editor.ITextModel;
    } | null>(null);

    const suppressEmitRef = useRef(false);
    const pendingRevealRef = useRef<string | null>(null);
    const activeIndexRef = useRef(0);

    // Keep dynamic callbacks & flags fresh inside Monaco listeners without re-binding
    const readOnlyRef = useRef(readOnly);
    readOnlyRef.current = readOnly;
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

    const initialPropsRef = useRef({
      original,
      modified,
      theme,
    });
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
        renderMarginRevertIcon: !readOnly,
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

    // Mount standalone Monaco DiffEditor directly (avoids @monaco-editor/react dispose-order bug)
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      const m = initMonaco();
      monacoRef.current = m;
      syncMonacoTheme(initialPropsRef.current.theme);

      const editor = m.editor.createDiffEditor(el, buildDiffOptions());
      diffEditorRef.current = editor;

      const modEditor = editor.getModifiedEditor();
      const disposables: Monaco.IDisposable[] = [];

      disposables.push(
        modEditor.onDidChangeModelContent(() => {
          if (!suppressEmitRef.current && !readOnlyRef.current) {
            onChangeRef.current?.(modEditor.getValue());
          }
        })
      );

      disposables.push(
        modEditor.onDidBlurEditorWidget(() => {
          onBlurRef.current?.();
        })
      );

      disposables.push(
        modEditor.onMouseDown((e) => {
          if (e.event.detail === 2 && e.target.position?.lineNumber) {
            onDoubleClickRef.current?.(e.target.position.lineNumber);
          }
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
        })
      );

      const ro = new ResizeObserver(() => {
        editor.layout();
      });
      ro.observe(el);

      return () => {
        ro.disconnect();
        for (const d of disposables) d.dispose();
        const currentModels = editor.getModel();
        editor.setModel(null);
        editor.dispose();
        currentModels?.original?.dispose();
        currentModels?.modified?.dispose();
        if (modelsRef.current) {
          if (modelsRef.current.original !== currentModels?.original) {
            modelsRef.current.original.dispose();
          }
          if (modelsRef.current.modified !== currentModels?.modified) {
            modelsRef.current.modified.dispose();
          }
          modelsRef.current = null;
        }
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
    }, [buildDiffOptions, readOnly]);

    // Manage original/modified models keyed by effectiveModelKey
    useEffect(() => {
      const editor = diffEditorRef.current;
      const m = monacoRef.current;
      if (!editor || !m) return;

      const prev = modelsRef.current;
      if (!prev || prev.key !== effectiveModelKey) {
        const nextOriginal = m.editor.createModel(original, monacoLang);
        const nextModified = m.editor.createModel(modified, monacoLang);

        activeIndexRef.current = 0;
        pendingRevealRef.current = effectiveModelKey;

        suppressEmitRef.current = true;
        try {
          editor.setModel({ original: nextOriginal, modified: nextModified });
        } finally {
          suppressEmitRef.current = false;
        }

        modelsRef.current = {
          key: effectiveModelKey,
          original: nextOriginal,
          modified: nextModified,
        };

        prev?.original.dispose();
        prev?.modified.dispose();
        return;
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
    }, [effectiveModelKey, monacoLang, original, modified]);

    return (
      <div
        ref={containerRef}
        className="flex-1 min-h-0 min-w-0 w-full h-full"
      />
    );
  }
);
