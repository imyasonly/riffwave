import { useEffect, useRef, useState } from "react";
import { ClipboardCheck, ShieldCheck, X } from "lucide-react";
import type { EnvironmentProfile, HttpRequestSpec, RouteContract, RouteField } from "@/types/riffwave";
import { riffwaveApi } from "@/lib/riffwave-api";
import { buildResolvedUrl } from "./utils";
import { routeParams } from "./routeGroups";
import { checkResult, withSessionAuth, type Result, type Rules } from "./checks";

export function ContractView({ data }: { data: RouteContract }) {
  const sections: [string, RouteField[]][] = [
    ["参数", data.params],
    ["请求体 " + data.requestType, data.requestFields],
    ["响应 " + data.responseType, data.responseFields],
  ];
  return (
    <details className="rw-contract">
      <summary>参数与模型</summary>
      <div className="rw-model rw-scroll">
        {sections.map(([label, items], i) =>
          !items.length && (i === 0 || !label.trim().includes(" ")) ? null : (
            <div key={label}>
              <strong>{label}</strong>
              {items.map((f, k) => (
                <div key={k} className="flex items-center gap-2">
                  <span>{f.name}</span>
                  <code>{f.ty}</code>
                  <small className="ml-auto">
                    {f.location === "field" ? "" : f.location}{" "}
                    {f.required === null ? "待核对" : f.required ? "必填" : "可选"}
                  </small>
                </div>
              ))}
            </div>
          ),
        )}
      </div>
    </details>
  );
}

interface Props {
  requests: HttpRequestSpec[];
  env: EnvironmentProfile;
  token: string;
  workspace: string;
  setToken: (s: string) => void;
  close: () => void;
}
export function RunChecks({ requests, env, token, setToken, workspace, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stop = useRef(false);
  const [selected, select] = useState<string[]>([]);
  const [rules, setRules] = useState<Rules>({ status: "", maxMs: "", path: "", expected: "" });
  const [results, setResults] = useState<(Result & { index: number })[]>([]);
  const [busy, setBusy] = useState(false);
  const [interrupted, interrupt] = useState(false);
  const [copied, copy] = useState(false);
  const [filter, setFilter] = useState("");
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
    return () => {
      stop.current = true;
    };
  }, []);
  const jobs = requests.filter((r) => selected.includes(r.id));
  const visible = requests.filter((r) =>
    (r.name + " " + r.collection + " " + r.method).toLowerCase().includes(filter.toLowerCase()),
  );
  const writes = jobs.some((r) => !["GET", "OPTIONS", "HEAD"].includes(r.method));
  const run = async () => {
    if (busy || !jobs.length) return;
    if (writes && !confirm) {
      setConfirm(true);
      return;
    }
    setConfirm(false);
    setBusy(true);
    stop.current = false;
    interrupt(false);
    setResults([]);
    copy(false);
    for (const [index, r] of jobs.entries()) {
      if (stop.current) break;
      let row: Result;
      try {
        const { resolved, unresolvedVars } = buildResolvedUrl(r.url, r.params, env.variables);
        if (unresolvedVars.length || routeParams(resolved).length || /\$\{[^}]+\}/.test(resolved))
          throw Error();
        const spec = withSessionAuth(r, env, token, resolved);
        row = checkResult(r.method, await riffwaveApi.httpExecuteRequest(spec, env, workspace), rules);
      } catch {
        row = { method: r.method, status: 0, ms: 0, failures: ["配置或请求失败"] };
      }
      setResults((prev) => [...prev, { ...row, index: index + 1 }]);
    }
    setBusy(false);
  };
  const report = {
    total: results.length,
    passed: results.filter((r) => !r.failures.length).length,
    interrupted,
    results,
  };
  const reset = () => {
    setResults([]);
    setConfirm(false);
    copy(false);
  };
  return (
    <dialog
      className="rw-sheet"
      ref={dialog}
      aria-label="环境认证与批量测试"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <header>
        <ClipboardCheck size={16} />
        <strong>批量测试</strong>
        <span>{env.name}</span>
        <button
          aria-label="关闭测试窗口"
          className="rw-btn rw-btn-ghost ml-auto"
          disabled={busy}
          onClick={close}
        >
          <X size={15} />
        </button>
      </header>
      <section className="rw-scroll">
        <fieldset disabled={busy} className="space-y-3">
          <label className="flex items-center gap-2">
            <ShieldCheck size={15} />
            会话认证
            <input
              type="password"
              autoComplete="off"
              placeholder="Bearer Token（可选）"
              value={token}
              className="rw-input flex-1"
              onChange={(e) => {
                setToken(e.target.value);
                reset();
              }}
            />
          </label>
          <p>
            仅对当前环境 BASE_URL 同源请求生效，关闭自动重定向。请求内的 Authorization
            优先，禁用该请求头可退出继承。令牌只在内存保留。
          </p>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                ["status", "状态码", "默认 2xx"],
                ["maxMs", "耗时上限", "毫秒"],
                ["path", "JSON 字段", "data.items.0.id"],
                ["expected", "期望值", "留空只检查存在"],
              ] as const
            ).map(([key, label, hint]) => (
              <label key={key}>
                {label}
                <input
                  className="rw-input w-full mt-1"
                  value={rules[key]}
                  placeholder={hint}
                  onChange={(e) => {
                    setRules({ ...rules, [key]: e.target.value });
                    reset();
                  }}
                />
              </label>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <input
              className="rw-input flex-1"
              placeholder="搜索已保存的请求"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <button
              className="rw-btn"
              onClick={() => {
                select(visible.filter((r) => r.method === "GET").map((r) => r.id));
                reset();
              }}
            >
              仅选 GET
            </button>
            <button
              className="rw-btn"
              onClick={() => {
                select([]);
                reset();
              }}
            >
              清空
            </button>
          </div>
          <div className="rw-pick rw-scroll">
            {!visible.length && <p>请先保存请求，或更换搜索词。</p>}
            {visible.map((r) => (
              <label key={r.id} title={r.url}>
                <input
                  type="checkbox"
                  checked={selected.includes(r.id)}
                  onChange={(e) => {
                    select(e.target.checked ? [...selected, r.id] : selected.filter((id) => id !== r.id));
                    reset();
                  }}
                />
                <code>{r.method}</code>
                <span className="truncate">{r.name}</span>
                <small className="ml-auto truncate">{r.collection}</small>
              </label>
            ))}
          </div>
        </fieldset>
        {confirm && (
          <p role="alert" style={{ color: "var(--status-warn)" }}>
            选中项包含可能修改数据的请求，请核对环境和请求后再次确认。
          </p>
        )}
        {!!results.length && (
          <div className="mt-3">
            <strong>
              {interrupted ? "已请求停止 · " : ""}
              {report.passed} / {report.total} 通过
            </strong>
            {results.map((r) => (
              <div key={r.index} className="flex gap-3 py-1">
                <span className="truncate">
                  {r.index}. {jobs[r.index - 1]?.name}
                </span>
                <code className="ml-auto">
                  {r.status || "—"} · {r.ms} ms
                </code>
                <span style={{ color: r.failures.length ? "var(--status-err)" : "var(--status-ok)" }}>
                  {r.failures.join(" · ") || "通过"}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
      <footer>
        <button
          className="rw-btn"
          disabled={busy || !results.length}
          onClick={() =>
            void navigator.clipboard
              .writeText(JSON.stringify(report, null, 2))
              .then(() => copy(true))
              .catch(() => copy(false))
          }
        >
          {copied ? "已复制" : "复制脱敏报告"}
        </button>
        {busy ? (
          <button
            className="rw-btn ml-auto"
            onClick={() => {
              stop.current = true;
              interrupt(true);
            }}
          >
            当前请求后停止
          </button>
        ) : (
          <button
            className="rw-btn rw-btn-primary ml-auto"
            disabled={
              !jobs.length ||
              !!(rules.status && !/^[1-5]\d\d$/.test(rules.status)) ||
              !!(rules.maxMs && !/^[1-9]\d*$/.test(rules.maxMs)) ||
              (!rules.path.trim() && !!rules.expected)
            }
            onClick={() => void run()}
          >
            {confirm ? "确认发送" : "运行所选"} · {jobs.length}
          </button>
        )}
      </footer>
    </dialog>
  );
}
