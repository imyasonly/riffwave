import { useEffect, useMemo, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import {
  Check,
  Code2,
  Columns2,
  Copy,
  Download,
  Eye,
  FileArchive,
  FileCode2,
  FileImage,
  FileText,
  Loader2,
  Maximize2,
  Minimize2,
  Save,
  WrapText,
  X,
} from "lucide-react";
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
} from "@/components/workspaces/code-diff/RichPreviewPane";
import { resolvePreviewSpec, type PreviewLayout } from "@/components/workspaces/code-diff/previewMode";
import { getFileName, inferLanguageTag } from "@/components/workspaces/code-diff/types";
import { useWorkbench } from "@/context/WorkbenchContext";
import {
  initMonaco,
  mapToMonacoLanguage,
  monaco as monacoApi,
  resolveComputedMonoFont,
  syncMonacoTheme,
} from "@/lib/monaco";
import { riffwaveApi } from "@/lib/riffwave-api";
import { formatBytes } from "@/lib/syntax";
import type { DocumentInspection, RemoteFilePreviewDto } from "@/types/riffwave";

interface RemoteFileEditorModalProps {
  open: boolean;
  remotePath: string;
  preview: RemoteFilePreviewDto | null;
  loading: boolean;
  onClose: () => void;
  onSave: (remotePath: string, content: string) => Promise<void>;
  onDownload?: () => void;
  onNotify?: (tone: "info" | "success" | "warn" | "error", title: string, detail?: string) => void;
}

function defaultLayoutForRemote(filePath: string): PreviewLayout {
  const spec = resolvePreviewSpec(filePath);
  if (!spec) return "code";
  if (spec.kind === "markdown" || spec.kind === "svg" || spec.kind === "table") {
    return "preview";
  }
  return "code";
}

export function RemoteFileEditorModal({
  open,
  remotePath,
  preview,
  loading,
  onClose,
  onSave,
  onDownload,
  onNotify,
}: RemoteFileEditorModalProps) {
  const { theme, themePreset, preferences } = useWorkbench();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const monacoHostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const suppressChangeRef = useRef(false);
  const saveActionRef = useRef<() => void>(() => {});

  const initialText = preview?.mode === "text" ? preview.content : "";
  const isTextMode = preview?.mode === "text";
  const isBinaryMode = preview?.mode === "binary";
  const isEditable = Boolean(preview?.mode === "text" && preview.editable);

  const [content, setContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [wordWrap, setWordWrap] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [previewLayout, setPreviewLayout] = useState<PreviewLayout>("code");
  const [binaryViewMode, setBinaryViewMode] = useState<"rich" | "hex">("rich");
  const [inspection, setInspection] = useState<DocumentInspection | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);

  const language = useMemo(() => inferLanguageTag(remotePath), [remotePath]);
  const previewSpec = useMemo(
    () => (isTextMode ? resolvePreviewSpec(remotePath, language) : null),
    [isTextMode, remotePath, language]
  );

  // Idle-warm Monaco loader once so the first double-click opens instantaneously
  useEffect(() => {
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === "function") {
      const id = w.requestIdleCallback(() => initMonaco(), { timeout: 2000 });
      return () => w.cancelIdleCallback?.(id);
    }
    const tid = window.setTimeout(() => initMonaco(), 1000);
    return () => window.clearTimeout(tid);
  }, []);

  // Open / close native <dialog> & reset per-file state
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      setConfirmDiscard(false);
      setErrorMsg("");
      setBinaryViewMode("rich");
      setInspection(null);
      setPreviewLayout(defaultLayoutForRemote(remotePath));
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, remotePath]);

  const dirty = isEditable && content !== initialText;
  const lineCount = useMemo(() => (content ? content.split("\n").length : 0), [content]);

  const handleSave = async () => {
    if (!isEditable || saving || loading || !dirty) return;
    setSaving(true);
    setErrorMsg("");
    try {
      await onSave(remotePath, content);
      setConfirmDiscard(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  saveActionRef.current = () => {
    void handleSave();
  };

  // Show Monaco whenever dialog is open in text mode and not in preview-only layout
  const showMonaco = open && !loading && isTextMode && (!previewSpec || previewLayout !== "preview");

  // Create Monaco lazily once on first text-mode display and reuse across file opens for instant switching
  useEffect(() => {
    if (!showMonaco) return;
    const host = monacoHostRef.current;
    if (!host) return;

    if (!editorRef.current) {
      initMonaco();
      const themeName = syncMonacoTheme(theme, themePreset);

      const editor = monacoApi.editor.create(host, {
        value: initialText,
        language: mapToMonacoLanguage(remotePath, language),
        theme: themeName,
        readOnly: !isEditable,
        automaticLayout: false,
        minimap: { enabled: false },
        fontSize: preferences.codeFontSize || 13,
        lineHeight: Math.round((preferences.codeFontSize || 13) * (preferences.codeLineHeight || 1.55)),
        fontFamily: resolveComputedMonoFont(),
        lineNumbers: "on",
        scrollBeyondLastLine: false,
        wordWrap: wordWrap ? "on" : "off",
        tabSize: preferences.tabSize || 2,
        renderWhitespace: "selection",
        smoothScrolling: true,
        padding: { top: 10, bottom: 10 },
        folding: true,
        bracketPairColorization: { enabled: true },
      });
      editorRef.current = editor;

      editor.addCommand(monacoApi.KeyMod.CtrlCmd | monacoApi.KeyCode.KeyS, () => {
        saveActionRef.current();
      });

      editor.onDidChangeModelContent(() => {
        if (suppressChangeRef.current) return;
        setContent(editor.getValue());
        setConfirmDiscard(false);
      });

      let rafId = 0;
      let lastW = 0;
      let lastH = 0;
      const ro = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (!rect) return;
        const w = Math.round(rect.width);
        const h = Math.round(rect.height);
        if (w <= 0 || h <= 0 || (w === lastW && h === lastH)) return;
        lastW = w;
        lastH = h;
        if (rafId) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          editorRef.current?.layout({ width: w, height: h });
        });
      });
      ro.observe(host);
      (editor as unknown as { __rwCleanup?: () => void }).__rwCleanup = () => {
        if (rafId) cancelAnimationFrame(rafId);
        ro.disconnect();
      };
    }

    const ed = editorRef.current;
    if (ed) {
      const id = requestAnimationFrame(() => {
        const rect = host.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          ed.layout({ width: Math.round(rect.width), height: Math.round(rect.height) });
        }
      });
      return () => cancelAnimationFrame(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showMonaco]);

  // Dispose persistent Monaco instance only when modal component unmounts
  useEffect(() => {
    return () => {
      const ed = editorRef.current;
      if (ed) {
        (ed as unknown as { __rwCleanup?: () => void }).__rwCleanup?.();
        ed.dispose();
        editorRef.current = null;
      }
    };
  }, []);

  // Sync content & scroll whenever a new remote file preview arrives (or after save)
  useEffect(() => {
    if (preview?.mode === "text") {
      setContent(preview.content);
      const ed = editorRef.current;
      if (ed) {
        if (ed.getValue() !== preview.content) {
          suppressChangeRef.current = true;
          ed.setValue(preview.content);
          suppressChangeRef.current = false;
        }
        ed.setScrollTop(0);
        ed.setScrollLeft(0);
        const model = ed.getModel();
        if (model) {
          monacoApi.editor.setModelLanguage(model, mapToMonacoLanguage(remotePath, language));
        }
      }
    } else {
      setContent("");
    }
  }, [preview, remotePath, language]);

  // Sync theme / wrap / language / readOnly updates to live Monaco instance
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed) return;
    syncMonacoTheme(theme, themePreset);
    ed.updateOptions({
      wordWrap: wordWrap ? "on" : "off",
      fontSize: preferences.codeFontSize || 13,
      lineHeight: Math.round((preferences.codeFontSize || 13) * (preferences.codeLineHeight || 1.55)),
      tabSize: preferences.tabSize || 2,
      readOnly: !isEditable,
    });
    const model = ed.getModel();
    if (model) {
      monacoApi.editor.setModelLanguage(model, mapToMonacoLanguage(remotePath, language));
    }
  }, [theme, themePreset, wordWrap, preferences.codeFontSize, preferences.codeLineHeight, preferences.tabSize, isEditable, remotePath, language]);

  useEffect(() => {
    if (!showMonaco) return;
    const ed = editorRef.current;
    const host = monacoHostRef.current;
    if (!ed || !host) return;
    const id = requestAnimationFrame(() => {
      const rect = host.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        ed.layout({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    });
    return () => cancelAnimationFrame(id);
  }, [showMonaco, previewLayout, expanded]);

  // Debounced structured document inspection (JSON / YAML / TOML / INI / CSV / TSV / SQL)
  useEffect(() => {
    if (
      !open ||
      !isTextMode ||
      !previewSpec ||
      previewLayout === "code" ||
      !(previewSpec.kind === "tree" || previewSpec.kind === "table" || previewSpec.kind === "sql")
    ) {
      return;
    }
    let cancelled = false;
    setInspectLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await riffwaveApi.inspectDocument(content, language);
        if (!cancelled) setInspection(res);
      } catch {
        if (!cancelled) setInspection(null);
      } finally {
        if (!cancelled) setInspectLoading(false);
      }
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, isTextMode, previewSpec, previewLayout, content, language]);

  const requestClose = () => {
    if (dirty && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    setConfirmDiscard(false);
    onClose();
  };

  const jumpToLine = (line: number) => {
    if (previewLayout === "preview") {
      setPreviewLayout("split");
    }
    requestAnimationFrame(() => {
      const ed = editorRef.current;
      const model = ed?.getModel();
      if (!ed || !model) return;
      const safe = Math.min(model.getLineCount(), Math.max(1, line));
      ed.setPosition({ lineNumber: safe, column: 1 });
      ed.revealLineInCenter(safe);
      ed.focus();
    });
  };

  const handleCopyAll = () => {
    if (!isTextMode) return;
    void navigator.clipboard.writeText(content).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
    onNotify?.("info", "已复制文件内容", getFileName(remotePath));
  };

  const formatBadge = useMemo(() => {
    if (isBinaryMode && preview) {
      const k = preview.inspection.kind;
      if (k === "image") return preview.inspection.mime.replace("image/", "").toUpperCase();
      if (k === "pdf") return "PDF";
      if (k === "xlsx") return "XLSX";
      if (k === "docx") return "DOCX";
      if (k === "archive") return "ARCHIVE";
      return "BINARY";
    }
    return (language || "TEXT").toUpperCase();
  }, [isBinaryMode, preview, language]);

  const HeaderIcon = useMemo(() => {
    if (isBinaryMode && preview) {
      if (preview.inspection.kind === "image") return FileImage;
      if (preview.inspection.kind === "archive") return FileArchive;
      if (preview.inspection.kind === "pdf" || preview.inspection.kind === "docx") return FileText;
    }
    return FileCode2;
  }, [isBinaryMode, preview]);

  const binarySupportsRich = Boolean(
    isBinaryMode && preview && preview.inspection.kind !== "binary"
  );

  return (
    <dialog
      ref={dialogRef}
      className={`rw-dialog ${expanded ? "w-[96vw] h-[92vh]" : "w-[960px] max-w-[94vw] h-[82vh]"}`}
      aria-labelledby="remote-editor-title"
      onCancel={(e) => {
        e.preventDefault();
        requestClose();
      }}
    >
      {/* Header */}
      <div
        className="px-4 py-2.5 border-b flex items-center justify-between gap-2 shrink-0 select-none"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <HeaderIcon className="w-4 h-4 text-[var(--accent-cyan)] shrink-0" />
          <h1
            id="remote-editor-title"
            className="text-body-sm font-mono-code font-semibold text-[var(--text-primary)] truncate m-0"
            title={remotePath}
          >
            {remotePath}
          </h1>
          {!loading && preview && (
            <span
              className="rw-badge text-micro font-mono-code shrink-0"
              style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
            >
              {formatBadge}
            </span>
          )}
          {preview?.mode === "text" && preview.truncated && (
            <span
              className="rw-badge text-micro shrink-0"
              style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
              title="文件超过在线编辑大小限制，当前仅加载前 512 KB 供只读预览"
            >
              只读预览 · 已截断
            </span>
          )}
          {dirty && (
            <span
              className="rw-badge text-micro shrink-0"
              style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
            >
              未保存
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {/* Text Rich Preview Mode Switcher */}
          {!loading && previewSpec && (
            <div
              className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              role="tablist"
              aria-label="远程文件预览模式"
            >
              {(
                [
                  { id: "code", label: "源码", Icon: Code2 },
                  { id: "split", label: "分栏", Icon: Columns2 },
                  { id: "preview", label: previewSpec.label, Icon: Eye },
                ] as const
              ).map(({ id, label, Icon }) => {
                const active = previewLayout === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setPreviewLayout(id)}
                    className="flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer transition-colors whitespace-nowrap"
                    style={{
                      backgroundColor: active ? "var(--bg-elevated)" : "transparent",
                      color: active ? "var(--text-primary)" : "var(--text-muted)",
                      fontWeight: active ? 600 : 500,
                    }}
                  >
                    <Icon className="w-3 h-3 shrink-0" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Binary Rich vs Hex Switcher */}
          {!loading && binarySupportsRich && (
            <div
              className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <button
                type="button"
                onClick={() => setBinaryViewMode("rich")}
                className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                style={{
                  backgroundColor: binaryViewMode === "rich" ? "var(--bg-elevated)" : "transparent",
                  color: binaryViewMode === "rich" ? "var(--text-primary)" : "var(--text-muted)",
                  fontWeight: binaryViewMode === "rich" ? 600 : 500,
                }}
              >
                预览
              </button>
              <button
                type="button"
                onClick={() => setBinaryViewMode("hex")}
                className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                style={{
                  backgroundColor: binaryViewMode === "hex" ? "var(--bg-elevated)" : "transparent",
                  color: binaryViewMode === "hex" ? "var(--text-primary)" : "var(--text-muted)",
                  fontWeight: binaryViewMode === "hex" ? 600 : 500,
                }}
              >
                Hex
              </button>
            </div>
          )}

          {!loading && isTextMode && (
            <>
              <button
                type="button"
                onClick={() => setWordWrap((v) => !v)}
                className="rw-btn rw-btn-ghost p-1.5"
                style={wordWrap ? { color: "var(--accent-primary)" } : undefined}
                title="切换自动换行"
                aria-label="切换自动换行"
              >
                <WrapText className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={handleCopyAll}
                className="rw-btn rw-btn-ghost p-1.5"
                title="复制全文"
                aria-label="复制全文"
              >
                {copied ? (
                  <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            </>
          )}

          {onDownload && !loading && (
            <button
              type="button"
              onClick={onDownload}
              className="rw-btn rw-btn-ghost p-1.5"
              title="下载到本地工作区"
              aria-label="下载到本地工作区"
            >
              <Download className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="rw-btn rw-btn-ghost p-1.5"
            title={expanded ? "还原窗口大小" : "放大预览窗口"}
            aria-label={expanded ? "还原窗口大小" : "放大预览窗口"}
          >
            {expanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>

          {isEditable && (
            <button
              type="button"
              disabled={saving || loading || !dirty}
              onClick={() => void handleSave()}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
            >
              <Save className="w-3.5 h-3.5" />
              {saving ? "保存中..." : "保存 (Ctrl+S)"}
            </button>
          )}

          <button
            type="button"
            onClick={requestClose}
            className="rw-btn rw-btn-ghost p-1.5"
            aria-label="关闭远程预览"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {errorMsg && (
        <div
          className="px-4 py-2 border-b text-footnote shrink-0"
          style={{
            backgroundColor: "var(--status-err-soft)",
            borderColor: "var(--status-err)",
            color: "var(--status-err)",
          }}
        >
          {errorMsg}
        </div>
      )}

      {/* Body */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative" style={{ backgroundColor: "var(--bg-canvas)" }}>
        {/* Persistent Monaco Host (kept mounted across file opens for <2ms instant switch) */}
        <div
          className={
            !showMonaco
              ? "hidden"
              : previewSpec && previewLayout === "split"
                ? "w-1/2 min-w-0 min-h-0 border-r"
                : "flex-1 min-w-0 min-h-0"
          }
          style={
            showMonaco && previewSpec && previewLayout === "split"
              ? { borderColor: "var(--border-subtle)" }
              : undefined
          }
        >
          <div ref={monacoHostRef} className="w-full h-full" />
        </div>

        {loading ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
            <span>正在通过 SFTP 读取并解析远程文件...</span>
          </div>
        ) : isBinaryMode && preview ? (
          binaryViewMode === "hex" || preview.inspection.kind === "binary" ? (
            <HexInspectorView
              windowData={preview.hexWindow}
              loading={false}
              error={null}
              magicLabel={
                preview.inspection.kind === "binary" ? preview.inspection.magicLabel : undefined
              }
              onChangeOffset={() => {}}
            />
          ) : preview.inspection.kind === "image" ? (
            <ImageZoomPreview
              src={`data:${preview.inspection.mime};base64,${preview.inspection.base64}`}
              alt={getFileName(remotePath)}
              fileSize={preview.inspection.fileSize}
              width={preview.inspection.width}
              height={preview.inspection.height}
            />
          ) : preview.inspection.kind === "pdf" ? (
            <PdfPreview
              base64={preview.inspection.base64}
              fileSize={preview.inspection.fileSize}
            />
          ) : preview.inspection.kind === "xlsx" ? (
            <DataTablePreview
              headers={[]}
              rows={[]}
              totalRows={0}
              sheets={preview.inspection.sheets}
              onCopyCell={(v) => onNotify?.("info", "已复制单元格", v)}
            />
          ) : preview.inspection.kind === "docx" ? (
            <DocxPreview
              blocks={preview.inspection.blocks}
              fileSize={preview.inspection.fileSize}
            />
          ) : (
            <ArchivePreview
              entries={preview.inspection.entries}
              totalEntries={preview.inspection.totalEntries}
              totalUncompressed={preview.inspection.totalUncompressed}
              fileSize={preview.inspection.fileSize}
            />
          )
        ) : isTextMode && previewSpec && previewLayout !== "code" ? (
          <div
            className={
              previewLayout === "split"
                ? "w-1/2 min-w-0 min-h-0 flex flex-col overflow-hidden"
                : "flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden"
            }
            style={{ backgroundColor: "var(--bg-canvas)" }}
          >
            {previewSpec.kind === "markdown" ? (
              <MarkdownRichPreview content={content} onJumpToLine={jumpToLine} />
            ) : previewSpec.kind === "svg" ? (
              <ImageZoomPreview
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`}
                alt={getFileName(remotePath)}
                fileSize={preview?.fileSize}
              />
            ) : previewSpec.kind === "html" ? (
              <HtmlLivePreview content={content} />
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
                  onJumpToLine={jumpToLine}
                />
              ) : (
                <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                  {inspectLoading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin mr-2" />
                      正在解析 SQL 结构...
                    </>
                  ) : (
                    "暂无法解析 SQL 结构，可切换源码查看"
                  )}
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
                  delimiterLabel={
                    inspection.payload.delimiter === "\t" ? "TAB" : inspection.payload.delimiter
                  }
                  onCopyCell={(v) => onNotify?.("info", "已复制单元格", v)}
                />
              ) : (
                <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                  {inspectLoading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin mr-2" />
                      正在解析表格数据...
                    </>
                  ) : (
                    "暂无法解析表格数据，可切换源码查看"
                  )}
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
                  onJumpToLine={jumpToLine}
                  onCopyPath={(p) => onNotify?.("info", "已复制路径", p)}
                />
              ) : (
                <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                  {inspectLoading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin mr-2" />
                      正在解析结构树...
                    </>
                  ) : (
                    "暂无法解析结构树（可能存在语法错误），可切换源码查看"
                  )}
                </div>
              )
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Footer */}
      <div
        className="px-4 py-2 border-t flex items-center justify-between gap-3 text-caption font-mono-code tabular-nums shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)", color: "var(--text-muted)" }}
      >
        <span>
          {preview
            ? isTextMode
              ? `UTF-8 · ${formatBadge} · ${lineCount} 行 · ${content.length} 字符 · ${formatBytes(preview.fileSize)}`
              : `${formatBadge} · ${formatBytes(preview.fileSize)}`
            : "准备中..."}
        </span>
        {confirmDiscard ? (
          <div className="flex items-center gap-2 font-sans">
            <span className="text-[var(--status-warn)]">存在未保存修改，确定放弃并关闭？</span>
            <button type="button" onClick={onClose} className="rw-btn rw-btn-danger py-0.5 px-2 text-caption">
              放弃修改
            </button>
            <button type="button" onClick={() => setConfirmDiscard(false)} className="rw-btn py-0.5 px-2 text-caption">
              继续编辑
            </button>
          </div>
        ) : (
          <span className="font-sans">
            {isEditable
              ? "支持语法高亮与格式预览 · 按 Ctrl+S 直接通过 SFTP 写回远程服务器"
              : isBinaryMode
                ? "只读格式预览 · 可点击右上角下载到本地查看"
                : "大文件只读预览模式 · 如需编辑请先下载到本地"}
          </span>
        )}
      </div>
    </dialog>
  );
}
