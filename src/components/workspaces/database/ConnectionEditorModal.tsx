import { useEffect, useRef, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Eye,
  EyeOff,
  FolderOpen,
  Link2,
  Loader2,
  Lock,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbConnectionTestResultDto,
  DbEngine,
  DbEnvironment,
  DbTlsMode,
  HostProfileDto,
} from "@/types/riffwave";
import { DB_ENGINES, getEngineMeta } from "./engineMeta";
import { buildConnectionUri, parseDbeaverConnectionsJson, parseMultiLineUris } from "./sqlUtils";

interface ConnectionEditorModalProps {
  open: boolean;
  editingConnection: DbConnectionProfileDto | null;
  initialEngine?: DbEngine;
  isTauri: boolean;
  onClose: () => void;
  onSave: (
    conn: DbConnectionProfileDto,
    opts?: { select?: boolean; silent?: boolean }
  ) => Promise<void>;
  onDelete: (connectionId: string) => Promise<void>;
}

export function ConnectionEditorModal({
  open,
  editingConnection,
  initialEngine = "postgres",
  isTauri,
  onClose,
  onSave,
  onDelete,
}: ConnectionEditorModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const draftIdRef = useRef("");

  const [engine, setEngine] = useState<DbEngine>(initialEngine);
  const [name, setName] = useState("");
  const [group, setGroup] = useState("");
  const [environment, setEnvironment] = useState<DbEnvironment>("local");
  const [host, setHost] = useState("127.0.0.1");
  const [port, setPort] = useState("5432");
  const [database, setDatabase] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [filePath, setFilePath] = useState("");
  const [authSource, setAuthSource] = useState("");
  const [tlsMode, setTlsMode] = useState<DbTlsMode>("disable");
  const [readOnly, setReadOnly] = useState(false);
  const [mcpAccess, setMcpAccess] = useState(true);
  const [sshHostId, setSshHostId] = useState("");
  const [notes, setNotes] = useState("");
  const [uriDraft, setUriDraft] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [opsHosts, setOpsHosts] = useState<HostProfileDto[]>([]);

  const [errorMsg, setErrorMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<DbConnectionTestResultDto | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [showBatchImport, setShowBatchImport] = useState(false);
  const [copiedUri, setCopiedUri] = useState(false);
  const [batchText, setBatchText] = useState("");
  const [batchPreview, setBatchPreview] = useState<Array<{ dto: DbConnectionProfileDto; checked: boolean }>>([]);
  const [importingBatch, setImportingBatch] = useState(false);

  const handleParseBatch = async () => {
    setErrorMsg("");
    const raw = batchText.trim();
    if (!raw) return;
    try {
      const results: DbConnectionProfileDto[] = [];
      if (raw.startsWith("{")) {
        const parsed = parseDbeaverConnectionsJson(raw);
        for (const p of parsed) {
          results.push({
            id: p.id || `db-imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: p.name || "导入连接",
            group: p.group || "DBeaver 导入",
            engine: p.engine || "postgres",
            environment: p.environment || "local",
            host: p.host ?? "127.0.0.1",
            port: p.port ?? 5432,
            database: p.database ?? null,
            filePath: p.filePath ?? null,
            username: p.username ?? null,
            password: null,
            hasPassword: false,
            hasUri: false,
            tlsMode: p.tlsMode || "disable",
            readOnly: false,
            mcpAccess: true,
            connectTimeoutSecs: 30,
            status: "unknown",
          });
        }
      } else {
        const uris = parseMultiLineUris(raw);
        for (const u of uris) {
          const parsed = await riffwaveApi.dbParseUri(u).catch(() => null);
          if (!parsed) continue;
          const engMeta = getEngineMeta(parsed.engine);
          results.push({
            id: `db-uri-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: `${engMeta.shortName} · ${parsed.database || parsed.host || "imported"}`,
            group: "URI 导入",
            engine: parsed.engine,
            environment: "local",
            host: parsed.host || "127.0.0.1",
            port: parsed.port || engMeta.defaultPort,
            database: parsed.database ?? null,
            filePath: parsed.filePath ?? null,
            username: parsed.username ?? null,
            password: parsed.password ?? null,
            hasPassword: Boolean(parsed.password),
            hasUri: false,
            authSource: parsed.authSource ?? null,
            tlsMode: parsed.tlsMode || "disable",
            readOnly: false,
            mcpAccess: true,
            connectTimeoutSecs: 30,
            status: "unknown",
          });
        }
      }
      if (results.length === 0) {
        setErrorMsg("未识别出可导入的数据库连接（支持 DBeaver data-sources.json 或每行一个 URI）");
        return;
      }
      setBatchPreview(results.map((dto) => ({ dto, checked: true })));
    } catch (err) {
      setErrorMsg(`解析批量导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleConfirmBatchImport = async () => {
    const selected = batchPreview.filter((x) => x.checked).map((x) => x.dto);
    if (selected.length === 0) return;
    setImportingBatch(true);
    try {
      for (let i = 0; i < selected.length; i++) {
        await onSave(selected[i], { select: i === selected.length - 1, silent: true });
      }
      setBatchText("");
      setBatchPreview([]);
      setShowBatchImport(false);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingBatch(false);
    }
  };

  const meta = getEngineMeta(engine);
  const isSqlite = engine === "sqlite";

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      draftIdRef.current = editingConnection?.id ?? `db-${Date.now()}`;
      if (editingConnection) {
        setEngine(editingConnection.engine);
        setName(editingConnection.name);
        setGroup(editingConnection.group ?? "");
        setEnvironment(editingConnection.environment ?? "local");
        setHost(editingConnection.host || "127.0.0.1");
        setPort(String(editingConnection.port || getEngineMeta(editingConnection.engine).defaultPort));
        setDatabase(editingConnection.database ?? "");
        setUsername(editingConnection.username ?? "");
        setPassword("");
        setFilePath(editingConnection.filePath ?? "");
        setAuthSource(editingConnection.authSource ?? "");
        setTlsMode(editingConnection.tlsMode ?? "disable");
        setReadOnly(Boolean(editingConnection.readOnly));
        setMcpAccess(editingConnection.mcpAccess !== false);
        setSshHostId(editingConnection.sshHostId ?? "");
        setNotes(editingConnection.notes ?? "");
        setShowAdvanced(Boolean(editingConnection.sshHostId || editingConnection.authSource || editingConnection.notes));
      } else {
        const initMeta = getEngineMeta(initialEngine);
        setEngine(initialEngine);
        setName("");
        setGroup("");
        setEnvironment("local");
        setHost(initMeta.placeholderHost || "127.0.0.1");
        setPort(initMeta.defaultPort ? String(initMeta.defaultPort) : "0");
        setDatabase(initMeta.placeholderDb);
        setUsername(initMeta.placeholderUser);
        setPassword("");
        setFilePath("");
        setAuthSource("");
        setTlsMode("disable");
        setReadOnly(false);
        setMcpAccess(true);
        setSshHostId("");
        setNotes("");
        setShowAdvanced(false);
      }
      setUriDraft("");
      setShowPassword(false);
      setErrorMsg("");
      setTestResult(null);
      setConfirmDelete(false);
      void riffwaveApi.opsListHosts().then(setOpsHosts).catch(() => setOpsHosts([]));
      if (!dialog.open) dialog.showModal();
      requestAnimationFrame(() => nameRef.current?.focus());
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, editingConnection, initialEngine]);

  const handleSelectEngine = (next: DbEngine) => {
    setEngine(next);
    const nextMeta = getEngineMeta(next);
    if (!editingConnection) {
      setPort(nextMeta.defaultPort ? String(nextMeta.defaultPort) : "0");
      setHost(nextMeta.placeholderHost || "127.0.0.1");
      setDatabase(nextMeta.placeholderDb);
      setUsername(nextMeta.placeholderUser);
    }
    setTestResult(null);
  };

  const handleParseUri = async () => {
    const raw = uriDraft.trim();
    if (!raw) return;
    setErrorMsg("");
    try {
      const parsed = await riffwaveApi.dbParseUri(raw);
      setEngine(parsed.engine);
      if (parsed.engine === "sqlite") {
        setFilePath(parsed.filePath || "");
      } else {
        setHost(parsed.host || "127.0.0.1");
        setPort(String(parsed.port || getEngineMeta(parsed.engine).defaultPort));
        if (parsed.database !== undefined && parsed.database !== null) setDatabase(parsed.database);
        if (parsed.username !== undefined && parsed.username !== null) setUsername(parsed.username);
        if (parsed.password !== undefined && parsed.password !== null) setPassword(parsed.password);
        if (parsed.authSource) setAuthSource(parsed.authSource);
        setTlsMode(parsed.tlsMode);
      }
      if (!name.trim()) {
        setName(
          parsed.engine === "sqlite"
            ? parsed.filePath?.split(/[\\/]/).pop() || "SQLite Local"
            : `${getEngineMeta(parsed.engine).shortName} · ${parsed.host}`
        );
      }
      setUriDraft("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickSqliteFile = async () => {
    if (!isTauri) return;
    const selected = await openFileDialog({
      multiple: false,
      directory: false,
      title: "选择 SQLite 数据库文件",
      filters: [{ name: "SQLite", extensions: ["db", "sqlite", "sqlite3", "db3"] }],
    });
    if (typeof selected === "string") {
      setFilePath(selected);
      if (!name.trim()) {
        setName(selected.split(/[\\/]/).pop() || "SQLite DB");
      }
    }
  };

  const buildDto = (): DbConnectionProfileDto | string => {
    const trimmedName = name.trim();
    if (!trimmedName) return "请填写连接名称。";
    if (isSqlite) {
      if (!filePath.trim()) return "请填写或选择 SQLite 数据库文件路径（或输入 :memory:）。";
    } else {
      if (!host.trim()) return "请填写数据库主机地址或域名。";
      const p = Number.parseInt(port, 10);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return "端口号需为 1 – 65535 之间的整数。";
    }

    return {
      id: editingConnection?.id ?? (draftIdRef.current || `db-${Date.now()}`),
      name: trimmedName,
      group: group.trim(),
      engine,
      environment,
      host: isSqlite ? "" : host.trim(),
      port: isSqlite ? 0 : Number.parseInt(port, 10),
      database: isSqlite ? "main" : database.trim() || undefined,
      username: isSqlite ? undefined : username.trim() || undefined,
      password: isSqlite ? undefined : password || undefined,
      hasPassword: editingConnection?.hasPassword || Boolean(password),
      filePath: isSqlite ? filePath.trim() : undefined,
      authSource: engine === "mongodb" ? authSource.trim() || undefined : undefined,
      tlsMode,
      readOnly,
      mcpAccess,
      sshHostId: !isSqlite && sshHostId ? sshHostId : undefined,
      connectTimeoutSecs: editingConnection?.connectTimeoutSecs ?? 30,
      notes: notes.trim() || undefined,
      status: editingConnection?.status ?? "untested",
    };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    const dto = buildDto();
    if (typeof dto === "string") {
      setErrorMsg(dto);
      return;
    }
    setSaving(true);
    try {
      await onSave(dto, { select: true, silent: false });
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setErrorMsg("");
    const dto = buildDto();
    if (typeof dto === "string") {
      setErrorMsg(dto);
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      // Test draft directly in memory without creating ghost saved connections on Cancel
      const res = await riffwaveApi.dbTestConnectionDraft(dto);
      setTestResult(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!editingConnection) return;
    setDeleting(true);
    try {
      await onDelete(editingConnection.id);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[640px] max-w-[94vw] max-h-[88vh]"
      aria-labelledby="db-conn-editor-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div
        className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-8 h-8 rounded-[var(--radius-sm)] border flex items-center justify-center shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
          >
            <Database className="w-4 h-4 text-[var(--accent-primary)]" />
          </div>
          <div className="min-w-0">
            <h1 id="db-conn-editor-title" className="text-body font-semibold text-[var(--text-primary)] m-0">
              {editingConnection ? "编辑数据库连接" : "添加数据库连接"}
            </h1>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              纯 Rust 驱动直连 · 凭据 AES-256-GCM 加密落盘 · 支持复用 Ops SSH 隧道
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label="关闭数据库连接弹窗"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col min-h-0 flex-1">
        <div className="p-5 space-y-4 overflow-y-auto rw-scroll flex-1 min-h-0">
          {errorMsg && (
            <div
              className="rounded-[var(--radius-sm)] border px-3 py-2 text-footnote"
              style={{
                backgroundColor: "var(--status-err-soft)",
                borderColor: "var(--status-err)",
                color: "var(--status-err)",
              }}
            >
              {errorMsg}
            </div>
          )}

          {testResult && (
            <div
              className="rounded-[var(--radius-sm)] border px-3.5 py-2.5 text-footnote space-y-1"
              style={{
                backgroundColor: testResult.ok ? "var(--status-ok-soft)" : "var(--status-err-soft)",
                borderColor: testResult.ok ? "var(--status-ok)" : "var(--status-err)",
                color: testResult.ok ? "var(--status-ok)" : "var(--status-err)",
              }}
            >
              <div className="flex items-center gap-2 font-medium">
                {testResult.ok ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                ) : (
                  <XCircle className="w-4 h-4 shrink-0" />
                )}
                <span>
                  {testResult.ok
                    ? `连接成功（${testResult.latencyMs} ms）`
                    : testResult.error || "连接测试失败"}
                </span>
              </div>
              {testResult.serverVersion && (
                <div className="font-mono-code text-caption text-[var(--text-secondary)] pl-6">
                  {testResult.serverVersion}
                  {testResult.currentDatabase ? ` · ${testResult.currentDatabase}` : ""}
                </div>
              )}
            </div>
          )}

          {/* URI Quick Import */}
          <div
            className="rounded-[var(--radius-sm)] border p-2.5 flex items-center gap-2"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            <Link2 className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            <input
              type="text"
              value={uriDraft}
              onChange={(e) => setUriDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  void handleParseUri();
                }
              }}
              placeholder="粘贴连接 URI 按回车填充，例如 postgres://user:pass@host:5432/db"
              className="flex-1 bg-transparent border-0 text-footnote font-mono-code text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] min-w-0"
            />
            <button
              type="button"
              onClick={() => void handleParseUri()}
              className="rw-btn py-1 px-2.5 text-caption shrink-0"
            >
              解析填充
            </button>
            {editingConnection && (
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(buildConnectionUri(editingConnection));
                  setCopiedUri(true);
                  window.setTimeout(() => setCopiedUri(false), 1500);
                }}
                className="rw-btn py-1 px-2 text-caption shrink-0"
                title="复制脱敏连接 URI"
              >
                {copiedUri ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                {copiedUri ? "已复制" : "复制 URI"}
              </button>
            )}
          </div>

          {!editingConnection && (
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => setShowBatchImport((v) => !v)}
                className="inline-flex items-center gap-1 text-caption text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                {showBatchImport ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                从 DBeaver JSON / 多行 URI 批量导入
              </button>
              {showBatchImport && (
                <div
                  className="rounded-[var(--radius-sm)] border p-3 space-y-2"
                  style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                >
                  <textarea
                    value={batchText}
                    onChange={(e) => setBatchText(e.target.value)}
                    placeholder={"粘贴 DBeaver data-sources.json 内容，或每行一个连接 URI：\npostgres://user:pass@localhost:5432/app\nmysql://root:pass@localhost:3306/shop"}
                    className="rw-input w-full min-h-[84px] p-2 font-mono-code text-caption"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-micro text-[var(--text-muted)]">
                      支持 Postgres / MySQL / MariaDB / SQLite / MSSQL / ClickHouse / Redis / MongoDB
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleParseBatch()}
                      className="rw-btn py-1 px-2.5 text-caption shrink-0"
                    >
                      解析预览
                    </button>
                  </div>
                  {batchPreview.length > 0 && (
                    <div className="space-y-1.5 pt-1 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                      <div className="max-h-[140px] overflow-y-auto rw-scroll space-y-1">
                        {batchPreview.map((item, idx) => (
                          <label
                            key={item.dto.id}
                            className="flex items-center justify-between gap-2 px-2 py-1 rounded hover:bg-[var(--bg-hover)] text-caption cursor-pointer"
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={item.checked}
                                onChange={(e) =>
                                  setBatchPreview((prev) =>
                                    prev.map((x, i) => (i === idx ? { ...x, checked: e.target.checked } : x))
                                  )
                                }
                              />
                              <span className="font-medium truncate">{item.dto.name}</span>
                            </span>
                            <span className="font-mono-code text-micro text-[var(--text-muted)] shrink-0">
                              {getEngineMeta(item.dto.engine).shortName} · {item.dto.host || item.dto.filePath}
                            </span>
                          </label>
                        ))}
                      </div>
                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={importingBatch || !batchPreview.some((x) => x.checked)}
                          onClick={() => void handleConfirmBatchImport()}
                          className="rw-btn rw-btn-primary py-1 px-3 text-caption"
                        >
                          {importingBatch ? "导入中..." : `导入选中 (${batchPreview.filter((x) => x.checked).length})`}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Engine Selector Grid */}
          <div className="space-y-1.5">
            <span className="text-footnote font-medium text-[var(--text-secondary)] block">
              数据库引擎
            </span>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {DB_ENGINES.map((item) => {
                const active = item.id === engine;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectEngine(item.id)}
                    className="rounded-[var(--radius-sm)] border px-2.5 py-2 text-left transition-colors cursor-pointer"
                    style={{
                      backgroundColor: active ? "var(--bg-selected)" : "var(--bg-elevated)",
                      borderColor: active ? "var(--accent-primary)" : "var(--border-subtle)",
                    }}
                  >
                    <div
                      className="text-footnote font-semibold truncate"
                      style={{ color: active ? "var(--accent-primary)" : "var(--text-primary)" }}
                    >
                      {item.name}
                    </div>
                    <div className="text-micro text-[var(--text-muted)] truncate">
                      {item.defaultPort ? `:${item.defaultPort}` : "本地文件"}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Name / Group / Environment */}
          <div className="grid grid-cols-1 sm:grid-cols-[1.4fr_1fr_0.95fr] gap-3">
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                连接名称 <span className="text-[var(--status-err)]">*</span>
              </span>
              <input
                ref={nameRef}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={`例如：${meta.shortName} 本地库`}
                className="rw-input w-full"
              />
            </label>
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">分组</span>
              <input
                type="text"
                value={group}
                onChange={(e) => setGroup(e.target.value)}
                placeholder="业务 / 测试"
                className="rw-input w-full"
              />
            </label>
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">环境标识</span>
              <select
                value={environment}
                onChange={(e) => setEnvironment(e.target.value as DbEnvironment)}
                className="rw-input w-full"
              >
                <option value="local">LOCAL · 本地</option>
                <option value="dev">DEV · 开发</option>
                <option value="staging">STG · 预发</option>
                <option value="production">PROD · 生产</option>
              </select>
            </label>
          </div>

          {/* Engine-specific connection fields */}
          {isSqlite ? (
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                SQLite 文件路径 <span className="text-[var(--status-err)]">*</span>
              </span>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={filePath}
                  onChange={(e) => setFilePath(e.target.value)}
                  placeholder="D:\data\app.sqlite 或 :memory:"
                  className="rw-input flex-1 font-mono-code"
                />
                {isTauri && (
                  <button
                    type="button"
                    onClick={() => void handlePickSqliteFile()}
                    className="rw-btn px-3 shrink-0"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    选择文件
                  </button>
                )}
              </div>
            </label>
          ) : (
            <>
              <div className="grid grid-cols-[1fr_104px_1fr] gap-3">
                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                    主机地址 <span className="text-[var(--status-err)]">*</span>
                  </span>
                  <input
                    type="text"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="127.0.0.1"
                    className="rw-input w-full font-mono-code"
                  />
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] block">端口</span>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    className="rw-input w-full font-mono-code tabular-nums"
                  />
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                    {engine === "redis" ? "DB 索引 (0-15)" : "默认数据库"}
                  </span>
                  <input
                    type="text"
                    value={database}
                    onChange={(e) => setDatabase(e.target.value)}
                    placeholder={meta.placeholderDb}
                    className="rw-input w-full font-mono-code"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_140px] gap-3">
                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                    用户名
                  </span>
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={meta.placeholderUser || "可选"}
                    className="rw-input w-full font-mono-code"
                  />
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                    密码 {editingConnection?.hasPassword && <span className="text-micro text-[var(--text-muted)]">（留空保持不变）</span>}
                  </span>
                  <div className="relative">
                    <input
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={editingConnection?.hasPassword ? "已加密保存" : "可选"}
                      className="rw-input w-full pr-8 font-mono-code"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                      aria-label={showPassword ? "隐藏密码" : "显示密码"}
                    >
                      {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] block">TLS 模式</span>
                  <select
                    value={tlsMode}
                    onChange={(e) => setTlsMode(e.target.value as DbTlsMode)}
                    className="rw-input w-full"
                  >
                    <option value="disable">Disable</option>
                    <option value="prefer">Prefer</option>
                    <option value="require">Require</option>
                    <option value="verify_ca">Verify CA</option>
                    <option value="verify_full">Verify Full</option>
                  </select>
                </label>
              </div>
            </>
          )}

          {/* Safety Switches */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label
              className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border px-3 py-2 cursor-pointer"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <span className="min-w-0">
                <span className="text-footnote font-medium text-[var(--text-primary)] flex items-center gap-1.5">
                  <Lock className="w-3 h-3 text-[var(--status-warn)]" />
                  只读保护锁
                </span>
                <span className="text-micro text-[var(--text-muted)] block">阻止写入、修改与删表</span>
              </span>
              <input
                type="checkbox"
                className="rw-switch"
                checked={readOnly}
                onChange={(e) => setReadOnly(e.target.checked)}
                {...({ switch: "" } as Record<string, string>)}
              />
            </label>
            <label
              className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border px-3 py-2 cursor-pointer"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <span className="min-w-0">
                <span className="text-footnote font-medium text-[var(--text-primary)] block">
                  允许 DB MCP 访问
                </span>
                <span className="text-micro text-[var(--text-muted)] block">对 AI Studio 与外部 Agent 可见</span>
              </span>
              <input
                type="checkbox"
                className="rw-switch"
                checked={mcpAccess}
                onChange={(e) => setMcpAccess(e.target.checked)}
                {...({ switch: "" } as Record<string, string>)}
              />
            </label>
          </div>

          {environment === "production" && !readOnly && (
            <div
              className="rounded-[var(--radius-sm)] border px-3 py-2 text-caption flex items-center justify-between gap-2 flex-wrap"
              style={{
                backgroundColor: "var(--status-warn-soft)",
                borderColor: "var(--status-warn)",
                color: "var(--status-warn)",
              }}
            >
              <span>
                提示：生产环境未开启只读保护锁。执行 DROP / TRUNCATE / 无 WHERE 更新或删除时仍会触发二次确认。
              </span>
              <button
                type="button"
                onClick={() => setReadOnly(true)}
                className="rw-btn py-0.5 px-2 text-micro shrink-0"
              >
                <Lock className="w-2.5 h-2.5" />
                立即开启只读锁
              </button>
            </div>
          )}

          {/* Advanced: SSH Tunnel & Auth Source & Notes */}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="inline-flex items-center gap-1 text-footnote text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {showAdvanced ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              高级选项（SSH 隧道、Auth Source 与备注）
            </button>

            {showAdvanced && (
              <div
                className="rounded-[var(--radius-sm)] border p-3 space-y-3"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                {!isSqlite && (
                  <label className="space-y-1.5 block">
                    <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                      复用 Ops SSH 隧道（跳板直连内网库）
                    </span>
                    <select
                      value={sshHostId}
                      onChange={(e) => setSshHostId(e.target.value)}
                      className="rw-input w-full"
                    >
                      <option value="">直连（不启用 SSH 隧道）</option>
                      {opsHosts.map((h) => (
                        <option key={h.id} value={h.id}>
                          {h.name} ({h.username}@{h.host}:{h.port})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {engine === "mongodb" && (
                  <label className="space-y-1.5 block">
                    <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                      MongoDB Auth Source
                    </span>
                    <input
                      type="text"
                      value={authSource}
                      onChange={(e) => setAuthSource(e.target.value)}
                      placeholder="admin"
                      className="rw-input w-full font-mono-code"
                    />
                  </label>
                )}

                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] block">备注</span>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="可选说明"
                    className="rw-input w-full"
                  />
                </label>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div
          className="px-5 py-3 border-t flex items-center justify-between gap-2.5 flex-wrap shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2">
            {editingConnection && (
              confirmDelete ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => void handleConfirmDelete()}
                    className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
                  >
                    {deleting ? "删除中..." : "确认删除"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rw-btn py-1 px-2 text-footnote"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="rw-btn rw-btn-ghost text-[var(--status-err)] py-1 px-2 text-footnote"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  删除
                </button>
              )
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={testing || saving}
              onClick={() => void handleTest()}
              className="rw-btn py-1.5 px-3 text-footnote"
            >
              {testing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              测试连接
            </button>
            <button type="button" onClick={onClose} className="rw-btn py-1.5 px-3 text-footnote">
              取消
            </button>
            <button
              type="submit"
              disabled={saving || testing}
              className="rw-btn rw-btn-primary py-1.5 px-4 text-footnote"
            >
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              保存连接
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
