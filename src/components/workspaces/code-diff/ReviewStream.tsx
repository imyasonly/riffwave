import { GitPathSurface } from "../git-pro/GitPathSurface";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, ChevronDown, Pause, Play, ChevronRight, ChevronsDownUp, ChevronsUpDown, ExternalLink, FileDiff, RefreshCw, Sparkles, Undo2 } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { GitDiffHunk, GitFileDiff } from "@/types/riffwave";
import { FileTypeIcon } from "./fileIcons";
import { changedSpans, pairedLine, selectLines, reviewWindow, type ReviewGroups, type ReviewSource } from "./review";
import { hunkContext } from "./hunkContext";
import { buildCodeDiagnostic, type GitDiffTabMeta } from "./types";

type Entry = { filePath: string; staged: boolean };
type Patch = GitFileDiff | { error: string };
type Snapshot = Awaited<ReturnType<typeof riffwaveApi.gitReviewCheckpoint>>;
type Undo = "all" | { filePath: string; hunkIndex: number };

interface Props {
  paneId: string;
  source: ReviewSource;
  review: ReviewGroups;
  nonce: number;
  resolvePath: (path: string) => string;
  dirty: Set<string>;
  unsaved: boolean;
  onOpenDiff: (meta: GitDiffTabMeta) => void;
  onOpenFile: (path: string, line?: number) => void;
  onRefresh: (paths?: string[], refreshTree?: boolean) => Promise<void>;
}

const keyFor = (entry: Entry) => (entry.staged ? "s:" : "w:") + entry.filePath;
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const ROW = 23;
const HEADER = 38;
const GAP = 10;

function patchRows(patch: Patch | undefined) {
  if (!patch || "error" in patch || !patch.hunks.length) return 2;
  return patch.hunks.reduce((n, h) => n + h.lines.length + 1, 0);
}

type ReadingPosition = { key: string; offset: number; query: string };
type PickedLines = { id: string; file: Entry; patch: GitFileDiff; index: number; lines: Set<number>; last: number };
const savedPositions = new Map<string, ReadingPosition>();

export function ReviewStream({ paneId, source, review, nonce, resolvePath, dirty, unsaved, onOpenDiff, onOpenFile, onRefresh }: Props) {
  const { tr } = useI18n();
  const { workspacePath, activeGitRepoPath, handoffToAi, notify, refreshCheckpoints, agentEditingPaths, gitStatus } = useWorkbench();
  const repoPath = activeGitRepoPath || gitStatus?.repoRoot || workspacePath;
  const positionKey = JSON.stringify([repoPath, paneId, source]);
  const restorePosition = useRef(savedPositions.get(positionKey));
  const [query, setQuery] = useState(() => restorePosition.current?.query ?? "");
  const [picked, setPicked] = useState<PickedLines | null>(null);
  const [paused, setPaused] = useState(false);
  const [reload, setReload] = useState(0);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [patches, setPatches] = useState<Map<string, Patch>>(new Map());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [accepted, setAccepted] = useState<Map<string, GitDiffHunk>>(new Map());
  const measured = useRef(new Map<string, number>());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [undo, setUndo] = useState<Undo | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 600 });
  const revision = source.kind === "working" || source.kind === "checkpoint" ? nonce : 0;
  const protectedWork = unsaved || agentEditingPaths.length > 0 || !!gitStatus?.conflictCount;

  useEffect(() => {
    let cancelled = false;
    setPicked(null);
    setLoading(source.kind !== "working");
    setUndo(null);
    setError("");
    setSnapshot(null);
    if (source.kind !== "checkpoint") setPatches(new Map());
    const load = async () => {
      if (source.kind === "working") return;
      if (source.kind === "checkpoint") {
        const data = await riffwaveApi.gitReviewCheckpoint(repoPath, source.refName);
        if (cancelled) return;
        setSnapshot(data);
        // 撤回相邻块会改变序号，只沿用原始行号和内容都未改变的审阅标记。
        setAccepted((previous) => {
          const next = new Map<string, GitDiffHunk>();
          if (!previous.size) return next;
          for (const file of data.files) {
            for (const hunk of file.hunks) {
              const key = file.path + ":" + hunk.oldStart;
              const prior = previous.get(key);
              if (prior && prior.lines.length === hunk.lines.length && prior.lines.every((line, i) =>
                line.kind === hunk.lines[i].kind && line.content === hunk.lines[i].content)) next.set(key, hunk);
            }
          }
          return next;
        });
        setEntries(data.files.map((f) => ({ filePath: f.path, staged: false })));
        setPatches(new Map(data.files.map((f) => ["w:" + f.path, f])));
        return;
      }
      const files = source.kind === "commit"
        ? await riffwaveApi.gitCommitFiles(repoPath, source.oid)
        : await riffwaveApi.gitCompareRefsFiles(repoPath, source.base, source.target);
      if (!cancelled) setEntries(files.map((f) => ({ filePath: f.path, staged: false })));
    };
    void load().catch((e) => { if (!cancelled) setError(message(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [repoPath, source, revision, reload]);

  const untracked = useMemo(() => new Set(review.unstagedFiles.filter((f) => f.isUntracked).map((f) => f.path)), [review]);
  const selectable = useMemo(() => new Set([
    ...review.stagedFiles.filter((f) => f.stagedStatus === "M").map((f) => "s:" + f.path),
    ...review.unstagedFiles.filter((f) => f.unstagedStatus === "M" && !f.isUntracked).map((f) => "w:" + f.path),
  ]), [review]);
  const files = useMemo(() => {
    const filter = query.trim().toLowerCase();
    const list = source.kind === "working" ? review.queue : entries;
    return list.filter((item) => item.filePath.toLowerCase().includes(filter));
  }, [entries, query, review.queue, source]);

  // 外层按文件定位，内层只绘制可视代码行。单个超大补丁也不会产生几万个 DOM 节点。
  const layout = useMemo(() => {
    let height = 0;
    const items = files.map((file, index) => {
      const key = keyFor(file);
      const patch = patches.get(key);
      const top = height;
      const folded = collapsed.has(key);
      const rows = patch ? patchRows(patch) : measured.current.get(key) ?? 2;
      height += HEADER + GAP + (folded ? 0 : rows * ROW);
      return { file, key, index, top, bottom: height, folded, patch };
    });
    return { items, height };
  }, [files, patches, collapsed]);
  const visible = useMemo(() => reviewWindow(layout.items, viewport.top - 360, viewport.top + viewport.height + 360),
    [layout, viewport]);
  const active = visible.find((i) => i.bottom > viewport.top) ?? visible[0];

  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const measure = () => setViewport({ top: el.scrollTop, height: el.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, []);

  const goTo = (index: number) => {
    restorePosition.current = undefined;
    const item = layout.items[index];
    if (item) scroll.current?.scrollTo(0, item.top);
  };

  // 恢复时先定位文件，等实际补丁就绪后再还原行内偏移，避免大文件落到错误位置。
  useLayoutEffect(() => {
    const saved = restorePosition.current;
    const el = scroll.current;
    if (!saved || !el || !layout.items.length || loading) return;
    const target = layout.items.find((item) => item.key === saved.key);
    if (!target) { restorePosition.current = undefined; return; }
    const ready = target.patch || target.folded;
    const offset = ready ? Math.min(saved.offset, target.bottom - target.top - 1) : 0;
    el.scrollTop = target.top + offset;
    if (ready) restorePosition.current = undefined;
  }, [layout, loading]);

  useEffect(() => {
    if (!active || restorePosition.current || loading) return;
    savedPositions.delete(positionKey);
    savedPositions.set(positionKey, { key: active.key, offset: Math.max(0, viewport.top - active.top), query });
    if (savedPositions.size > 60) savedPositions.delete(savedPositions.keys().next().value!);
  }, [active, positionKey, viewport.top, query, loading]);

  // 上方文件加载完成后高度会变化，锚定当前阅读位置。
  const previous = useRef(layout);
  useLayoutEffect(() => {
    const el = scroll.current;
    const old = previous.current;
    previous.current = layout;
    if (!el || !old.items.length || old === layout || Math.abs(el.scrollTop - viewport.top) > 1) return;
    const anchor = reviewWindow(old.items, viewport.top, viewport.top + 1)[0];
    if (!anchor) return;
    const next = layout.items[anchor.index]?.key === anchor.key ? layout.items[anchor.index] :
      layout.items.find((item) => item.key === anchor.key);
    if (next && next.top !== anchor.top && el.scrollTop > 0) {
      el.scrollTop = Math.max(0, viewport.top + next.top - anchor.top);
    }
  }, [layout, viewport.top]);

  const pending = useRef(new Set<string>());
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    pending.current.clear();
    return () => { generation.current++; };
  }, [workspacePath, source, revision, reload]);

  useEffect(() => {
    if (paused || loading || error || source.kind === "checkpoint") return;
    const current = generation.current;
    for (const { key, file, patch, folded } of visible) {
      if (pending.current.size >= 3) break;
      if (patch || folded || pending.current.has(key)) continue;
      pending.current.add(key);
      const call = source.kind === "working"
        ? riffwaveApi.gitFileDiff(repoPath, file.filePath, file.staged)
        : source.kind === "commit"
          ? riffwaveApi.gitCommitFileDiff(repoPath, source.oid, file.filePath)
          : riffwaveApi.gitCompareRefsFileDiff(repoPath, source.base, source.target, file.filePath);
      void call.catch((e) => ({ error: message(e) })).then((result) => {
        if (current !== generation.current) return;
        pending.current.delete(key);
        measured.current.set(key, patchRows(result));
        setPatches((prev) => {
          const next = new Map(prev).set(key, result);
          // 离屏补丁只保留行高，限制长时间滚动时驻留的源码量。
          if (next.size > 96) {
            const keep = new Set(visible.map((entry) => entry.key));
            for (const oldest of next.keys()) {
              if (next.size <= 80) break;
              if (!keep.has(oldest)) next.delete(oldest);
            }
          }
          return next;
        });
      });
    }
  }, [visible, loading, error, source, workspacePath, paused]);

  const toggleFold = (key: string) => setCollapsed((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const stage = async (file: Entry, patch: GitFileDiff, index: number, lines?: Set<number>) => {
    if (busy || dirty.has(file.filePath)) return;
    setBusy(true);
    try {
      const fresh = await riffwaveApi.gitFileDiff(repoPath, file.filePath, file.staged);
      if (JSON.stringify(fresh.hunks) !== JSON.stringify(patch.hunks)) {
        setReload((v) => v + 1);
        throw new Error(tr("文件已变化，已刷新差异，请重新选择", "File changed; diff refreshed, please re-select"));
      }
      if (lines?.size) {
        await riffwaveApi.gitStageLines(repoPath, file.filePath, index, [...lines].sort((a, b) => a - b), file.staged);
      } else if (!file.staged && untracked.has(file.filePath)) await riffwaveApi.gitStageFile(repoPath, file.filePath);
      else await riffwaveApi.gitStageHunk(repoPath, file.filePath, index, file.staged);
      setPicked(null);
      await onRefresh([file.filePath]);
    } catch (e) {
      notify("error", tr("代码块暂存操作失败", "Failed to stage hunk"), message(e));
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    if (!undo || busy || source.kind !== "checkpoint" || !snapshot || protectedWork) return;
    setBusy(true);
    try {
      const backup = await riffwaveApi.gitUndoCheckpointReview(repoPath, source.refName, snapshot.version, undo);
      await Promise.all([onRefresh(undo === "all" ? snapshot.files.map((f) => f.path) : [undo.filePath], undo === "all"), refreshCheckpoints()]);
      notify("success", undo === "all" ? tr("已恢复工作区", "Workspace restored") : tr("已撤回所选代码块", "Reverted selected hunk"), tr("自动备份 ", "Backup ") + backup.split("/").pop());
    } catch (e) {
      notify("error", tr("未能撤回修改", "Failed to revert changes"), message(e));
    } finally {
      setUndo(null);
      setBusy(false);
    }
  };

  const title = source.kind === "working" ? tr("工作区与暂存区", "Working Tree & Staged") :
    source.kind === "commit" ? source.oid.slice(0, 8) + " · " + source.subject :
    source.kind === "compare" ? source.label : tr("快照以来的变更 · ", "Changes since checkpoint · ") + source.refName.split("/").pop();
  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-[var(--border-default)] bg-[var(--bg-panel)] text-footnote">
        <FileDiff className="w-4 h-4 text-[var(--accent-primary)]" />
        <span title={title} className="truncate font-semibold flex-1 min-w-20">{title}</span>
        {loading && <span className="text-caption text-[var(--text-muted)]">{tr("刷新中…", "Refreshing…")}</span>}
        <span className="font-mono-code tabular-nums text-[var(--text-muted)]">{active ? active.index + 1 : 0} / {files.length}</span>
        <button title={tr("审阅上一个文件", "Previous file")} className="rw-btn p-1" disabled={!active?.index}
          onClick={() => goTo(active.index - 1)}><ArrowUp className="w-3.5 h-3.5" /></button>
        <button title={tr("审阅下一个文件", "Next file")} className="rw-btn p-1" disabled={!active || active.index >= files.length - 1}
          onClick={() => goTo(active.index + 1)}><ArrowDown className="w-3.5 h-3.5" /></button>
        {source.kind !== "checkpoint" && <button title={paused ? tr("恢复按需加载", "Resume lazy loading") : tr("暂停加载新补丁", "Pause loading new patches")}
          className="rw-btn p-1" onClick={() => setPaused(!paused)}>
          {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
        </button>}
        <input className="rw-input px-2 py-1 w-36" placeholder={tr("筛选审阅路径", "Filter paths...")} value={query}
          onChange={(e) => { restorePosition.current = undefined; setPicked(null); setQuery(e.target.value); scroll.current?.scrollTo(0, 0); }} />
        <button className="rw-btn p-1" title={collapsed.size ? tr("展开所有文件", "Expand all files") : tr("折叠所有文件", "Collapse all files")}
          onClick={() => setCollapsed(collapsed.size ? new Set() : new Set(files.map(keyFor)))}>
          {collapsed.size ? <ChevronsUpDown className="w-4 h-4" /> : <ChevronsDownUp className="w-4 h-4" />}
        </button>
        <button className="rw-btn p-1" disabled={busy || loading} title={tr("刷新审阅", "Refresh review")}
          onClick={() => { if (source.kind === "working") void onRefresh(); else setReload((v) => v + 1); }}>
          <RefreshCw className="w-4 h-4" />
        </button>
      </div>
      {picked && (
        <div className="px-3 py-1 flex items-center gap-2 border-b border-[var(--border-default)] bg-[var(--bg-selected)] text-caption">
          <span className="truncate flex-1" title={picked.file.filePath}>
            {tr(
              `${picked.file.filePath} · 第 ${picked.index + 1} 块 · 已选 ${picked.lines.size} 行`,
              `${picked.file.filePath} · Hunk #${picked.index + 1} · ${picked.lines.size} ${picked.lines.size === 1 ? "line" : "lines"} selected`
            )}
          </span>
          <button disabled={busy || dirty.has(picked.file.filePath)} className="rw-btn rw-btn-primary py-1"
            onClick={() => void stage(picked.file, picked.patch, picked.index, picked.lines)}>
            {picked.file.staged ? tr("取消暂存选中行", "Unstage Selected Lines") : tr("暂存选中行", "Stage Selected Lines")}
          </button>
          <button className="rw-btn py-1" onClick={() => setPicked(null)}>{tr("清空选择", "Clear Selection")}</button>
        </div>
      )}
      {source.kind === "checkpoint" && (
        <div className="px-3 py-2 flex flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] text-caption">
          <span className="flex-1 text-[var(--text-secondary)]">
            {protectedWork ? tr("请先处理未保存编辑、进行中的写入或合并冲突，再撤回。", "Resolve unsaved edits, active writes, or merge conflicts before reverting.") :
              tr("包含快照后所有磁盘修改。保留仅标记已审阅，撤回前会自动备份，不改变暂存区。", "Includes all disk edits since checkpoint. Keep only marks hunks reviewed; reverting creates an automatic backup without touching staged changes.")}
          </span>
          <span className="text-[var(--status-ok)]">{tr(`已保留 ${accepted.size} 块`, `${accepted.size} kept`)}</span>
          <button className="rw-btn px-2 py-1" disabled={!snapshot?.files.length || busy || protectedWork || !!undo}
            onClick={() => setUndo("all")}>{tr("恢复整个快照", "Restore Checkpoint")}</button>
        </div>
      )}
      {undo && (
        <div role="alert" className="px-3 py-2 flex gap-2 items-center text-caption bg-[var(--status-err-soft)]">
          <span className="flex-1 break-all">{undo === "all" ?
            tr("将覆盖整个工作区，包括隐藏、已保留的修改，并删除快照后新增的非忽略文件。", "This will overwrite the entire working tree (including hidden and kept changes) and delete untracked files added since the checkpoint.") :
            tr(`将撤回 ${undo.filePath} 的第 ${undo.hunkIndex + 1} 块，包括其中的手动编辑。`, `Revert hunk #${undo.hunkIndex + 1} in ${undo.filePath}, including any manual edits inside it.`)}</span>
          <button className="rw-btn rw-btn-danger" disabled={busy || protectedWork} onClick={() => void restore()}>{tr("确认撤回", "Confirm Revert")}</button>
          <button className="rw-btn" disabled={busy} onClick={() => setUndo(null)}>{tr("取消", "Cancel")}</button>
        </div>
      )}
      <GitPathSurface>
      <div ref={scroll} role="region" aria-label={tr("连续差异", "Continuous diff")} className="flex-1 min-h-0 overflow-auto rw-scroll bg-[var(--bg-inset)]"
        style={{ overflowAnchor: "none" }}
        onScroll={(e) => setViewport({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}>
        {(loading && !entries.length && source.kind !== "working") || error || !files.length ? (
          <div className="p-8 text-center text-footnote text-[var(--text-muted)] break-all">
            {loading ? tr("正在读取变更…", "Loading changes…") : error || (query || source.kind === "working" ? tr("当前列表中没有匹配的变更", "No matching changes in current list") : tr("没有差异", "No differences"))}
          </div>
        ) : (
          <div className="relative min-w-full" style={{ height: layout.height }}>
            {visible.map(({ key, file, patch, folded, top, bottom }) => {
              const data = patch && !("error" in patch) ? patch : null;
              const first = Math.max(0, Math.floor((viewport.top - top - HEADER) / ROW) - 8);
              const last = first + Math.ceil(viewport.height / ROW) + 20;
              const Chevron = folded ? ChevronRight : ChevronDown;
              let offset = 0;
              const modified = dirty.has(file.filePath);
              return (
                <section key={key} className="absolute inset-x-2 border border-[var(--border-subtle)] rounded-[var(--radius-sm)] bg-[var(--bg-canvas)]"
                  style={{ top, height: bottom - top - GAP }}>
                  <div className="sticky top-0 z-10 px-2 flex items-center gap-2 bg-[var(--bg-panel)] border-b border-[var(--border-subtle)] text-footnote" style={{ height: HEADER }}>
                    <button data-git-path={file.filePath} className="flex items-center gap-2 flex-1 min-w-0 cursor-pointer" aria-expanded={!folded} onClick={() => toggleFold(key)}>
                      <Chevron className="w-3.5 h-3.5 shrink-0" /><FileTypeIcon path={file.filePath} />
                      <span className="truncate font-mono-code" aria-label={file.filePath}>{file.filePath}</span>
                    </button>
                    {source.kind === "working" && <span className="text-caption text-[var(--text-muted)]">{file.staged ? tr("已暂存", "Staged") : tr("工作区", "Working")}</span>}
                    {modified && <span className="text-caption text-[var(--status-warn)]">{tr("仅磁盘", "Disk only")}</span>}
                    {data && <span className="font-mono-code text-caption"><span className="text-[var(--status-ok)]">+{data.additions}</span> <span className="text-[var(--status-err)]">−{data.deletions}</span></span>}
                    {(source.kind === "working" || source.kind === "commit") &&
                      <button className="rw-btn p-1" title={tr("在编辑器中对比", "Open diff in editor")} onClick={() => onOpenDiff(source.kind === "working" ?
                        { mode: "working", ...file } : { mode: "commit", filePath: file.filePath, commitOid: source.oid, parentOid: source.parent, commitShortOid: source.oid.slice(0, 8), commitSubject: source.subject })}>
                        <FileDiff className="w-3.5 h-3.5" />
                      </button>}
                    <button className="rw-btn p-1" title={tr("打开当前工作区文件", "Open working file")} onClick={() => onOpenFile(file.filePath)}><ExternalLink className="w-3.5 h-3.5" /></button>
                  </div>
                  {!folded && (!data?.hunks.length ? (
                    <div className="px-4 py-3 text-caption text-[var(--text-muted)] truncate">
                      {!patch ? (paused ? tr("已暂停加载", "Paused") : tr("正在读取…", "Loading…")) : "error" in patch ? (
                        <><button className="rw-btn mr-2" onClick={() => {
                          setPaused(false);
                          setPatches((prev) => { const next = new Map(prev); next.delete(key); return next; });
                        }}>{tr("重试", "Retry")}</button>{patch.error}</>
                      ) : patch.isBinary ? tr("二进制变更", "Binary change") : tr("无文本差异或仅元数据变更", "No text diff or metadata-only change")}
                    </div>
                  ) : data.hunks.map((hunk) => {
                    const start = offset;
                    offset += hunk.lines.length + 1;
                    if (start > last || offset <= first) return null;
                    const id = key + ":" + hunk.index;
                    const lo = Math.max(0, first - start - 1);
                    const hi = Math.min(hunk.lines.length, last - start);
                    const mark = file.filePath + ":" + hunk.oldStart;
                    const kept = accepted.has(mark);
                    return (
                      <div key={id}>
                        <div className="absolute inset-x-0 flex gap-2 items-center px-2 text-caption bg-[var(--bg-selected)]" style={{ top: HEADER + start * ROW, height: ROW }}>
                          <span className="flex-1 truncate font-mono-code text-[var(--text-secondary)]">{hunk.header}</span>
                          <button className="rw-btn shrink-0 px-1.5 py-0" title={tr("将此变更块带到 AI 输入框，确认后发送", "Send this hunk to AI input box for review")}
                            onClick={() => {
                              const origin = source.kind === "working" ? (file.staged ? tr("已暂存", "Staged") : tr("工作区", "Working")) : title;
                              const label = modified ? origin + tr("（不含未保存编辑）", " (excluding unsaved edits)") : origin;
                              handoffToAi(buildCodeDiagnostic(hunkContext(hunk, resolvePath(file.filePath), label)));
                            }}><Sparkles className="w-3 h-3" />{tr("AI 审查此块", "AI Review")}</button>
                          {source.kind === "working" && <button className="rw-btn px-1.5 py-0" disabled={busy || modified || !!picked}
                            onClick={() => void stage(file, data, hunk.index)}>{file.staged ? tr("取消暂存此块", "Unstage Hunk") : untracked.has(file.filePath) ? tr("暂存新文件", "Stage File") : tr("暂存此块", "Stage Hunk")}</button>}
                          {source.kind === "checkpoint" && <>
                            <button className="rw-btn px-1.5 py-0" aria-pressed={kept} disabled={loading || busy || !!undo} onClick={() => setAccepted((prev) => {
                              const next = new Map(prev);
                              if (kept) next.delete(mark); else next.set(mark, hunk);
                              return next;
                            })}><Check className="w-3 h-3" />{kept ? tr("已保留", "Kept") : tr("保留", "Keep")}</button>
                            {snapshot?.reversible.includes(file.filePath) &&
                              <button className="rw-btn px-1.5 py-0" disabled={busy || protectedWork || kept || !!undo}
                                onClick={() => setUndo({ filePath: file.filePath, hunkIndex: hunk.index })}><Undo2 className="w-3 h-3" />{tr("撤回此块", "Revert Hunk")}</button>}
                          </>}
                        </div>
                        {hunk.lines.slice(lo, hi).map((line, i) => {
                          const pos = lo + i;
                          const current = picked?.id === id && picked.patch === data ? picked : null;
                          const checked = !!current?.lines.has(pos);
                          const spans = changedSpans(line.content, line.kind === "context" ? undefined : pairedLine(hunk.lines, pos));
                          const sign = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";
                          return (
                            <div key={lo + i} className="absolute inset-x-0 flex items-center font-mono-code text-footnote hover:brightness-110"
                              style={{ top: HEADER + (start + lo + i + 1) * ROW, height: ROW,
                                boxShadow: checked ? "inset 3px 0 var(--accent-primary)" : undefined,
                                background: line.kind === "context" ? undefined : `var(--diff-${line.kind}-bg)` }}
                              onDoubleClick={() => onOpenFile(file.filePath, line.newLine || line.oldLine)}>
                              {source.kind === "working" && <span className="w-6 shrink-0 flex justify-center">
                                {line.kind !== "context" && selectable.has(key) && (
                                  <button role="checkbox" aria-checked={checked}
                                    aria-label={tr(`选择${line.kind === "add" ? "新增" : "删除"}行 ${line.newLine ?? line.oldLine} ${file.filePath}`, `Select ${line.kind === "add" ? "added" : "deleted"} line ${line.newLine ?? line.oldLine} in ${file.filePath}`)}
                                    title={tr("选择此行，Shift 连选同一代码块", "Select line (Shift+click for range in hunk)")} disabled={busy || modified}
                                    onDoubleClick={(e) => e.stopPropagation()}
                                    className="w-3.5 h-3.5 rounded-sm border border-[var(--border-strong)] cursor-pointer hover:border-[var(--accent-primary)] aria-checked:bg-[var(--accent-primary)]"
                                    onClick={(e) => {
                                      const lines = selectLines(hunk.lines, current?.lines ?? new Set(), e.shiftKey && current ? current.last : pos, pos);
                                      setPicked(lines.size ? { id, file, patch: data, index: hunk.index, lines, last: pos } : null);
                                    }}>{checked && <Check className="w-3 h-3 text-[var(--accent-fg)]" />}</button>
                                )}
                              </span>}
                              <span className="w-12 text-right shrink-0 text-[var(--text-muted)] select-none">{line.oldLine}</span>
                              <span className="w-12 text-right shrink-0 text-[var(--text-muted)] select-none">{line.newLine}</span>
                              <span className="text-center w-7 shrink-0 select-none" style={{ color: sign === "+" ? "var(--status-ok)" : "var(--status-err)" }}>{sign}</span>
                              <span className="selectable whitespace-pre overflow-x-auto [scrollbar-width:none]">{spans.map((part, j) => part.changed ?
                                <mark key={j} className="rounded-sm text-inherit" style={{ backgroundColor:
                                  line.kind === "add" ? "var(--diff-add-word)" : "var(--diff-del-word)" }}>{part.text}</mark> : part.text)}</span>
                            </div>
                          );
                        })}
                      </div>
                    );
                  }))}
                </section>
              );
            })}
          </div>
        )}
      </div>
      </GitPathSurface>
    </div>
  );
}
