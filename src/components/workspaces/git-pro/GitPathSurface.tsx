// 文件列表共享路径悬浮提示和复制菜单，避免为每一个虚拟行注册全局事件。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Copy, FileText, FolderOpen } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { gitAbsolutePath } from "./gitTreeModel";

export function PathCopyActions({
  path,
  folder,
  close,
}: {
  path: string;
  folder?: boolean;
  close: () => void;
}) {
  const { gitStatus, workspacePath, notify } = useWorkbench();
  const root = gitStatus?.repoRoot || workspacePath;
  const actions = [
    { label: "复制相对路径", value: path, Icon: Copy },
    { label: "复制绝对路径", value: gitAbsolutePath(root, path), Icon: FolderOpen },
    { label: folder ? "复制文件夹名" : "复制文件名", value: path.split(/[\\/]/).pop()!, Icon: FileText },
  ];
  return (
    <>
      {actions.map(({ label, value, Icon }) => (
        <button
          type="button"
          key={label}
          className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] cursor-pointer"
          onClick={async () => {
            close();
            try {
              await navigator.clipboard.writeText(value);
              notify("info", "已" + label, value);
            } catch {
              notify("warn", "无法写入剪贴板", value);
            }
          }}
        >
          <Icon className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          {label}
        </button>
      ))}
    </>
  );
}

interface Popup {
  anchor: HTMLElement;
  path: string;
  x: number;
  y: number;
  menu: boolean;
}

function PathPopup({ popup, close }: { popup: Popup; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const { gitStatus, workspacePath } = useWorkbench();
  const root = gitStatus?.repoRoot || workspacePath;
  const { anchor, path, x, y, menu } = popup;
  const { oldPath, gitFolder } = anchor.dataset;
  useLayoutEffect(() => {
    const el = ref.current!;
    const rect = el.getBoundingClientRect();
    const top =
      y + rect.height < innerHeight - 6
        ? y
        : (menu ? y : anchor.getBoundingClientRect().top - 4) - rect.height;
    el.style.left = Math.max(6, Math.min(innerWidth - rect.width - 6, x)) + "px";
    el.style.top = Math.max(6, top) + "px";
  }, [popup]);
  return createPortal(
    <div
      ref={ref}
      role={menu ? "menu" : "tooltip"}
      onPointerDown={(e) => e.stopPropagation()}
      className={`fixed z-[9999] rounded-[var(--radius-md)] border bg-[var(--bg-elevated)] border-[var(--border-default)] text-[var(--text-primary)] text-footnote ${menu ? "w-48 p-1" : "pointer-events-none max-w-[min(640px,90vw)] px-2.5 py-1.5 font-mono-code whitespace-pre-wrap [overflow-wrap:anywhere]"}`}
      style={{ boxShadow: "var(--shadow-popover)" }}
    >
      {menu ? (
        <PathCopyActions path={path} folder={gitFolder !== undefined} close={close} />
      ) : (
        <>
          {oldPath && oldPath !== path && (
            <div className="text-[var(--text-muted)]">{gitAbsolutePath(root, oldPath)} →</div>
          )}
          {gitAbsolutePath(root, path)}
        </>
      )}
    </div>,
    anchor.closest("dialog[open]") ?? document.body,
  );
}

export function GitPathSurface({ children }: { children: ReactNode }) {
  const [popup, setPopup] = useState<Popup | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const current = useRef<HTMLElement | null>(null);
  const clear = () => {
    clearTimeout(timer.current);
    current.current = null;
    setPopup(null);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!popup) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") clear();
    };
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", clear);
    window.addEventListener("blur", clear);
    window.addEventListener("scroll", clear, true);
    window.addEventListener("resize", clear);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("pointerdown", clear);
      window.removeEventListener("blur", clear);
      window.removeEventListener("scroll", clear, true);
      window.removeEventListener("resize", clear);
    };
  }, [popup]);
  return (
    <div
      className="contents"
      onMouseOver={(e) => {
        if (popup?.menu) return;
        const target = e.target as HTMLElement;
        const anchor = target.closest<HTMLElement>("[data-git-path]");
        if (!anchor || target.closest("label, [title], input, pre, select, textarea")) {
          if (current.current) clear();
          return;
        }
        if (current.current === anchor) return;
        clear();
        current.current = anchor;
        const x = e.clientX;
        const path = anchor.dataset.gitPath!;
        timer.current = window.setTimeout(() => {
          if (anchor.matches(":hover") && anchor.dataset.gitPath === path)
            setPopup({ anchor, path, x, y: anchor.getBoundingClientRect().bottom + 4, menu: false });
        }, 120);
      }}
      onMouseOut={(e) => {
        if (!current.current || popup?.menu) return;
        if (!(e.relatedTarget instanceof Node) || !current.current.contains(e.relatedTarget)) clear();
      }}
      onPointerDown={() => {
        if (!popup?.menu) clear();
      }}
      onContextMenu={(e) => {
        if (e.defaultPrevented || (e.target as HTMLElement).closest("pre, input, select, textarea")) return;
        const anchor = (e.target as HTMLElement).closest<HTMLElement>("[data-git-path]");
        if (!anchor) return;
        e.preventDefault();
        clearTimeout(timer.current);
        setPopup({ anchor, path: anchor.dataset.gitPath!, x: e.clientX, y: e.clientY, menu: true });
      }}
    >
      {children}
      {popup && <PathPopup popup={popup} close={clear} />}
    </div>
  );
}
