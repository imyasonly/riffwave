import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  CHORD_SEQUENCE_WINDOW_MS,
  DOUBLE_SHIFT_CHORD,
  DOUBLE_SHIFT_WINDOW_MS,
  KEYMAP_ACTION_MAP,
  KEYMAP_ACTIONS,
  KEYMAP_PRESETS,
  PRESET_BINDINGS,
  detectKeymapConflicts,
  eventToStroke,
  exportKeymapJson,
  formatChord,
  loadKeymapState,
  parseImportedKeymap,
  resolveKeymapBindings,
  saveKeymapState,
  type KeymapActionId,
  type KeymapConflict,
  type KeymapImportResult,
  type KeymapPresetId,
  type PresetBindingsTable,
} from "@/lib/keymap";

export type KeymapActionHandler = (event: KeyboardEvent) => boolean | void;

export interface KeymapContextValue {
  presetId: KeymapPresetId;
  presetName: string;
  presetShortName: string;
  setPresetId: (presetId: KeymapPresetId) => void;
  overrides: Partial<Record<KeymapActionId, string[]>>;
  bindings: PresetBindingsTable;
  conflicts: KeymapConflict[];
  getBinding: (actionId: KeymapActionId) => string[];
  formatShortcut: (actionId: KeymapActionId) => string;
  isCustomized: (actionId: KeymapActionId) => boolean;
  setOverride: (actionId: KeymapActionId, chords: string[]) => void;
  resetAction: (actionId: KeymapActionId) => void;
  resetAll: () => void;
  subscribeAction: (actionId: KeymapActionId, handler: KeymapActionHandler) => () => void;
  keymapModalOpen: boolean;
  openKeymapModal: () => void;
  closeKeymapModal: () => void;
  exportJson: () => string;
  importBindings: (rawText: string, mode?: "replace" | "merge") => KeymapImportResult;
}

const KeymapContext = createContext<KeymapContextValue | null>(null);

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true'], [contenteditable='']"));
}

function hasOpenModalDialog(): boolean {
  return Boolean(
    document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')
  );
}

export function KeymapProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState(() => loadKeymapState());
  const [keymapModalOpen, setKeymapModalOpen] = useState(false);

  const subscribersRef = useRef<Map<KeymapActionId, Set<KeymapActionHandler>>>(new Map());
  const pendingPrefixRef = useRef<{ stroke: string; expiresAt: number } | null>(null);
  const shiftTapRef = useRef<{ lastTapAt: number; cleanDown: boolean; downAt: number }>({
    lastTapAt: 0,
    cleanDown: false,
    downAt: 0,
  });

  useEffect(() => {
    saveKeymapState(state);
  }, [state]);

  const bindings = useMemo(
    () => resolveKeymapBindings(state.presetId, state.overrides),
    [state.presetId, state.overrides]
  );

  const conflicts = useMemo(() => detectKeymapConflicts(bindings), [bindings]);

  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;

  const presetMeta = useMemo(
    () => KEYMAP_PRESETS.find((p) => p.id === state.presetId) ?? KEYMAP_PRESETS[0],
    [state.presetId]
  );

  const setPresetId = useCallback((presetId: KeymapPresetId) => {
    if (!(presetId in PRESET_BINDINGS)) return;
    pendingPrefixRef.current = null;
    setState({ presetId, overrides: {} });
  }, []);

  const setOverride = useCallback((actionId: KeymapActionId, chords: string[]) => {
    setState((prev) => {
      const presetChords = PRESET_BINDINGS[prev.presetId][actionId];
      const unique = Array.from(new Set(chords.filter(Boolean)));
      const matchesPreset =
        unique.length === presetChords.length && unique.every((c, i) => c === presetChords[i]);
      const nextOverrides = { ...prev.overrides };
      if (matchesPreset) {
        delete nextOverrides[actionId];
      } else {
        nextOverrides[actionId] = unique;
      }
      return { ...prev, overrides: nextOverrides };
    });
  }, []);

  const resetAction = useCallback((actionId: KeymapActionId) => {
    setState((prev) => {
      if (!(actionId in prev.overrides)) return prev;
      const nextOverrides = { ...prev.overrides };
      delete nextOverrides[actionId];
      return { ...prev, overrides: nextOverrides };
    });
  }, []);

  const resetAll = useCallback(() => {
    pendingPrefixRef.current = null;
    setState((prev) => ({ ...prev, overrides: {} }));
  }, []);

  const isCustomized = useCallback(
    (actionId: KeymapActionId) => actionId in state.overrides,
    [state.overrides]
  );

  const getBinding = useCallback(
    (actionId: KeymapActionId) => bindings[actionId] ?? [],
    [bindings]
  );

  const formatShortcut = useCallback(
    (actionId: KeymapActionId) => {
      const list = bindings[actionId];
      if (!list || list.length === 0) return "";
      return formatChord(list[0]);
    },
    [bindings]
  );

  const openKeymapModal = useCallback(() => setKeymapModalOpen(true), []);
  const closeKeymapModal = useCallback(() => setKeymapModalOpen(false), []);

  const subscribeAction = useCallback(
    (actionId: KeymapActionId, handler: KeymapActionHandler) => {
      let set = subscribersRef.current.get(actionId);
      if (!set) {
        set = new Set<KeymapActionHandler>();
        subscribersRef.current.set(actionId, set);
      }
      set.add(handler);
      return () => {
        const cur = subscribersRef.current.get(actionId);
        if (!cur) return;
        cur.delete(handler);
        if (cur.size === 0) {
          subscribersRef.current.delete(actionId);
        }
      };
    },
    []
  );

  const dispatchAction = useCallback((actionId: KeymapActionId, event: KeyboardEvent): boolean => {
    const def = KEYMAP_ACTION_MAP[actionId];
    if (!def) return false;
    const inEditable = isEditableElement(event.target);
    if (inEditable && !def.allowInInput) return false;

    const handlers = subscribersRef.current.get(actionId);
    if (!handlers || handlers.size === 0) return false;

    let handled = false;
    // Iterate in reverse registration order so nested/active workspaces get first claim
    const list = Array.from(handlers).reverse();
    for (const handler of list) {
      const res = handler(event);
      if (res !== false) {
        handled = true;
        break;
      }
    }
    return handled;
  }, []);

  // Always wire workbench.keymapSettings inside KeymapProvider
  useEffect(() => {
    return subscribeAction("workbench.keymapSettings", () => {
      setKeymapModalOpen(true);
    });
  }, [subscribeAction]);

  // Global keyboard listener + reliable Double-Shift + 2-stroke chord sequence support
  useEffect(() => {
    const findMatchingActions = (chord: string): KeymapActionId[] => {
      const table = bindingsRef.current;
      const matched: KeymapActionId[] = [];
      for (const action of KEYMAP_ACTIONS) {
        if (table[action.id]?.includes(chord)) {
          matched.push(action.id);
        }
      }
      return matched;
    };

    const hasSequencePrefix = (stroke: string, target: EventTarget | null): boolean => {
      // Never swallow shell shortcuts (e.g. Ctrl+K kill-to-EOL) inside terminals
      if (target instanceof Element && target.closest(".xterm")) return false;
      const inEditable = isEditableElement(target);
      const table = bindingsRef.current;
      const prefix = `${stroke} `;
      for (const action of KEYMAP_ACTIONS) {
        if (inEditable && !action.allowInInput) continue;
        if (table[action.id]?.some((c) => c !== DOUBLE_SHIFT_CHORD && c.startsWith(prefix))) {
          return true;
        }
      }
      return false;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      // 终端内优先把标准控制键 (Ctrl+A..Z) 交给当前 PTY，避免劫持 readline / vim / tmux；
      // 仅保留终端开关、Ctrl+, 设置、以及带 Alt/Shift 组合的全局切换快捷键。
      if (e.target instanceof Element && e.target.closest(".xterm")) {
        const isPlainCtrlLetter =
          (e.ctrlKey || e.metaKey) &&
          !e.altKey &&
          !e.shiftKey &&
          /^[a-z]$/i.test(e.key);
        if (isPlainCtrlLetter) {
          pendingPrefixRef.current = null;
          return;
        }
      }
      if (hasOpenModalDialog()) {
        pendingPrefixRef.current = null;
        shiftTapRef.current.cleanDown = false;
        return;
      }

      // Track clean Shift press for Double-Shift detection
      if (e.key === "Shift") {
        if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) {
          shiftTapRef.current.cleanDown = false;
          return;
        }
        shiftTapRef.current.cleanDown = true;
        shiftTapRef.current.downAt = performance.now();
        return;
      }

      // Any non-Shift key invalidates Double-Shift sequence
      shiftTapRef.current.cleanDown = false;
      shiftTapRef.current.lastTapAt = 0;

      const stroke = eventToStroke(e);
      if (!stroke) return;

      const now = performance.now();
      const pending = pendingPrefixRef.current;

      // 1) Check 2-step sequence completion (e.g. Ctrl+K Ctrl+S)
      if (pending && now <= pending.expiresAt) {
        pendingPrefixRef.current = null;
        const seqChord = `${pending.stroke} ${stroke}`;
        const seqMatches = findMatchingActions(seqChord);
        if (seqMatches.length > 0) {
          let handled = false;
          for (const id of seqMatches) {
            if (dispatchAction(id, e)) handled = true;
          }
          if (handled) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
        }
      } else if (pending) {
        pendingPrefixRef.current = null;
      }

      // 2) Check exact single-stroke matches first
      const directMatches = findMatchingActions(stroke);
      if (directMatches.length > 0) {
        let handled = false;
        for (const id of directMatches) {
          if (dispatchAction(id, e)) handled = true;
        }
        if (handled) {
          e.preventDefault();
          return;
        }
      }

      // 3) If stroke is a prefix of any 2-step sequence, arm the buffer
      if (hasSequencePrefix(stroke, e.target)) {
        pendingPrefixRef.current = {
          stroke,
          expiresAt: now + CHORD_SEQUENCE_WINDOW_MS,
        };
        e.preventDefault();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== "Shift") return;
      if (hasOpenModalDialog()) {
        shiftTapRef.current.cleanDown = false;
        shiftTapRef.current.lastTapAt = 0;
        return;
      }
      const st = shiftTapRef.current;
      if (!st.cleanDown) return;
      st.cleanDown = false;

      const now = performance.now();
      // Ignore very long holds of Shift (> 350ms)
      if (now - st.downAt > 350) {
        st.lastTapAt = 0;
        return;
      }

      if (st.lastTapAt > 0 && now - st.lastTapAt <= DOUBLE_SHIFT_WINDOW_MS) {
        st.lastTapAt = 0;
        const matches = findMatchingActions(DOUBLE_SHIFT_CHORD);
        let handled = false;
        for (const id of matches) {
          if (dispatchAction(id, e)) handled = true;
        }
        if (handled) {
          e.preventDefault();
        }
      } else {
        st.lastTapAt = now;
      }
    };

    const onBlur = () => {
      pendingPrefixRef.current = null;
      shiftTapRef.current = { lastTapAt: 0, cleanDown: false, downAt: 0 };
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [dispatchAction]);

  const exportJson = useCallback(
    () => exportKeymapJson(state.presetId, state.overrides),
    [state.presetId, state.overrides]
  );

  const importBindings = useCallback(
    (rawText: string, mode: "replace" | "merge" = "merge"): KeymapImportResult => {
      const result = parseImportedKeymap(rawText);
      if (!result.ok) return result;
      setState((prev) => {
        const nextPreset = result.presetId ?? prev.presetId;
        const nextOverrides =
          mode === "replace"
            ? { ...result.overrides }
            : { ...prev.overrides, ...result.overrides };
        return {
          presetId: nextPreset,
          overrides: nextOverrides,
        };
      });
      return result;
    },
    []
  );

  const value = useMemo<KeymapContextValue>(
    () => ({
      presetId: state.presetId,
      presetName: presetMeta.name,
      presetShortName: presetMeta.shortName,
      setPresetId,
      overrides: state.overrides,
      bindings,
      conflicts,
      getBinding,
      formatShortcut,
      isCustomized,
      setOverride,
      resetAction,
      resetAll,
      subscribeAction,
      keymapModalOpen,
      openKeymapModal,
      closeKeymapModal,
      exportJson,
      importBindings,
    }),
    [
      state.presetId,
      state.overrides,
      presetMeta.name,
      presetMeta.shortName,
      setPresetId,
      bindings,
      conflicts,
      getBinding,
      formatShortcut,
      isCustomized,
      setOverride,
      resetAction,
      resetAll,
      subscribeAction,
      keymapModalOpen,
      openKeymapModal,
      closeKeymapModal,
      exportJson,
      importBindings,
    ]
  );

  return <KeymapContext.Provider value={value}>{children}</KeymapContext.Provider>;
}

export function useKeymap(): KeymapContextValue {
  const ctx = useContext(KeymapContext);
  if (!ctx) throw new Error("useKeymap must be used inside KeymapProvider");
  return ctx;
}
