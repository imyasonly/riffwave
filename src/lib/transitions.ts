let activeSeq = 0;

/**
 * Runs a state mutation inside the View Transitions API when supported and
 * prefers-reduced-motion is not enabled. Falls back cleanly to a synchronous call.
 */
export function runViewTransition(
  fn: () => void,
  opts?: { kind?: "fade" | "theme" }
): void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    fn();
    return;
  }
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => { finished: Promise<void> };
  };
  if (reduced || typeof doc.startViewTransition !== "function") {
    fn();
    return;
  }

  const seq = ++activeSeq;
  const kind = opts?.kind ?? "fade";
  document.documentElement.setAttribute("data-vt", kind);
  try {
    const vt = doc.startViewTransition(fn);
    void vt.finished.finally(() => {
      if (activeSeq === seq) {
        document.documentElement.removeAttribute("data-vt");
      }
    });
  } catch {
    if (activeSeq === seq) {
      document.documentElement.removeAttribute("data-vt");
    }
    fn();
  }
}
