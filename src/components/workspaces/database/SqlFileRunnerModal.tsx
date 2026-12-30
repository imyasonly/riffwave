import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  Loader2,
  Play,
  Sparkles,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { DbConnectionProfileDto } from "@/types/riffwave";
import { isDestructiveSqlClient } from "./engineMeta";
import { splitSqlStatements } from "./sqlUtils";

interface StatementOutcome {
  index: number;
  sql: string;
  ok: boolean;
  durationMs: number;
  message: string;
}

interface SqlFileRunnerModalProps {
  open: boolean;
  connection: DbConnectionProfileDto;
  database: string;
  onClose: () => void;
  onLoadIntoEditor: (sql: string, title?: string) => void;
  onSendErrorToAi: (sql: string, errMsg: string) => void;
  onFinished: () => void;
}

export function SqlFileRunnerModal({
  open,
  connection,
  database,
  onClose,
  onLoadIntoEditor,
  onSendErrorToAi,
  onFinished,
}: SqlFileRunnerModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [fileName, setFileName] = useState("");
  const [content, setContent] = useState("");
  const [continueOnError, setContinueOnError] = useState(false);
  const [confirmProd, setConfirmProd] = useState(false);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [outcomes, setOutcomes] = useState<StatementOutcome[]>([]);
  const [finished, setFinished] = useState(false);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      setFileName("");
      setContent("");
      setOutcomes([]);
      setProgress(0);
      setFinished(false);
      setConfirmProd(false);
      dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  const statements = useMemo(() => splitSqlStatements(content), [content]);
  const hasDestructive = useMemo(
    () => statements.some((s) => isDestructiveSqlClient(s.text)),
    [statements]
  );
  const needsProdGate =
    connection.environment === "production" && hasDestructive && !confirmProd;

  const handleFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      setFileName(file.name);
      setContent(typeof reader.result === "string" ? reader.result : "");
      setOutcomes([]);
      setProgress(0);
      setFinished(false);
      setConfirmProd(false);
    };
    reader.readAsText(file, "utf-8");
  };

  const handleExecute = async () => {
    if (statements.length === 0 || needsProdGate) return;
    setRunning(true);
    setFinished(false);
    setOutcomes([]);
    setProgress(0);

    const list: StatementOutcome[] = [];
    for (let i = 0; i < statements.length; i++) {
      const stmt = statements[i].text;
      const started = performance.now();
      try {
        const res = await riffwaveApi.dbExecuteQuery(connection.id, stmt, {
          database: database || connection.database || null,
          maxRows: 50,
        });
        list.push({
          index: i + 1,
          sql: stmt,
          ok: true,
          durationMs: Math.round(performance.now() - started),
          message:
            res.message ||
            (res.columns.length > 0
              ? tr(`返回 ${res.rows.length} 行`, `${res.rows.length} rows returned`)
              : tr(`影响 ${res.affectedRows ?? 0} 行`, `${res.affectedRows ?? 0} rows affected`)),
        });
      } catch (err) {
        list.push({
          index: i + 1,
          sql: stmt,
          ok: false,
          durationMs: Math.round(performance.now() - started),
          message: err instanceof Error ? err.message : String(err),
        });
        setOutcomes([...list]);
        setProgress(Math.round(((i + 1) / statements.length) * 100));
        if (!continueOnError) break;
        continue;
      }
      setOutcomes([...list]);
      setProgress(Math.round(((i + 1) / statements.length) * 100));
    }

    setRunning(false);
    setFinished(true);
    onFinished();
  };

  const okCount = outcomes.filter((o) => o.ok).length;
  const errCount = outcomes.filter((o) => !o.ok).length;

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        if (!running) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !running) onClose();
      }}
      className="rw-dialog w-[780px] max-w-[94vw] max-h-[84vh] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-default)",
        color: "var(--text-primary)",
      }}
    >
      <div className="flex flex-col max-h-[84vh]">
        <div
          className="px-4 py-3 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2">
            <FileCode2 className="w-4 h-4 text-[var(--accent-primary)]" />
            <span className="text-body-sm font-semibold">{tr("执行 .sql 脚本文件", "Run .sql Script File")}</span>
            <span className="text-caption font-mono-code text-[var(--text-muted)]">
              {connection.name} · {database || connection.database || "default"}
            </span>
          </div>
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            className="rw-btn rw-btn-ghost p-1"
            aria-label={tr("关闭脚本执行器", "Close script runner")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <input
              ref={fileInputRef}
              type="file"
              accept=".sql,.txt"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleFile(f);
              }}
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={running}
                onClick={() => fileInputRef.current?.click()}
                className="rw-btn py-1.5 px-3 text-footnote"
              >
                <Upload className="w-3.5 h-3.5" />
                {fileName ? tr(`更换文件：${fileName}`, `Change File: ${fileName}`) : tr("选择 .sql 文件", "Select .sql File")}
              </button>
              {statements.length > 0 && (
                <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
                  {tr(`共解析 ${statements.length} 条语句`, `${statements.length} statements parsed`)}
                </span>
              )}
            </div>
            <label className="flex items-center gap-1.5 text-caption cursor-pointer">
              <input
                type="checkbox"
                checked={continueOnError}
                disabled={running}
                onChange={(e) => setContinueOnError(e.target.checked)}
              />
              <span>{tr("遇错继续执行", "Continue on error")}</span>
            </label>
          </div>

          {needsProdGate && (
            <div
              className="rounded-[var(--radius-sm)] border p-3 flex items-center justify-between gap-3 flex-wrap"
              style={{ backgroundColor: "var(--status-warn-soft)", borderColor: "var(--status-warn)" }}
            >
              <span className="flex items-center gap-2 text-footnote text-[var(--text-primary)]">
                <AlertTriangle className="w-4 h-4 text-[var(--status-warn)] shrink-0" />
                {tr(
                  "生产环境脚本中包含高危变更语句（DELETE / DROP / TRUNCATE / UPDATE / ALTER）",
                  "Production script contains destructive statements (DELETE / DROP / TRUNCATE / UPDATE / ALTER)"
                )}
              </span>
              <button
                type="button"
                onClick={() => setConfirmProd(true)}
                className="rw-btn py-1 px-2.5 text-caption font-medium border"
                style={{
                  backgroundColor: "var(--status-warn-soft)",
                  borderColor: "var(--status-warn)",
                  color: "var(--status-warn)",
                }}
              >
                {tr("我已确认风险", "Acknowledge Risk")}
              </button>
            </div>
          )}

          {outcomes.length === 0 && statements.length > 0 && (
            <div
              className="rounded-[var(--radius-sm)] border divide-y max-h-[260px] overflow-y-auto rw-scroll"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              {statements.slice(0, 12).map((s, idx) => (
                <div key={idx} className="px-3 py-2 flex items-start gap-2 text-caption font-mono-code">
                  <span className="text-[var(--text-muted)] tabular-nums shrink-0">#{idx + 1}</span>
                  <span className="truncate text-[var(--text-primary)]">{s.text}</span>
                </div>
              ))}
              {statements.length > 12 && (
                <div className="px-3 py-1.5 text-micro text-[var(--text-muted)] text-center">
                  {tr(`…… 还有 ${statements.length - 12} 条语句`, `... ${statements.length - 12} more statements`)}
                </div>
              )}
            </div>
          )}

          {(running || finished || outcomes.length > 0) && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-caption font-mono-code tabular-nums">
                <span>
                  {tr(
                    `成功 ${okCount} · 失败 ${errCount} / 总计 ${statements.length}`,
                    `OK ${okCount} · Failed ${errCount} / Total ${statements.length}`
                  )}
                </span>
                <span>{progress}%</span>
              </div>
              <div className="h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "var(--bg-inset)" }}>
                <div
                  className="h-full transition-[width]"
                  style={{
                    width: `${progress}%`,
                    backgroundColor: errCount > 0 ? "var(--status-err)" : "var(--status-ok)",
                  }}
                />
              </div>

              <div
                className="rounded-[var(--radius-sm)] border divide-y max-h-[280px] overflow-y-auto rw-scroll"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                {outcomes.map((o) => (
                  <div key={o.index} className="px-3 py-2 space-y-1 text-caption">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 font-mono-code tabular-nums min-w-0">
                        {o.ok ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
                        ) : (
                          <XCircle className="w-3.5 h-3.5 text-[var(--status-err)] shrink-0" />
                        )}
                        <span className="font-semibold">#{o.index}</span>
                        <span className="truncate text-[var(--text-secondary)]">{o.sql}</span>
                      </span>
                      <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] shrink-0">
                        {o.durationMs} ms
                      </span>
                    </div>
                    <div
                      className="text-micro font-mono-code break-all pl-5"
                      style={{ color: o.ok ? "var(--text-muted)" : "var(--status-err)" }}
                    >
                      {o.message}
                    </div>
                    {!o.ok && (
                      <div className="flex items-center gap-1.5 pl-5 pt-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            onLoadIntoEditor(o.sql, `${fileName} #${o.index}`);
                            onClose();
                          }}
                          className="rw-btn py-0.5 px-2 text-micro"
                        >
                          {tr("载入编辑器", "Load in Editor")}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            onSendErrorToAi(o.sql, o.message);
                            onClose();
                          }}
                          className="rw-btn py-0.5 px-2 text-micro"
                        >
                          <Sparkles className="w-2.5 h-2.5 text-[var(--accent-primary)]" />
                          {tr("AI 排查", "Ask AI")}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div
          className="px-4 py-3 border-t flex items-center justify-end gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <button type="button" disabled={running} onClick={onClose} className="rw-btn py-1.5 px-3 text-footnote">
            {finished ? tr("关闭", "Close") : tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            disabled={running || statements.length === 0 || needsProdGate}
            onClick={() => void handleExecute()}
            className="rw-btn rw-btn-primary py-1.5 px-3.5 text-footnote"
          >
            {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            {tr(`执行脚本 (${statements.length})`, `Run Script (${statements.length})`)}
          </button>
        </div>
      </div>
    </dialog>
  );
}
