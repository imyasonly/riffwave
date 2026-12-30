import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  List,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  RedisKeyDetailDto,
  RedisKeySummaryDto,
  RedisScanResultDto,
} from "@/types/riffwave";
import { formatTtlShort } from "./sqlUtils";

interface RedisBrowserViewProps {
  connection: DbConnectionProfileDto;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

const KEY_TYPES = ["all", "string", "hash", "list", "set", "zset", "stream"] as const;
const TTL_PRESETS = [
  { label: "永久", labelEn: "No expiry", value: -1 },
  { label: "60s", labelEn: "60s", value: 60 },
  { label: "5m", labelEn: "5m", value: 300 },
  { label: "1h", labelEn: "1h", value: 3600 },
  { label: "24h", labelEn: "24h", value: 86400 },
];
const QUICK_CMDS = ["PING", "DBSIZE", "INFO memory", "INFO clients"];

interface TreeGroup {
  prefix: string;
  keys: RedisKeySummaryDto[];
}

export function RedisBrowserView({ connection, onNotify }: RedisBrowserViewProps) {
  const { tr } = useI18n();
  const [dbIndex, setDbIndex] = useState(0);
  const [pattern, setPattern] = useState("*");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [listMode, setListMode] = useState<"flat" | "tree">("tree");
  const [expandedPrefixes, setExpandedPrefixes] = useState<Record<string, boolean>>({});

  const [scanRes, setScanRes] = useState<RedisScanResultDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedKey, setSelectedKey] = useState<RedisKeyDetailDto | null>(null);
  const [rawMode, setRawMode] = useState(false);
  const [editorVal, setEditorVal] = useState("");
  const [hashRows, setHashRows] = useState<Array<{ field: string; value: string }>>([]);
  const [listRows, setListRows] = useState<string[]>([]);
  const [zsetRows, setZsetRows] = useState<Array<{ member: string; score: string }>>([]);
  const [ttlDraft, setTtlDraft] = useState("-1");
  const [saving, setSaving] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);

  // Add new key state
  const [showAddKey, setShowAddKey] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyType, setNewKeyType] = useState<"string" | "hash" | "list" | "set" | "zset">("string");
  const [newKeyVal, setNewKeyVal] = useState("");
  const [newKeyTtl, setNewKeyTtl] = useState("-1");

  // CLI state with history
  const [cmdDraft, setCmdDraft] = useState("");
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [cmdHistIdx, setCmdHistIdx] = useState(-1);
  const [cmdOutput, setCmdOutput] = useState<string | null>(null);
  const scanSeqRef = useRef(0);
  const keySeqRef = useRef(0);

  // Reset state & invalidate in-flight requests when switching Redis connections
  useEffect(() => {
    scanSeqRef.current += 1;
    keySeqRef.current += 1;
    setDbIndex(0);
    setScanRes(null);
    setSelectedKey(null);
    setCmdOutput(null);
    setConfirmDel(false);
    setShowAddKey(false);
  }, [connection.id]);

  const scan = useCallback(
    async (cursor = "0", append = false) => {
      const seq = ++scanSeqRef.current;
      setLoading(true);
      try {
        const res = await riffwaveApi.dbRedisScanKeys(connection.id, dbIndex, pattern || "*", cursor, 150);
        if (seq !== scanSeqRef.current) return;
        setScanRes((prev) =>
          append && prev ? { ...res, keys: [...prev.keys, ...res.keys] } : res
        );
      } catch (err) {
        if (seq !== scanSeqRef.current) return;
        onNotify("error", tr("Redis SCAN 失败", "Redis SCAN failed"), err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === scanSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [connection.id, dbIndex, onNotify, pattern, tr]
  );

  useEffect(() => {
    void scan("0", false);
  }, [scan]);

  const hydrateDetailEditors = (detail: RedisKeyDetailDto) => {
    setSelectedKey(detail);
    setTtlDraft(String(detail.ttl));
    setEditorVal(
      typeof detail.value === "string" ? detail.value : JSON.stringify(detail.value, null, 2)
    );
    if (detail.keyType === "hash" && detail.value && typeof detail.value === "object" && !Array.isArray(detail.value)) {
      setHashRows(
        Object.entries(detail.value as Record<string, unknown>).map(([field, v]) => ({
          field,
          value: typeof v === "string" ? v : JSON.stringify(v),
        }))
      );
      setRawMode(false);
    } else if ((detail.keyType === "list" || detail.keyType === "set") && Array.isArray(detail.value)) {
      setListRows(detail.value.map((v) => (typeof v === "string" ? v : JSON.stringify(v))));
      setRawMode(false);
    } else if (detail.keyType === "zset" && Array.isArray(detail.value)) {
      setZsetRows(
        (detail.value as Array<{ member?: unknown; score?: unknown }>).map((item) => ({
          member: String(item.member ?? ""),
          score: String(item.score ?? 0),
        }))
      );
      setRawMode(false);
    } else {
      setRawMode(detail.keyType !== "string");
    }
  };

  const openKey = async (key: string) => {
    const seq = ++keySeqRef.current;
    setConfirmDel(false);
    try {
      const detail = await riffwaveApi.dbRedisGetKey(connection.id, dbIndex, key);
      if (seq !== keySeqRef.current) return;
      hydrateDetailEditors(detail);
    } catch (err) {
      if (seq !== keySeqRef.current) return;
      onNotify("error", tr("读取 Key 详情失败", "Failed to load key details"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveKey = async () => {
    if (!selectedKey) return;
    setSaving(true);
    try {
      let valueToSave: unknown;
      if (rawMode || selectedKey.keyType === "string") {
        valueToSave = selectedKey.keyType === "string" ? editorVal : JSON.parse(editorVal);
      } else if (selectedKey.keyType === "hash") {
        const obj: Record<string, string> = {};
        for (const row of hashRows) {
          if (row.field.trim()) obj[row.field] = row.value;
        }
        valueToSave = obj;
      } else if (selectedKey.keyType === "list" || selectedKey.keyType === "set") {
        valueToSave = listRows;
      } else if (selectedKey.keyType === "zset") {
        valueToSave = zsetRows
          .filter((r) => r.member.trim())
          .map((r) => ({ member: r.member, score: Number(r.score) || 0 }));
      } else {
        valueToSave = JSON.parse(editorVal);
      }
      const ttlNum = Number.parseInt(ttlDraft, 10);
      await riffwaveApi.dbRedisSetKey(connection.id, {
        dbIndex,
        key: selectedKey.key,
        keyType: selectedKey.keyType as "string" | "hash" | "list" | "set" | "zset",
        value: valueToSave,
        ttl: Number.isFinite(ttlNum) && ttlNum > 0 ? ttlNum : null,
      });
      onNotify("success", tr(`已保存 Redis Key: ${selectedKey.key}`, `Saved Redis key: ${selectedKey.key}`));
      await openKey(selectedKey.key);
    } catch (err) {
      onNotify("error", tr("保存 Redis Key 失败", "Failed to save Redis key"), err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const k = newKeyName.trim();
    if (!k) return;
    try {
      const value =
        newKeyType === "string"
          ? newKeyVal
          : JSON.parse(
              newKeyVal.trim() ||
                (newKeyType === "hash" ? "{}" : "[]")
            );
      const ttlNum = Number.parseInt(newKeyTtl, 10);
      await riffwaveApi.dbRedisSetKey(connection.id, {
        dbIndex,
        key: k,
        keyType: newKeyType,
        value,
        ttl: Number.isFinite(ttlNum) && ttlNum > 0 ? ttlNum : null,
      });
      setShowAddKey(false);
      setNewKeyName("");
      setNewKeyVal("");
      setNewKeyTtl("-1");
      onNotify("success", tr(`已创建 Key：${k}`, `Created key: ${k}`));
      await scan("0", false);
      await openKey(k);
    } catch (err) {
      onNotify("error", tr("创建 Key 失败", "Failed to create key"), err instanceof Error ? err.message : String(err));
    }
  };

  const executeCli = async (command: string) => {
    const trimmed = command.trim();
    if (!trimmed) return;
    setCmdHistory((prev) => [trimmed, ...prev.filter((c) => c !== trimmed)].slice(0, 40));
    setCmdHistIdx(-1);
    setCmdDraft("");
    try {
      const res = await riffwaveApi.dbRedisExec(connection.id, dbIndex, trimmed);
      setCmdOutput(typeof res === "string" ? res : JSON.stringify(res, null, 2));
    } catch (err) {
      setCmdOutput(`ERR: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const filteredKeys = useMemo(() => {
    const all = scanRes?.keys ?? [];
    if (typeFilter === "all") return all;
    return all.filter((k) => k.keyType === typeFilter);
  }, [scanRes?.keys, typeFilter]);

  const treeGroups = useMemo<TreeGroup[]>(() => {
    const map = new Map<string, RedisKeySummaryDto[]>();
    for (const k of filteredKeys) {
      const sep = k.key.indexOf(":");
      const prefix = sep > 0 ? k.key.slice(0, sep) : tr("(根级)", "(root)");
      const arr = map.get(prefix) ?? [];
      arr.push(k);
      map.set(prefix, arr);
    }
    return Array.from(map.entries())
      .map(([prefix, keys]) => ({ prefix, keys }))
      .sort((a, b) => b.keys.length - a.keys.length || a.prefix.localeCompare(b.prefix));
  }, [filteredKeys, tr]);

  const isStringJson = useMemo(() => {
    if (selectedKey?.keyType !== "string") return false;
    const t = editorVal.trim();
    if (!t.startsWith("{") && !t.startsWith("[")) return false;
    try {
      JSON.parse(t);
      return true;
    } catch {
      return false;
    }
  }, [editorVal, selectedKey?.keyType]);

  const renderKeyRow = (k: RedisKeySummaryDto) => {
    const active = selectedKey?.key === k.key;
    return (
      <button
        key={k.key}
        type="button"
        onClick={() => void openKey(k.key)}
        className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] border hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-between gap-2"
        style={{
          backgroundColor: active ? "var(--bg-selected)" : "transparent",
          borderColor: active ? "var(--border-default)" : "transparent",
        }}
      >
        <span className="font-mono-code text-caption text-[var(--text-primary)] truncate">{k.key}</span>
        <span className="flex items-center gap-1 shrink-0">
          <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
            {formatTtlShort(k.ttl)}
          </span>
          <span
            className="rw-badge text-micro font-mono-code uppercase"
            style={{ backgroundColor: "var(--bg-inset)", color: "var(--accent-cyan)" }}
          >
            {k.keyType}
          </span>
        </span>
      </button>
    );
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Toolbar */}
      <div
        className="px-3.5 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 flex-wrap flex-1 min-w-0">
          <select
            value={dbIndex}
            onChange={(e) => setDbIndex(Number(e.target.value))}
            className="rw-input py-1 px-2 text-caption font-mono-code"
          >
            {Array.from({ length: 16 }, (_, i) => (
              <option key={i} value={i}>
                db{i}
              </option>
            ))}
          </select>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void scan("0", false);
            }}
            className="flex items-center gap-1.5 flex-1 min-w-[200px] max-w-[340px]"
          >
            <input
              type="text"
              value={pattern}
              onChange={(e) => setPattern(e.target.value)}
              placeholder={tr("MATCH 模式，如 user:*", "MATCH pattern, e.g., user:*")}
              className="rw-input flex-1 py-1 px-2 text-caption font-mono-code"
            />
            <button type="submit" disabled={loading} className="rw-btn py-1 px-2.5 text-caption">
              <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
              SCAN
            </button>
          </form>
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="rw-input py-1 px-2 text-caption font-mono-code"
            aria-label={tr("按类型过滤", "Filter by key type")}
          >
            {KEY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t === "all" ? tr("全部类型", "All Types") : t.toUpperCase()}
              </option>
            ))}
          </select>
          {typeof scanRes?.totalDbKeys === "number" && (
            <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
              {tr(`已加载 ${filteredKeys.length} / 共 ${scanRes.totalDbKeys} 个 Key`, `Loaded ${filteredKeys.length} / ${scanRes.totalDbKeys} keys`)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <div
            className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--radius-xs)] border"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={() => setListMode("tree")}
              className="px-2 py-0.5 rounded-[var(--radius-xs)] text-micro inline-flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor: listMode === "tree" ? "var(--bg-selected)" : "transparent",
                color: listMode === "tree" ? "var(--text-primary)" : "var(--text-muted)",
              }}
            >
              <Folder className="w-3 h-3" />
              {tr("前缀树", "Tree")}
            </button>
            <button
              type="button"
              onClick={() => setListMode("flat")}
              className="px-2 py-0.5 rounded-[var(--radius-xs)] text-micro inline-flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor: listMode === "flat" ? "var(--bg-selected)" : "transparent",
                color: listMode === "flat" ? "var(--text-primary)" : "var(--text-muted)",
              }}
            >
              <List className="w-3 h-3" />
              {tr("列表", "List")}
            </button>
          </div>
          {!connection.readOnly && (
            <button
              type="button"
              onClick={() => setShowAddKey((v) => !v)}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
            >
              <Plus className="w-3 h-3" />
              {tr("新增 Key", "New Key")}
            </button>
          )}
        </div>
      </div>

      {/* Inline Add New Key Form */}
      {showAddKey && !connection.readOnly && (
        <form
          onSubmit={(e) => void handleCreateKey(e)}
          className="px-3.5 py-2.5 border-b flex items-center gap-2 flex-wrap shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <input
            type="text"
            value={newKeyName}
            onChange={(e) => setNewKeyName(e.target.value)}
            placeholder={tr("Key 名称，如 user:1001", "Key name, e.g., user:1001")}
            className="rw-input py-1 px-2 text-caption font-mono-code w-[200px]"
          />
          <select
            value={newKeyType}
            onChange={(e) => setNewKeyType(e.target.value as typeof newKeyType)}
            className="rw-input py-1 px-2 text-caption font-mono-code"
          >
            <option value="string">STRING</option>
            <option value="hash">HASH (JSON)</option>
            <option value="list">{tr("LIST (JSON 数组)", "LIST (JSON array)")}</option>
            <option value="set">{tr("SET (JSON 数组)", "SET (JSON array)")}</option>
            <option value="zset">{tr("ZSET (JSON 数组)", "ZSET (JSON array)")}</option>
          </select>
          <input
            type="text"
            value={newKeyVal}
            onChange={(e) => setNewKeyVal(e.target.value)}
            placeholder={newKeyType === "string" ? tr("字符串值", "String value") : newKeyType === "hash" ? '{"k":"v"}' : '["a","b"]'}
            className="rw-input py-1 px-2 text-caption font-mono-code flex-1 min-w-[160px]"
          />
          <input
            type="number"
            value={newKeyTtl}
            onChange={(e) => setNewKeyTtl(e.target.value)}
            className="rw-input py-1 px-2 text-caption font-mono-code w-[84px]"
            title={tr("TTL 秒（-1 永久）", "TTL in seconds (-1 for no expiry)")}
          />
          <button type="submit" className="rw-btn rw-btn-primary py-1 px-3 text-caption">
            {tr("创建", "Create")}
          </button>
          <button type="button" onClick={() => setShowAddKey(false)} className="rw-btn py-1 px-2 text-caption">
            {tr("取消", "Cancel")}
          </button>
        </form>
      )}

      {/* Main Split */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <div
          className="w-[320px] border-r overflow-y-auto rw-scroll p-2 space-y-1 shrink-0"
          style={{ borderColor: "var(--border-subtle)", overscrollBehavior: "contain" }}
        >
          {filteredKeys.length === 0 ? (
            <div className="py-10 text-center text-caption text-[var(--text-muted)]">
              {loading ? tr("正在扫描 Keys...", "Scanning keys...") : tr("暂无匹配的 Key", "No matching keys")}
            </div>
          ) : listMode === "flat" ? (
            filteredKeys.map(renderKeyRow)
          ) : (
            treeGroups.map((g) => {
              const isOpen = expandedPrefixes[g.prefix] !== false;
              return (
                <div key={g.prefix} className="space-y-0.5">
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedPrefixes((prev) => ({ ...prev, [g.prefix]: !isOpen }))
                    }
                    className="w-full px-1.5 py-1 rounded flex items-center justify-between text-caption hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    <span className="flex items-center gap-1 font-mono-code font-medium text-[var(--text-secondary)] truncate">
                      {isOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                      <Folder className="w-3 h-3 text-[var(--accent-primary)]" />
                      <span className="truncate">{g.prefix}</span>
                    </span>
                    <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
                      {g.keys.length}
                    </span>
                  </button>
                  {isOpen && <div className="pl-3 space-y-0.5">{g.keys.map(renderKeyRow)}</div>}
                </div>
              );
            })
          )}
          {scanRes && !scanRes.finished && (
            <button
              type="button"
              onClick={() => void scan(scanRes.cursor, true)}
              className="rw-btn w-full justify-center py-1 text-caption mt-2"
            >
              {tr("继续加载更多", "Load More")}
            </button>
          )}
        </div>

        {/* Detail Editor + CLI */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 space-y-3" style={{ overscrollBehavior: "contain" }}>
            {!selectedKey ? (
              <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
                {tr("选择左侧 Key 查看或编辑内容", "Select a key on the left to inspect or edit")}
              </div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-2 flex-wrap">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono-code text-body-sm font-semibold text-[var(--text-primary)] truncate selectable">
                        {selectedKey.key}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(selectedKey.key);
                          setCopiedKey(true);
                          window.setTimeout(() => setCopiedKey(false), 1200);
                        }}
                        className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                        title={tr("复制 Key 名称", "Copy key name")}
                      >
                        {copiedKey ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                      </button>
                    </div>
                    <div className="text-micro font-mono-code text-[var(--text-muted)]">
                      type={selectedKey.keyType} · encoding={selectedKey.encoding || "—"}
                      {selectedKey.memoryBytes ? ` · ${selectedKey.memoryBytes} B` : ""}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    <input
                      type="number"
                      value={ttlDraft}
                      onChange={(e) => setTtlDraft(e.target.value)}
                      className="rw-input w-[84px] py-1 px-2 text-caption font-mono-code tabular-nums"
                      title={tr("TTL 秒（-1 永不过期）", "TTL in seconds (-1 = no expiry)")}
                    />
                    {selectedKey.keyType !== "string" && (
                      <button
                        type="button"
                        onClick={() => setRawMode((v) => !v)}
                        className="rw-btn py-1 px-2 text-micro"
                      >
                        <Braces className="w-3 h-3" />
                        {rawMode ? tr("结构视图", "Structured") : "Raw JSON"}
                      </button>
                    )}
                    {!connection.readOnly && (
                      <>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleSaveKey()}
                          className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
                        >
                          {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                          {tr("保存", "Save")}
                        </button>
                        {confirmDel ? (
                          <button
                            type="button"
                            onClick={() => {
                              void riffwaveApi
                                .dbRedisDeleteKey(connection.id, dbIndex, selectedKey.key)
                                .then(() => {
                                  setSelectedKey(null);
                                  void scan("0", false);
                                });
                            }}
                            className="rw-btn rw-btn-danger py-1 px-2 text-caption"
                          >
                            {tr("确认删除", "Confirm Delete")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDel(true)}
                            className="rw-btn py-1 px-2 text-caption text-[var(--status-err)]"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* TTL preset pills */}
                <div className="flex items-center gap-1.5 flex-wrap text-micro">
                  <span className="text-[var(--text-muted)]">{tr("TTL 快捷设置：", "TTL Presets:")}</span>
                  {TTL_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => setTtlDraft(String(p.value))}
                      className="px-2 py-0.5 rounded border font-mono-code cursor-pointer hover:bg-[var(--bg-hover)]"
                      style={{
                        borderColor: ttlDraft === String(p.value) ? "var(--accent-primary)" : "var(--border-subtle)",
                        color: ttlDraft === String(p.value) ? "var(--accent-primary)" : "var(--text-secondary)",
                      }}
                    >
                      {tr(p.label, p.labelEn)}
                    </button>
                  ))}
                  {isStringJson && (
                    <>
                      <span className="mx-1 text-[var(--border-strong)]">|</span>
                      <button
                        type="button"
                        onClick={() => {
                          try {
                            setEditorVal(JSON.stringify(JSON.parse(editorVal), null, 2));
                          } catch {
                            onNotify("warn", tr("JSON 语法无效，无法格式化", "Invalid JSON syntax; cannot format"));
                          }
                        }}
                        className="rw-btn py-0.5 px-2 text-micro"
                      >
                        {tr("格式化 JSON", "Format JSON")}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          try {
                            setEditorVal(JSON.stringify(JSON.parse(editorVal)));
                          } catch {
                            onNotify("warn", tr("JSON 语法无效，无法压缩", "Invalid JSON syntax; cannot minify"));
                          }
                        }}
                        className="rw-btn py-0.5 px-2 text-micro"
                      >
                        {tr("压缩 JSON", "Minify JSON")}
                      </button>
                    </>
                  )}
                </div>

                {/* Structured Editors */}
                {!rawMode && selectedKey.keyType === "hash" ? (
                  <div className="space-y-1.5">
                    {hashRows.map((row, i) => (
                      <div key={i} className="flex items-center gap-2">
                        <input
                          type="text"
                          value={row.field}
                          readOnly={connection.readOnly}
                          placeholder="field"
                          onChange={(e) =>
                            setHashRows((prev) =>
                              prev.map((r, idx) => (idx === i ? { ...r, field: e.target.value } : r))
                            )
                          }
                          className="rw-input py-1 px-2 text-caption font-mono-code w-[200px]"
                        />
                        <input
                          type="text"
                          value={row.value}
                          readOnly={connection.readOnly}
                          placeholder="value"
                          onChange={(e) =>
                            setHashRows((prev) =>
                              prev.map((r, idx) => (idx === i ? { ...r, value: e.target.value } : r))
                            )
                          }
                          className="rw-input py-1 px-2 text-caption font-mono-code flex-1"
                        />
                        {!connection.readOnly && (
                          <button
                            type="button"
                            onClick={() => setHashRows((prev) => prev.filter((_, idx) => idx !== i))}
                            className="p-1 text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    ))}
                    {!connection.readOnly && (
                      <button
                        type="button"
                        onClick={() => setHashRows((prev) => [...prev, { field: "", value: "" }])}
                        className="rw-btn py-1 px-2.5 text-caption"
                      >
                        <Plus className="w-3 h-3" />
                        {tr("添加字段", "Add Field")}
                      </button>
                    )}
                  </div>
                ) : !rawMode && (selectedKey.keyType === "list" || selectedKey.keyType === "set") ? (
                  <div className="space-y-1.5">
                    {listRows.map((val, i) => (
                      <div key={i} className="flex items-center gap-2">
                        <span className="w-8 text-right font-mono-code text-micro text-[var(--text-muted)] tabular-nums">
                          {i}
                        </span>
                        <input
                          type="text"
                          value={val}
                          readOnly={connection.readOnly}
                          onChange={(e) =>
                            setListRows((prev) => prev.map((v, idx) => (idx === i ? e.target.value : v)))
                          }
                          className="rw-input py-1 px-2 text-caption font-mono-code flex-1"
                        />
                        {!connection.readOnly && (
                          <button
                            type="button"
                            onClick={() => setListRows((prev) => prev.filter((_, idx) => idx !== i))}
                            className="p-1 text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    ))}
                    {!connection.readOnly && (
                      <button
                        type="button"
                        onClick={() => setListRows((prev) => [...prev, ""])}
                        className="rw-btn py-1 px-2.5 text-caption"
                      >
                        <Plus className="w-3 h-3" />
                        {tr("添加成员", "Add Member")}
                      </button>
                    )}
                  </div>
                ) : !rawMode && selectedKey.keyType === "zset" ? (
                  <div className="space-y-1.5">
                    {zsetRows.map((row, i) => (
                      <div key={i} className="flex items-center gap-2">
                        <input
                          type="number"
                          step="any"
                          value={row.score}
                          readOnly={connection.readOnly}
                          placeholder="score"
                          onChange={(e) =>
                            setZsetRows((prev) =>
                              prev.map((r, idx) => (idx === i ? { ...r, score: e.target.value } : r))
                            )
                          }
                          className="rw-input py-1 px-2 text-caption font-mono-code tabular-nums w-[120px]"
                        />
                        <input
                          type="text"
                          value={row.member}
                          readOnly={connection.readOnly}
                          placeholder="member"
                          onChange={(e) =>
                            setZsetRows((prev) =>
                              prev.map((r, idx) => (idx === i ? { ...r, member: e.target.value } : r))
                            )
                          }
                          className="rw-input py-1 px-2 text-caption font-mono-code flex-1"
                        />
                        {!connection.readOnly && (
                          <button
                            type="button"
                            onClick={() => setZsetRows((prev) => prev.filter((_, idx) => idx !== i))}
                            className="p-1 text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    ))}
                    {!connection.readOnly && (
                      <button
                        type="button"
                        onClick={() => setZsetRows((prev) => [...prev, { member: "", score: "0" }])}
                        className="rw-btn py-1 px-2.5 text-caption"
                      >
                        <Plus className="w-3 h-3" />
                        {tr("添加成员", "Add Member")}
                      </button>
                    )}
                  </div>
                ) : (
                  <textarea
                    value={editorVal}
                    onChange={(e) => setEditorVal(e.target.value)}
                    readOnly={connection.readOnly}
                    className="rw-input w-full min-h-[260px] font-mono-code text-caption p-3 leading-relaxed"
                  />
                )}
              </>
            )}
          </div>

          {/* Interactive CLI with history & quick chips */}
          <div className="p-3 border-t space-y-2 shrink-0" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1 flex-wrap">
                {QUICK_CMDS.map((cmd) => (
                  <button
                    key={cmd}
                    type="button"
                    onClick={() => void executeCli(cmd)}
                    className="px-2 py-0.5 rounded border text-micro font-mono-code text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    {cmd}
                  </button>
                ))}
              </div>
              {cmdOutput && (
                <button
                  type="button"
                  onClick={() => setCmdOutput(null)}
                  className="text-micro text-[var(--text-muted)] hover:text-[var(--text-primary)] inline-flex items-center gap-0.5 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                  {tr("清空输出", "Clear")}
                </button>
              )}
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void executeCli(cmdDraft);
              }}
              className="flex items-center gap-2"
            >
              <input
                type="text"
                value={cmdDraft}
                onChange={(e) => setCmdDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowUp" && cmdHistory.length > 0) {
                    e.preventDefault();
                    const nextIdx = Math.min(cmdHistory.length - 1, cmdHistIdx + 1);
                    setCmdHistIdx(nextIdx);
                    setCmdDraft(cmdHistory[nextIdx]);
                  } else if (e.key === "ArrowDown" && cmdHistory.length > 0) {
                    e.preventDefault();
                    const nextIdx = cmdHistIdx - 1;
                    if (nextIdx < 0) {
                      setCmdHistIdx(-1);
                      setCmdDraft("");
                    } else {
                      setCmdHistIdx(nextIdx);
                      setCmdDraft(cmdHistory[nextIdx]);
                    }
                  }
                }}
                placeholder={tr("输入 Redis 命令（↑/↓ 切换历史），如 GET mykey 或 PING", "Enter Redis command (↑/↓ for history), e.g., GET mykey or PING")}
                className="rw-input flex-1 py-1.5 px-2.5 text-caption font-mono-code"
              />
              <button type="submit" className="rw-btn rw-btn-primary py-1.5 px-3 text-caption">
                <Play className="w-3 h-3" />
                {tr("执行", "Run")}
              </button>
            </form>
            {cmdOutput && (
              <pre
                className="m-0 p-2 rounded-[var(--radius-xs)] border font-mono-code text-caption max-h-[110px] overflow-auto rw-scroll selectable"
                style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
              >
                {cmdOutput}
              </pre>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
