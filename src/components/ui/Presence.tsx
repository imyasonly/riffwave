import { useEffect, useRef, useState, type ReactNode } from "react";

export interface PresenceProps {
  present: boolean;
  className?: string;
  timeoutMs?: number;
  children: ReactNode;
}

/**
 * Keeps children mounted while an exit animation runs by toggling
 * data-state="open" | "closed" and unmounting on animationend/transitionend
 * (with a timeout fallback for reduced-motion or un-animated nodes).
 */
export function Presence({
  present,
  className = "",
  timeoutMs = 260,
  children,
}: PresenceProps) {
  const [rendered, setRendered] = useState(present);
  const [state, setState] = useState<"open" | "closed">(present ? "open" : "closed");
  const nodeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (present) {
      setRendered(true);
      const id = requestAnimationFrame(() => setState("open"));
      return () => cancelAnimationFrame(id);
    }
    setState("closed");
    const timer = window.setTimeout(() => setRendered(false), timeoutMs);
    return () => window.clearTimeout(timer);
  }, [present, timeoutMs]);

  if (!rendered) return null;

  return (
    <div
      ref={nodeRef}
      data-state={state}
      className={className}
      onAnimationEnd={(e) => {
        if (e.target === nodeRef.current && state === "closed") {
          setRendered(false);
        }
      }}
      onTransitionEnd={(e) => {
        if (e.target === nodeRef.current && state === "closed") {
          setRendered(false);
        }
      }}
    >
      {children}
    </div>
  );
}
