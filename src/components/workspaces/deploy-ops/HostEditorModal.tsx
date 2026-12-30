import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Fingerprint,
  GripVertical,
  KeyRound,
  Loader2,
  Lock,
  PlugZap,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  AgentStatusDto,
  ConnectionTestResultDto,
  HostProfileDto,
  OpsAuthKind,
} from "@/types/riffwave";

const MAX_JUMP_HOPS = 16;

interface HostEditorModalProps {
  open: boolean;
  editingHost: HostProfileDto | null;
  allHosts: HostProfileDto[];
  isTauri: boolean;
  onClose: () => void;
  onSave: (host: HostProfileDto, opts?: { select?: boolean; silent?: boolean }) => Promise<void>;
  onDelete: (hostId: string) => Promise<void>;
  onMaybeHostKeyError: (err: unknown, retry: () => Promise<void>) => boolean;
}

interface DragState {
  pointerId: number;
  fromIndex: number;
  dropIndex: number;
  startY: number;
  startScrollTop: number;
}

function truncateFingerprint(fp: string): string {
  if (fp.length <= 28) return fp;
  return `${fp.slice(0, 18)}…${fp.slice(-8)}`;
}

export function HostEditorModal({
  open,
  editingHost,
  allHosts,
  isTauri,
  onClose,
  onSave,
  onDelete,
  onMaybeHostKeyError,
}: HostEditorModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const hopListRef = useRef<HTMLOListElement>(null);
  const hopItemRefs = useRef<Map<number, HTMLLIElement>>(new Map());
  const hopUpBtnRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const hopDownBtnRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const hopHandleRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const dragRef = useRef<DragState | null>(null);
  const announceTimerRef = useRef<number | null>(null);
  const draftHostIdRef = useRef<string>("");

  const [name, setName] = useState("");
  const [group, setGroup] = useState("");
  const [regionTag, setRegionTag] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [username, setUsername] = useState("root");
  const [authKind, setAuthKind] = useState<OpsAuthKind>("key");
  const [keyPath, setKeyPath] = useState("~/.ssh/id_ed25519");
  const [inlineKeyPem, setInlineKeyPem] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [notes, setNotes] = useState("");

  // Advanced network options
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [proxyUrl, setProxyUrl] = useState("");
  const [jumpHostIds, setJumpHostIds] = useState<string[]>([]);
  const [newHopSelection, setNewHopSelection] = useState("");
  const [keepaliveSecs, setKeepaliveSecs] = useState("25");
  const [termType, setTermType] = useState("xterm-256color");
  const [mcpAccess, setMcpAccess] = useState(true);

  // Drag reorder visual state
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);
  const [dragTranslateY, setDragTranslateY] = useState(0);
  const [dropMarker, setDropMarker] = useState<{
    x: number;
    y: number;
    w: number;
  } | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  // SSH Agent probe state
  const [agentStatus, setAgentStatus] = useState<AgentStatusDto | null>(null);
  const [probingAgent, setProbingAgent] = useState(false);

  const [errorMsg, setErrorMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResultDto | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const announce = useCallback((message: string) => {
    if (announceTimerRef.current !== null) {
      window.clearTimeout(announceTimerRef.current);
    }
    setLiveAnnouncement("");
    announceTimerRef.current = window.setTimeout(() => {
      setLiveAnnouncement(message);
    }, 50);
  }, []);

  useEffect(() => {
    return () => {
      if (announceTimerRef.current !== null) {
        window.clearTimeout(announceTimerRef.current);
      }
    };
  }, []);

  const probeAgent = useCallback(async () => {
    setProbingAgent(true);
    try {
      const status = await riffwaveApi.opsProbeSshAgent();
      setAgentStatus(status);
    } catch (err) {
      setAgentStatus({
        available: false,
        location: "SSH Agent",
        keys: [],
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProbingAgent(false);
    }
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      draftHostIdRef.current = editingHost?.id ?? `host-${Date.now()}`;
      if (editingHost) {
        setName(editingHost.name);
        setGroup(editingHost.group ?? "");
        setRegionTag(editingHost.regionTag ?? "");
        setHost(editingHost.host);
        setPort(String(editingHost.port || 22));
        setUsername(editingHost.username || "root");
        setAuthKind(editingHost.authKind);
        setKeyPath(editingHost.keyPath ?? "~/.ssh/id_ed25519");
        setInlineKeyPem("");
        setPassphrase("");
        setPassword("");
        setNotes(editingHost.notes ?? "");
        setProxyUrl(editingHost.proxyUrl ?? "");
        setJumpHostIds(editingHost.jumpHostIds ? [...editingHost.jumpHostIds] : []);
        setKeepaliveSecs(String(editingHost.keepaliveSecs ?? 25));
        setTermType(editingHost.termType ?? "xterm-256color");
        setMcpAccess(editingHost.mcpAccess !== false);
        setShowAdvanced(Boolean(editingHost.proxyUrl || editingHost.jumpHostIds?.length));
      } else {
        setName("");
        setGroup("");
        setRegionTag("");
        setHost("");
        setPort("22");
        setUsername("root");
        setAuthKind("key");
        setKeyPath("~/.ssh/id_ed25519");
        setInlineKeyPem("");
        setPassphrase("");
        setPassword("");
        setNotes("");
        setProxyUrl("");
        setJumpHostIds([]);
        setKeepaliveSecs("25");
        setTermType("xterm-256color");
        setMcpAccess(true);
        setShowAdvanced(false);
      }
      setNewHopSelection("");
      setDraggingIndex(null);
      setDragTranslateY(0);
      setDropMarker(null);
      dragRef.current = null;
      setAgentStatus(null);
      setShowPassword(false);
      setErrorMsg("");
      setTestResult(null);
      setConfirmDelete(false);
      if (!dialog.open) dialog.showModal();
      requestAnimationFrame(() => nameInputRef.current?.focus());
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, editingHost]);

  useEffect(() => {
    if (open && authKind === "agent") {
      void probeAgent();
    }
  }, [open, authKind, probeAgent]);

  const jumpCandidates = useMemo(
    () => allHosts.filter((h) => h.id !== editingHost?.id),
    [allHosts, editingHost?.id]
  );

  const hostById = useMemo(() => {
    const map = new Map<string, HostProfileDto>();
    for (const h of allHosts) map.set(h.id, h);
    return map;
  }, [allHosts]);

  const availableToAdd = useMemo(
    () => jumpCandidates.filter((c) => !jumpHostIds.includes(c.id)),
    [jumpCandidates, jumpHostIds]
  );

  const isPpkFilePath = useMemo(() => /\.ppk$/i.test(keyPath.trim()), [keyPath]);
  const isPpkInline = useMemo(
    () => inlineKeyPem.trimStart().startsWith("PuTTY-User-Key-File-"),
    [inlineKeyPem]
  );

  const describeHop = useCallback(
    (id: string) => {
      const found = hostById.get(id);
      return found ? found.name : tr(`未知节点 (${id})`, `Unknown host (${id})`);
    },
    [hostById, tr]
  );

  const moveHop = useCallback(
    (from: number, to: number, focusMode?: "up" | "down" | "handle") => {
      if (from === to || to < 0 || to >= jumpHostIds.length) return;
      const movedId = jumpHostIds[from];
      setJumpHostIds((prev) => {
        if (from < 0 || from >= prev.length || to < 0 || to >= prev.length) return prev;
        const next = [...prev];
        const [item] = next.splice(from, 1);
        next.splice(to, 0, item);
        return next;
      });

      announce(
        tr(
          `已将跳板机「${describeHop(movedId)}」移动至第 ${to + 1} 跳`,
          `Moved jump host "${describeHop(movedId)}" to hop ${to + 1}`
        )
      );

      if (focusMode) {
        requestAnimationFrame(() => {
          const itemEl = hopItemRefs.current.get(to);
          itemEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
          if (focusMode === "handle") {
            hopHandleRefs.current.get(to)?.focus({ preventScroll: true });
          } else if (focusMode === "up") {
            // If moving up hits the top boundary (disabled), shift focus to Down on the same row.
            const targetBtn =
              to === 0 ? hopDownBtnRefs.current.get(to) : hopUpBtnRefs.current.get(to);
            targetBtn?.focus({ preventScroll: true });
          } else if (focusMode === "down") {
            // If moving down hits the bottom boundary (disabled), shift focus to Up on the same row.
            const targetBtn =
              to === jumpHostIds.length - 1
                ? hopUpBtnRefs.current.get(to)
                : hopDownBtnRefs.current.get(to);
            targetBtn?.focus({ preventScroll: true });
          }
        });
      }
    },
    [announce, describeHop, jumpHostIds, tr]
  );

  const computeDropSpot = useCallback(
    (clientY: number): { dropIndex: number; marker: { x: number; y: number; w: number } | null } => {
      const list = hopListRef.current;
      const drag = dragRef.current;
      if (!list || !drag) return { dropIndex: drag?.fromIndex ?? 0, marker: null };

      const listRect = list.getBoundingClientRect();
      const clampedY = Math.max(listRect.top, Math.min(listRect.bottom, clientY));
      const relativeY = clampedY - listRect.top - list.clientTop + list.scrollTop;

      const items: HTMLLIElement[] = [];
      for (let i = 0; i < jumpHostIds.length; i++) {
        const el = hopItemRefs.current.get(i);
        if (el) items.push(el);
      }

      let insertBefore = items.length;
      for (let i = 0; i < items.length; i++) {
        const midpoint = items[i].offsetTop + items[i].offsetHeight / 2;
        if (relativeY < midpoint) {
          insertBefore = i;
          break;
        }
      }

      const effectiveDrop = insertBefore > drag.fromIndex ? insertBefore - 1 : insertBefore;
      if (effectiveDrop === drag.fromIndex) {
        return { dropIndex: drag.fromIndex, marker: null };
      }

      let markerY = listRect.top;
      if (insertBefore === 0 && items[0]) {
        markerY = items[0].getBoundingClientRect().top - 3;
      } else if (insertBefore >= items.length && items[items.length - 1]) {
        markerY = items[items.length - 1].getBoundingClientRect().bottom + 3;
      } else if (items[insertBefore] && items[insertBefore - 1]) {
        const prevBottom = items[insertBefore - 1].getBoundingClientRect().bottom;
        const nextTop = items[insertBefore].getBoundingClientRect().top;
        markerY = (prevBottom + nextTop) / 2;
      }

      return {
        dropIndex: effectiveDrop,
        marker: { x: listRect.left, y: markerY, w: listRect.width },
      };
    },
    [jumpHostIds.length]
  );

  const endDrag = useCallback(
    (commit: boolean) => {
      const drag = dragRef.current;
      if (!drag) return;
      const { fromIndex, dropIndex } = drag;
      dragRef.current = null;
      setDraggingIndex(null);
      setDragTranslateY(0);
      setDropMarker(null);
      document.documentElement.classList.remove("rw-dragging-hops");

      if (commit && dropIndex !== fromIndex) {
        moveHop(fromIndex, dropIndex);
      } else if (!commit) {
        announce(tr("已取消跳板机排序", "Cancelled jump host reordering"));
      }
    },
    [announce, moveHop, tr]
  );

  useEffect(() => {
    if (draggingIndex === null) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        endDrag(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.documentElement.classList.remove("rw-dragging-hops");
    };
  }, [draggingIndex, endDrag]);

  const handleDragPointerDown = (e: React.PointerEvent<HTMLButtonElement>, index: number) => {
    if (e.button !== 0 || dragRef.current || jumpHostIds.length < 2) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const list = hopListRef.current;
    dragRef.current = {
      pointerId: e.pointerId,
      fromIndex: index,
      dropIndex: index,
      startY: e.clientY,
      startScrollTop: list?.scrollTop ?? 0,
    };
    setDraggingIndex(index);
    setDragTranslateY(0);
    setDropMarker(null);
    document.documentElement.classList.add("rw-dragging-hops");
  };

  const handleDragPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const list = hopListRef.current;
    const scrollDelta = (list?.scrollTop ?? 0) - drag.startScrollTop;
    setDragTranslateY(e.clientY - drag.startY + scrollDelta);
    const { dropIndex, marker } = computeDropSpot(e.clientY);
    drag.dropIndex = dropIndex;
    setDropMarker(marker);
  };

  const handleDragPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    endDrag(true);
  };

  const handleDragLostCapture = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    endDrag(false);
  };

  const handleHandleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!e.altKey) return;
    if (e.key === "ArrowUp" && index > 0) {
      e.preventDefault();
      moveHop(index, index - 1, "handle");
    } else if (e.key === "ArrowDown" && index < jumpHostIds.length - 1) {
      e.preventDefault();
      moveHop(index, index + 1, "handle");
    }
  };

  const handleAddHop = () => {
    if (jumpHostIds.length >= MAX_JUMP_HOPS) {
      setErrorMsg(
        tr(
          `跳板机链最多支持 ${MAX_JUMP_HOPS} 跳。`,
          `Jump host chain supports at most ${MAX_JUMP_HOPS} hops.`
        )
      );
      return;
    }
    const candidateId = newHopSelection || availableToAdd[0]?.id;
    if (!candidateId || jumpHostIds.includes(candidateId)) return;
    setJumpHostIds((prev) => [...prev, candidateId]);
    setNewHopSelection("");
    announce(
      tr(
        `已添加跳板机「${describeHop(candidateId)}」为第 ${jumpHostIds.length + 1} 跳`,
        `Added jump host "${describeHop(candidateId)}" as hop ${jumpHostIds.length + 1}`
      )
    );
  };

  const buildDto = (): HostProfileDto | string => {
    const trimmedName = name.trim();
    const trimmedHost = host.trim();
    const trimmedUser = username.trim() || "root";
    const parsedPort = Number.parseInt(port, 10);

    if (!trimmedName) {
      return tr("请填写服务器名称，方便在左侧列表中识别。", "Enter a server name for the sidebar.");
    }
    if (!trimmedHost) {
      return tr("请填写远程主机 IP 地址或域名。", "Enter the remote IP address or hostname.");
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return tr("SSH 端口号需为 1 – 65535 之间的整数。", "SSH port must be an integer between 1 and 65535.");
    }
    if (authKind === "key" && !keyPath.trim()) {
      return tr(
        "请填写本机 SSH 私钥文件路径，例如 ~/.ssh/id_ed25519 或 .ppk 文件。",
        "Enter the local SSH private key path, e.g. ~/.ssh/id_ed25519 or .ppk."
      );
    }
    if (authKind === "inline_key" && !inlineKeyPem.trim() && editingHost?.authKind !== "inline_key") {
      return tr("请粘贴 OpenSSH / PEM 或 PuTTY PPK 私钥内容。", "Paste an OpenSSH / PEM or PuTTY PPK private key.");
    }
    if (
      (authKind === "password" || authKind === "keyboard_interactive") &&
      !password &&
      !editingHost?.hasPassword &&
      !editingHost?.password
    ) {
      return tr("请输入 SSH 登录密码。", "Enter the SSH password.");
    }

    // Validate jump host chain strictly before saving
    if (jumpHostIds.length > MAX_JUMP_HOPS) {
      return tr(
        `跳板机链最多支持 ${MAX_JUMP_HOPS} 跳。`,
        `Jump host chain supports at most ${MAX_JUMP_HOPS} hops.`
      );
    }
    const seen = new Set<string>();
    for (let i = 0; i < jumpHostIds.length; i++) {
      const id = jumpHostIds[i].trim();
      if (!id) {
        return tr(
          `第 ${i + 1} 跳尚未选择跳板节点，请选择或移除该行。`,
          `Hop ${i + 1} has no jump host selected; pick one or remove the row.`
        );
      }
      if (editingHost && id === editingHost.id) {
        return tr("跳板机链不能引用当前服务器自身。", "Jump host chain cannot reference this server itself.");
      }
      if (seen.has(id)) {
        return tr(
          `跳板机链存在重复节点「${describeHop(id)}」。`,
          `Duplicate jump host "${describeHop(id)}" in chain.`
        );
      }
      if (!hostById.has(id)) {
        return tr(
          `第 ${i + 1} 跳节点（${id}）已不存在，请重新选择或移除。`,
          `Hop ${i + 1} (${id}) no longer exists; reselect or remove it.`
        );
      }
      seen.add(id);
    }

    return {
      id: editingHost?.id ?? (draftHostIdRef.current || `host-${Date.now()}`),
      name: trimmedName,
      group: group.trim(),
      host: trimmedHost,
      port: parsedPort,
      username: trimmedUser,
      authKind,
      keyPath: authKind === "key" ? keyPath.trim() : undefined,
      inlineKeyPem: authKind === "inline_key" ? inlineKeyPem.trim() || undefined : undefined,
      passphrase:
        authKind === "key" || authKind === "inline_key"
          ? passphrase || undefined
          : undefined,
      password:
        authKind === "password" || authKind === "keyboard_interactive"
          ? password || undefined
          : undefined,
      regionTag: regionTag.trim() || undefined,
      notes: notes.trim() || undefined,
      proxyUrl: proxyUrl.trim() || undefined,
      jumpHostIds: jumpHostIds.map((id) => id.trim()),
      keepaliveSecs: Math.max(0, Number.parseInt(keepaliveSecs, 10) || 25),
      termType: termType.trim() || "xterm-256color",
      enableCwdTracking: true,
      mcpAccess,
      status: editingHost?.status ?? "untested",
    };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    const res = buildDto();
    if (typeof res === "string") {
      setErrorMsg(res);
      return;
    }

    setSaving(true);
    try {
      await onSave(res, { select: true, silent: false });
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const runTest = async (targetId: string) => {
    setTesting(true);
    setTestResult(null);
    setErrorMsg("");
    try {
      const res = await riffwaveApi.opsTestConnection(targetId);
      setTestResult(res);
    } catch (err) {
      if (onMaybeHostKeyError(err, () => runTest(targetId))) {
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleTestConnection = async () => {
    const res = buildDto();
    if (typeof res === "string") {
      setErrorMsg(res);
      return;
    }
    setTesting(true);
    setTestResult(null);
    setErrorMsg("");
    try {
      // Save silently without switching selectedHostId or triggering background fetches.
      await onSave(res, { select: false, silent: true });
      await runTest(res.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setTesting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!editingHost) return;
    setDeleting(true);
    try {
      await onDelete(editingHost.id);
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
      className="rw-dialog w-[590px] max-w-[94vw] max-h-[86vh]"
      aria-labelledby="host-editor-title"
      onCancel={(e) => {
        e.preventDefault();
        if (draggingIndex !== null) {
          endDrag(false);
          return;
        }
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      {/* Screen-reader live region for drag/keyboard jump reordering */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      {/* Drop marker line rendered cleanly via fixed coordinates during drag */}
      {dropMarker && (
        <div
          aria-hidden="true"
          className="fixed pointer-events-none z-[60] flex items-center"
          style={{
            left: `${dropMarker.x}px`,
            top: `${dropMarker.y - 1}px`,
            width: `${dropMarker.w}px`,
          }}
        >
          <span
            className="w-2 h-2 rounded-full border-2 shrink-0 -ml-1"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--accent-primary)",
            }}
          />
          <span
            className="h-[2px] flex-1 rounded-full"
            style={{ backgroundColor: "var(--accent-primary)" }}
          />
        </div>
      )}

      <div
        className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-8 h-8 rounded-[var(--radius-sm)] border flex items-center justify-center shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
          >
            <Server className="w-4 h-4 text-[var(--accent-primary)]" />
          </div>
          <div className="min-w-0">
            <h1 id="host-editor-title" className="text-body font-semibold text-[var(--text-primary)] m-0">
              {editingHost ? tr("编辑远程服务器", "Edit Remote Server") : tr("添加远程服务器 / VPS", "Add Remote Server / VPS")}
            </h1>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              {tr(
                "凭据 AES-256-GCM 加密落盘 · 支持 PuTTY PPK、SSH Agent 与多跳跳板链",
                "AES-256-GCM encrypted credentials · PuTTY PPK, SSH Agent & multi-hop jump chains"
              )}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label={tr("关闭主机配置弹窗", "Close host configuration dialog")}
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
                {testResult.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <XCircle className="w-4 h-4 shrink-0" />}
                <span>
                  {testResult.ok
                    ? tr(`连接成功（${testResult.latencyMs} ms）`, `Connected (${testResult.latencyMs} ms)`)
                    : testResult.error || tr("连接测试失败", "Connection test failed")}
                </span>
              </div>
              {(testResult.osBanner || testResult.fingerprint) && (
                <div className="font-mono-code text-caption text-[var(--text-secondary)] pl-6 space-y-0.5">
                  {testResult.osBanner && <div>{testResult.hostname ? `${testResult.hostname} · ` : ""}{testResult.osBanner}</div>}
                  {testResult.fingerprint && <div className="truncate">{testResult.fingerprint}</div>}
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-[1.4fr_1fr_0.9fr] gap-3">
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                {tr("服务器名称", "Server Name")} <span className="text-[var(--status-err)]">*</span>
              </span>
              <input
                ref={nameInputRef}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={tr("例如：新加坡主节点", "e.g. SG Prod Primary")}
                className="rw-input w-full"
              />
            </label>
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">{tr("分组", "Group")}</span>
              <input
                type="text"
                value={group}
                onChange={(e) => setGroup(e.target.value)}
                placeholder={tr("生产 / 测试", "Prod / Staging")}
                className="rw-input w-full"
              />
            </label>
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">{tr("标签", "Tag")}</span>
              <input
                type="text"
                value={regionTag}
                onChange={(e) => setRegionTag(e.target.value)}
                placeholder="SG / HK"
                className="rw-input w-full font-mono-code"
              />
            </label>
          </div>

          <div className="grid grid-cols-[1fr_104px] gap-3">
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                {tr("主机地址（IP 或域名）", "Host (IP or Domain)")} <span className="text-[var(--status-err)]">*</span>
              </span>
              <input
                type="text"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder={tr("203.0.113.10 或 prod.example.com", "203.0.113.10 or prod.example.com")}
                className="rw-input w-full font-mono-code"
              />
            </label>
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">{tr("端口", "Port")}</span>
              <input
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="rw-input w-full font-mono-code tabular-nums"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">{tr("SSH 用户名", "SSH Username")}</span>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="root / ubuntu / deploy"
                className="rw-input w-full font-mono-code"
              />
            </label>
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">{tr("认证方式", "Auth Method")}</span>
              <select
                value={authKind}
                onChange={(e) => setAuthKind(e.target.value as OpsAuthKind)}
                className="rw-input w-full"
              >
                <option value="key">{tr("SSH 私钥文件（OpenSSH / PEM / .ppk）", "SSH Key File (OpenSSH / PEM / .ppk)")}</option>
                <option value="inline_key">{tr("粘贴私钥内容（OpenSSH / PEM / PPK）", "Paste Private Key (OpenSSH / PEM / PPK)")}</option>
                <option value="agent">{tr("SSH Agent（OpenSSH / Bitwarden / 1Password）", "SSH Agent (OpenSSH / Bitwarden / 1Password)")}</option>
                <option value="password">{tr("密码认证（自动 PAM 回退）", "Password (with PAM fallback)")}</option>
                <option value="keyboard_interactive">{tr("交互式认证 (keyboard-interactive)", "Keyboard-Interactive")}</option>
              </select>
            </label>
          </div>

          {authKind === "key" && (
            <div className="space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-[1.5fr_1fr] gap-3">
                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] flex items-center gap-1">
                    <KeyRound className="w-3.5 h-3.5" />
                    {tr("本机私钥路径", "Private Key Path")}
                  </span>
                  <input
                    type="text"
                    value={keyPath}
                    onChange={(e) => setKeyPath(e.target.value)}
                    placeholder={tr("~/.ssh/id_ed25519 或 ~/.ssh/key.ppk", "~/.ssh/id_ed25519 or ~/.ssh/key.ppk")}
                    className="rw-input w-full font-mono-code"
                  />
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] block">{tr("私钥密码短语（可选）", "Passphrase (Optional)")}</span>
                  <input
                    type="password"
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                    placeholder={editingHost?.hasPassphrase ? tr("留空保持不变", "Leave blank to keep") : tr("无加密可留空", "Leave blank if unencrypted")}
                    className="rw-input w-full font-mono-code"
                  />
                </label>
              </div>
              {isPpkFilePath && (
                <div
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-caption"
                  style={{
                    backgroundColor: "var(--accent-cyan-soft)",
                    color: "var(--accent-cyan)",
                  }}
                >
                  <KeyRound className="w-3 h-3 shrink-0" />
                  {tr("原生内存解密 PuTTY PPK v2/v3，不落盘", "In-memory PuTTY PPK v2/v3 decryption (never written to disk)")}
                </div>
              )}
            </div>
          )}

          {authKind === "inline_key" && (
            <div className="space-y-2.5">
              <label className="space-y-1.5 block">
                <span className="text-footnote font-medium text-[var(--text-secondary)] flex items-center justify-between gap-2">
                  <span>{tr("OpenSSH / PEM / PuTTY PPK 私钥内容", "OpenSSH / PEM / PuTTY PPK Private Key")}</span>
                  {isPpkInline && (
                    <span
                      className="px-2 py-0.5 rounded text-caption font-normal"
                      style={{
                        backgroundColor: "var(--accent-cyan-soft)",
                        color: "var(--accent-cyan)",
                      }}
                    >
                      {tr("原生内存解密 PuTTY PPK v2/v3，不落盘", "In-memory PuTTY PPK v2/v3 decryption (never written to disk)")}
                    </span>
                  )}
                </span>
                <textarea
                  rows={4}
                  value={inlineKeyPem}
                  onChange={(e) => setInlineKeyPem(e.target.value)}
                  placeholder={tr("-----BEGIN OPENSSH PRIVATE KEY-----\n或 PuTTY-User-Key-File-3: ssh-ed25519", "-----BEGIN OPENSSH PRIVATE KEY-----\nor PuTTY-User-Key-File-3: ssh-ed25519")}
                  className="rw-input w-full font-mono-code text-caption"
                />
              </label>
              <label className="space-y-1.5 block">
                <span className="text-footnote font-medium text-[var(--text-secondary)] block">{tr("私钥密码短语（可选）", "Passphrase (Optional)")}</span>
                <input
                  type="password"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder={editingHost?.hasPassphrase ? tr("留空保持不变", "Leave blank to keep") : tr("无加密可留空", "Leave blank if unencrypted")}
                  className="rw-input w-full font-mono-code"
                />
              </label>
            </div>
          )}

          {authKind === "agent" && (
            <div
              className="rounded-[var(--radius-sm)] border p-3 space-y-2"
              style={{
                backgroundColor: "var(--bg-inset)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-footnote font-medium text-[var(--text-primary)] min-w-0">
                  <Fingerprint className="w-4 h-4 text-[var(--accent-cyan)] shrink-0" />
                  <span className="truncate">{tr("本机 SSH Agent 状态", "Local SSH Agent Status")}</span>
                  {agentStatus && (
                    <span
                      className="px-1.5 py-0.5 rounded text-micro font-mono-code shrink-0"
                      style={{
                        backgroundColor: agentStatus.available
                          ? agentStatus.keys.length > 0
                            ? "var(--status-ok-soft)"
                            : "var(--status-warn-soft)"
                          : "var(--status-err-soft)",
                        color: agentStatus.available
                          ? agentStatus.keys.length > 0
                            ? "var(--status-ok)"
                            : "var(--status-warn)"
                          : "var(--status-err)",
                      }}
                    >
                      {agentStatus.available
                        ? tr(`${agentStatus.keys.length} 把密钥`, `${agentStatus.keys.length} key(s)`)
                        : tr("未连接", "Disconnected")}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={probingAgent}
                  onClick={() => void probeAgent()}
                  className="rw-btn py-1 px-2 text-caption shrink-0"
                >
                  {probingAgent ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3 h-3" />
                  )}
                  {tr("重新探测", "Re-probe")}
                </button>
              </div>

              {probingAgent && !agentStatus ? (
                <div className="text-caption text-[var(--text-muted)]">{tr("正在探测 SSH Agent...", "Probing SSH Agent...")}</div>
              ) : agentStatus ? (
                <div className="space-y-1.5">
                  <div className="text-caption font-mono-code text-[var(--text-muted)] truncate">
                    {agentStatus.location}
                  </div>
                  {agentStatus.available && agentStatus.keys.length > 0 ? (
                    <ul className="space-y-1 max-h-28 overflow-y-auto rw-scroll">
                      {agentStatus.keys.map((k, idx) => (
                        <li
                          key={`${k.fingerprint}-${idx}`}
                          className="rounded-[var(--radius-xs)] border px-2 py-1 flex items-center justify-between gap-2 text-caption"
                          style={{
                            backgroundColor: "var(--bg-elevated)",
                            borderColor: "var(--border-subtle)",
                          }}
                        >
                          <div className="min-w-0">
                            <div className="text-[var(--text-primary)] truncate">
                              {k.comment || tr("未命名密钥", "Unnamed key")}
                            </div>
                            <div className="font-mono-code text-micro text-[var(--text-muted)] truncate">
                              {truncateFingerprint(k.fingerprint)}
                            </div>
                          </div>
                          <span
                            className="px-1.5 py-0.5 rounded text-micro font-mono-code shrink-0"
                            style={{
                              backgroundColor: "var(--bg-inset)",
                              color: "var(--text-secondary)",
                            }}
                          >
                            {k.algorithm}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div
                      className="text-caption"
                      style={{
                        color: agentStatus.available
                          ? "var(--status-warn)"
                          : "var(--status-err)",
                      }}
                    >
                      {agentStatus.error ||
                        tr(
                          "SSH Agent 已连接但未检测到密钥，请在 Bitwarden / 1Password 中添加密钥并确认密码库已解锁。",
                          "SSH Agent connected but no keys found. Add a key in Bitwarden / 1Password and ensure the vault is unlocked."
                        )}
                    </div>
                  )}
                  <div className="text-micro text-[var(--text-muted)]">
                    {tr(
                      "私钥不会离开 Agent；仅在服务器接受该公钥时才请求签名批准（最多尝试前 5 把密钥）。",
                      "Private keys never leave the Agent; signing is requested only when the server accepts a key (tries first 5)."
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          )}

          {(authKind === "password" || authKind === "keyboard_interactive") && (
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] flex items-center gap-1">
                <Lock className="w-3.5 h-3.5" />
                {tr("SSH 登录密码", "SSH Password")}
              </span>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={
                    editingHost?.hasPassword || editingHost?.password
                      ? tr("留空保持已加密保存的密码", "Leave blank to keep saved password")
                      : tr("输入远程服务器 SSH 登录密码", "Enter remote SSH password")
                  }
                  className="rw-input w-full pr-9 font-mono-code"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  aria-label={showPassword ? tr("隐藏密码", "Hide password") : tr("显示密码", "Show password")}
                >
                  {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </label>
          )}

          {/* Collapsible Advanced Network Section */}
          <div
            className="rounded-[var(--radius-sm)] border overflow-hidden"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="w-full px-3.5 py-2 flex items-center justify-between text-footnote font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <span>{tr("高级网络（多跳跳板链 / 出站代理 / 保活 / 备注）", "Advanced (Jump Chain / Proxy / Keepalive / Notes)")}</span>
                {jumpHostIds.length > 0 && (
                  <span
                    className="px-1.5 py-0.5 rounded text-micro font-mono-code tabular-nums"
                    style={{
                      backgroundColor: "var(--accent-cyan-soft)",
                      color: "var(--accent-cyan)",
                    }}
                  >
                    {tr(`${jumpHostIds.length} 跳`, `${jumpHostIds.length} hop(s)`)}
                  </span>
                )}
              </span>
              {showAdvanced ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
            </button>
            {showAdvanced && (
              <div className="px-3.5 pb-3.5 pt-2.5 space-y-3 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                {/* Multi-hop Jump Chain Reorderable Builder */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-caption font-medium text-[var(--text-secondary)]">
                      {tr("SSH 多跳跳板机链 (ProxyJump)", "SSH Jump Chain (ProxyJump)")}
                    </span>
                    <span className="text-micro text-[var(--text-muted)]">
                      {tr("从外到内依次跳转，第 1 跳最先连接", "Outer to inner order; hop 1 connects first")}
                    </span>
                  </div>

                  {/* Live Route Preview */}
                  {jumpHostIds.length > 0 && (
                    <div
                      className="rounded-[var(--radius-xs)] border px-2.5 py-1.5 flex items-center gap-1.5 flex-wrap text-micro font-mono-code"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        borderColor: "var(--border-subtle)",
                      }}
                    >
                      <span className="text-[var(--text-muted)]">{tr("本机", "Local")}</span>
                      {jumpHostIds.map((id, idx) => {
                        const missing = !hostById.has(id);
                        return (
                          <span key={`${id}-${idx}`} className="inline-flex items-center gap-1">
                            <ArrowRight className="w-3 h-3 text-[var(--text-faint)]" />
                            <span
                              className="px-1.5 py-0.5 rounded tabular-nums"
                              style={{
                                backgroundColor: missing
                                  ? "var(--status-err-soft)"
                                  : "var(--accent-cyan-soft)",
                                color: missing ? "var(--status-err)" : "var(--accent-cyan)",
                              }}
                            >
                              [{idx + 1}] {missing ? tr(`已删除 (${id})`, `Deleted (${id})`) : hostById.get(id)?.name}
                            </span>
                          </span>
                        );
                      })}
                      <ArrowRight className="w-3 h-3 text-[var(--text-faint)]" />
                      <span className="text-[var(--text-primary)] font-medium">
                        {name.trim() || host.trim() || tr("当前主机", "Target Host")}
                      </span>
                    </div>
                  )}

                  {/* Reorderable Ordered List */}
                  {jumpHostIds.length > 0 && (
                    <ol
                      ref={hopListRef}
                      className="relative space-y-1.5 list-none m-0 p-0"
                      aria-label={tr("跳板机连接顺序", "Jump host order")}
                    >
                      {jumpHostIds.map((hopId, index) => {
                        const isDragging = draggingIndex === index;
                        const missing = !hostById.has(hopId);
                        const rowOptions = jumpCandidates.filter(
                          (c) => c.id === hopId || !jumpHostIds.includes(c.id)
                        );
                        return (
                          <li
                            key={`${hopId}-${index}`}
                            ref={(el) => {
                              if (el) hopItemRefs.current.set(index, el);
                              else hopItemRefs.current.delete(index);
                            }}
                            className="grid items-center gap-2 rounded-[var(--radius-xs)] border px-2 py-1.5 transition-shadow"
                            style={{
                              gridTemplateColumns: "auto auto minmax(0, 1fr) auto",
                              backgroundColor: "var(--bg-elevated)",
                              borderColor: missing
                                ? "var(--status-err)"
                                : isDragging
                                  ? "var(--accent-primary)"
                                  : "var(--border-subtle)",
                              transform: isDragging
                                ? `translateY(${dragTranslateY}px) scale(1.01)`
                                : undefined,
                              zIndex: isDragging ? 20 : undefined,
                              position: isDragging ? "relative" : undefined,
                              boxShadow: isDragging ? "var(--shadow-card)" : undefined,
                              pointerEvents: isDragging ? "none" : undefined,
                              opacity: isDragging ? 0.96 : 1,
                            }}
                          >
                            <button
                              type="button"
                              ref={(el) => {
                                if (el) hopHandleRefs.current.set(index, el);
                                else hopHandleRefs.current.delete(index);
                              }}
                              onPointerDown={(e) => handleDragPointerDown(e, index)}
                              onPointerMove={handleDragPointerMove}
                              onPointerUp={handleDragPointerUp}
                              onLostPointerCapture={handleDragLostCapture}
                              onKeyDown={(e) => handleHandleKeyDown(e, index)}
                              className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]"
                              style={{
                                cursor: isDragging ? "grabbing" : "grab",
                                touchAction: "none",
                                WebkitUserSelect: "none",
                                userSelect: "none",
                              }}
                              title={tr("拖拽排序（或 Alt+↑/↓）", "Drag to reorder (or Alt+↑/↓)")}
                              aria-label={tr(
                                `拖拽调整第 ${index + 1} 跳「${describeHop(hopId)}」的顺序，可用 Alt+上下方向键`,
                                `Reorder hop ${index + 1} "${describeHop(hopId)}", use Alt+Up/Down`
                              )}
                            >
                              <GripVertical className="w-3.5 h-3.5" />
                            </button>

                            <span
                              className="w-5 h-5 rounded-[var(--radius-xs)] flex items-center justify-center text-micro font-mono-code tabular-nums shrink-0"
                              style={{
                                backgroundColor: missing
                                  ? "var(--status-err-soft)"
                                  : "var(--bg-inset)",
                                color: missing ? "var(--status-err)" : "var(--text-secondary)",
                              }}
                            >
                              {index + 1}
                            </span>

                            <select
                              value={hopId}
                              onChange={(e) => {
                                const nextId = e.target.value;
                                setJumpHostIds((prev) =>
                                  prev.map((id, i) => (i === index ? nextId : id))
                                );
                              }}
                              aria-label={tr(`第 ${index + 1} 跳跳板机`, `Jump host ${index + 1}`)}
                              className="rw-input w-full py-1 text-footnote min-w-0"
                            >
                              {missing && (
                                <option value={hopId}>
                                  {tr(`[已删除节点] ${hopId}`, `[Deleted] ${hopId}`)}
                                </option>
                              )}
                              {rowOptions.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.name} ({c.host}:{c.port})
                                </option>
                              ))}
                            </select>

                            <div className="flex items-center gap-0.5 shrink-0">
                              <button
                                type="button"
                                ref={(el) => {
                                  if (el) hopUpBtnRefs.current.set(index, el);
                                  else hopUpBtnRefs.current.delete(index);
                                }}
                                disabled={index === 0}
                                onClick={() => moveHop(index, index - 1, "up")}
                                className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                                title={tr("上移", "Move up")}
                                aria-label={tr(`将第 ${index + 1} 跳「${describeHop(hopId)}」上移`, `Move hop ${index + 1} "${describeHop(hopId)}" up`)}
                              >
                                <ArrowUp className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                ref={(el) => {
                                  if (el) hopDownBtnRefs.current.set(index, el);
                                  else hopDownBtnRefs.current.delete(index);
                                }}
                                disabled={index === jumpHostIds.length - 1}
                                onClick={() => moveHop(index, index + 1, "down")}
                                className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                                title={tr("下移", "Move down")}
                                aria-label={tr(`将第 ${index + 1} 跳「${describeHop(hopId)}」下移`, `Move hop ${index + 1} "${describeHop(hopId)}" down`)}
                              >
                                <ArrowDown className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setJumpHostIds((prev) => prev.filter((_, i) => i !== index));
                                  announce(tr(`已移除跳板机「${describeHop(hopId)}」`, `Removed jump host "${describeHop(hopId)}"`));
                                }}
                                className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] cursor-pointer"
                                title={tr("移除", "Remove")}
                                aria-label={tr(`移除第 ${index + 1} 跳「${describeHop(hopId)}」`, `Remove hop ${index + 1} "${describeHop(hopId)}"`)}
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  )}

                  {/* Add Hop Row */}
                  <div className="flex items-center gap-2">
                    <select
                      value={newHopSelection}
                      onChange={(e) => setNewHopSelection(e.target.value)}
                      disabled={availableToAdd.length === 0 || jumpHostIds.length >= MAX_JUMP_HOPS}
                      aria-label={tr("选择要添加的跳板机", "Select jump host to add")}
                      className="rw-input flex-1 min-w-0 py-1 text-footnote"
                    >
                      {availableToAdd.length === 0 ? (
                        <option value="">
                          {jumpCandidates.length === 0
                            ? tr("暂无其他主机可作为跳板机", "No other hosts available")
                            : tr("已添加全部可用主机", "All available hosts added")}
                        </option>
                      ) : (
                        availableToAdd.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name} ({c.host}:{c.port})
                          </option>
                        ))
                      )}
                    </select>
                    <button
                      type="button"
                      disabled={availableToAdd.length === 0 || jumpHostIds.length >= MAX_JUMP_HOPS}
                      onClick={handleAddHop}
                      className="rw-btn py-1 px-2.5 text-footnote shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                      {tr("添加跳板节点", "Add Hop")}
                    </button>
                  </div>
                </div>

                <label className="space-y-1 block">
                  <span className="text-caption text-[var(--text-secondary)]">{tr("出站代理 URL（可选）", "Outbound Proxy URL (Optional)")}</span>
                  <input
                    type="text"
                    value={proxyUrl}
                    onChange={(e) => setProxyUrl(e.target.value)}
                    placeholder={tr("socks5://127.0.0.1:1080 或 http://...", "socks5://127.0.0.1:1080 or http://...")}
                    className="rw-input w-full font-mono-code text-footnote"
                  />
                </label>

                <div className="grid grid-cols-2 gap-3">
                  <label className="space-y-1 block">
                    <span className="text-caption text-[var(--text-secondary)]">{tr("心跳保活间隔（秒）", "Keepalive Interval (s)")}</span>
                    <input
                      type="number"
                      min={0}
                      max={300}
                      value={keepaliveSecs}
                      onChange={(e) => setKeepaliveSecs(e.target.value)}
                      className="rw-input w-full font-mono-code tabular-nums text-footnote"
                    />
                  </label>
                  <label className="space-y-1 block">
                    <span className="text-caption text-[var(--text-secondary)]">{tr("终端类型 TERM", "Terminal Type (TERM)")}</span>
                    <input
                      type="text"
                      value={termType}
                      onChange={(e) => setTermType(e.target.value)}
                      className="rw-input w-full font-mono-code text-footnote"
                    />
                  </label>
                </div>

                <label className="space-y-1 block">
                  <span className="text-caption text-[var(--text-secondary)]">{tr("备注", "Notes")}</span>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder={tr("负责人、用途或注意事项", "Owner, purpose, or caveats")}
                    className="rw-input w-full text-footnote"
                  />
                </label>

                <label className="flex items-center justify-between gap-3 pt-1 cursor-pointer">
                  <div className="min-w-0">
                    <div className="text-caption font-medium text-[var(--text-primary)]">
                      {tr("允许 MCP 自动化访问此主机", "Allow MCP Access to This Host")}
                    </div>
                    <div className="text-micro text-[var(--text-muted)]">
                      {tr(
                        "关闭后，MCP 客户端无法查看或连接此主机，也无法将其用作跳板机",
                        "When off, MCP clients cannot view, connect to, or jump through this host"
                      )}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    className="rw-switch"
                    checked={mcpAccess}
                    onChange={(e) => setMcpAccess(e.target.checked)}
                    {...({ switch: "" } as Record<string, string>)}
                  />
                </label>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div
          className="px-5 py-3 border-t flex items-center justify-between gap-2 flex-wrap shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-1.5">
            {editingHost &&
              (confirmDelete ? (
                <>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => void handleConfirmDelete()}
                    className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
                  >
                    {deleting ? tr("删除中...", "Deleting...") : tr("确认删除", "Confirm Delete")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="rw-btn rw-btn-ghost text-[var(--status-err)] py-1 px-2 text-footnote"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {tr("删除", "Delete")}
                </button>
              ))}
          </div>

          <div className="flex items-center gap-2">
            {isTauri && (
              <button
                type="button"
                disabled={testing || saving}
                onClick={() => void handleTestConnection()}
                className="rw-btn"
              >
                {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PlugZap className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />}
                {testing ? tr("测试中...", "Testing...") : tr("测试连接", "Test Connection")}
              </button>
            )}
            <button type="button" onClick={onClose} className="rw-btn">
              {tr("取消", "Cancel")}
            </button>
            <button type="submit" disabled={saving} className="rw-btn rw-btn-primary">
              {saving ? tr("保存中...", "Saving...") : editingHost ? tr("保存修改", "Save Changes") : tr("添加服务器", "Add Server")}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
