import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Settings } from "lucide-react";
import {
  pickRandomSummonEffect,
  pickRandomVanishEffect,
  type ModuleFxEffectId,
  type SummonEffectId,
  type VanishBurstRequest,
  type VanishEffectId,
} from "@/components/layout/moduleFxTypes";

const LazyModuleVanishFx = lazy(() =>
  import("@/components/layout/ModuleVanishFx").then((m) => ({ default: m.ModuleVanishFx }))
);
import { Tooltip } from "@/components/ui";
import { useKeymap } from "@/context/KeymapContext";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import {
  ALL_RAIL_MODULES,
  getRailModuleMeta,
  workspaceToRailModule,
  type RailModuleId,
} from "@/lib/modules";

type ItemPhase =
  | "idle"
  | "pre-expand"
  | "expanding"
  | "summoning"
  | "bursting"
  | "collapsing";

interface DisplayRailItem {
  id: RailModuleId;
  phase: ItemPhase;
  effectId?: ModuleFxEffectId;
}

const ITEM_HEIGHT = 48;
const ITEM_GAP = 4;

export function IconRail() {
  const { formatShortcut } = useKeymap();
  const {
    activeTab,
    setActiveTab,
    enabledModules,
    railHidden,
    settingsOpen,
    settingsSessionInitialModules,
    pendingModuleTransition,
    completeModuleTransition,
    launchpadOpen,
    totalGitChangesCount,
    totalGitConflictCount,
    activeDiagnostic,
    openSettings,
  } = useWorkbench();
  const { tr } = useI18n();

  const shellRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Map<RailModuleId, HTMLButtonElement>>(new Map());
  const timersRef = useRef<number[]>([]);
  const rafsRef = useRef<number[]>([]);
  const handledTransitionRef = useRef<number>(0);

  const [displayItems, setDisplayItems] = useState<DisplayRailItem[]>(() =>
    enabledModules.map((id) => ({ id, phase: "idle" }))
  );
  const [bursts, setBursts] = useState<VanishBurstRequest[]>([]);

  const clearScheduled = useCallback(() => {
    for (const tid of timersRef.current) {
      window.clearTimeout(tid);
    }
    timersRef.current = [];
    for (const rid of rafsRef.current) {
      cancelAnimationFrame(rid);
    }
    rafsRef.current = [];
  }, []);

  useEffect(() => clearScheduled, [clearScheduled]);

  // Apply native `inert` when collapsed so keyboard Tab skips hidden rail icons
  useEffect(() => {
    const el = shellRef.current;
    if (!el) return;
    if (railHidden) {
      el.setAttribute("inert", "");
    } else {
      el.removeAttribute("inert");
    }
  }, [railHidden]);

  // While Settings is open, display ONLY `settingsSessionInitialModules`:
  // - Toggled-off modules stay parked (dimmed) awaiting post-close vanish VFX.
  // - Toggled-on modules wait offstage awaiting post-close slot expansion + summon VFX.
  useEffect(() => {
    if (settingsOpen) {
      clearScheduled();
      setDisplayItems(
        ALL_RAIL_MODULES.filter((id) =>
          settingsSessionInitialModules.includes(id)
        ).map((id) => ({
          id,
          phase: "idle",
        }))
      );
      return;
    }

    if (!pendingModuleTransition) {
      setDisplayItems(enabledModules.map((id) => ({ id, phase: "idle" })));
    }
  }, [
    settingsOpen,
    settingsSessionInitialModules,
    enabledModules,
    pendingModuleTransition,
    clearScheduled,
  ]);

  // Play randomized Vanish (removals) and Summon (additions) VFX strictly after Settings closes
  useEffect(() => {
    if (!pendingModuleTransition) return;
    if (handledTransitionRef.current === pendingModuleTransition.id) return;
    handledTransitionRef.current = pendingModuleTransition.id;

    const { id: transitionId, removed, added, wasRailHidden } =
      pendingModuleTransition;
    const reduced =
      typeof window !== "undefined" &&
      Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);

    clearScheduled();

    const addedSet = new Set<RailModuleId>(added);
    const beforeSet = new Set<RailModuleId>([
      ...enabledModules.filter((m) => !addedSet.has(m)),
      ...removed,
    ]);
    setDisplayItems(
      ALL_RAIL_MODULES.filter((m) => beforeSet.has(m)).map((m) => ({
        id: m,
        phase: "idle",
      }))
    );

    const settleDelay = reduced ? 20 : 90;
    const staggerStep = reduced ? 40 : 140;
    const burstHoldMs = reduced ? 140 : 500;
    const collapseMs = reduced ? 80 : 220;
    const expandMs = reduced ? 70 : 190;
    const summonHoldMs = reduced ? 160 : 640;

    let afterRemovalsDelay = 0;

    // Phase 1: Removals (random Vanish VFX + slot collapse)
    if (removed.length > 0) {
      const usedVanish: VanishEffectId[] = [];
      removed.forEach((modId, idx) => {
        const startAt = settleDelay + idx * staggerStep;
        const startTimer = window.setTimeout(() => {
          const effectId = pickRandomVanishEffect(usedVanish);
          usedVanish.push(effectId);

          const btn = buttonRefs.current.get(modId);
          const rawRect = btn?.getBoundingClientRect();

          setDisplayItems((prev) =>
            prev.map((item) =>
              item.id === modId ? { ...item, phase: "bursting", effectId } : item
            )
          );

          if (!reduced && rawRect && rawRect.width > 4 && rawRect.height > 4) {
            const meta = getRailModuleMeta(modId);
            const burstKey = `${transitionId}-v-${modId}-${Date.now()}`;
            setBursts((prev) => [
              ...prev,
              {
                key: burstKey,
                kind: "vanish",
                effectId,
                rect: {
                  left: rawRect.left,
                  top: rawRect.top,
                  width: rawRect.width,
                  height: rawRect.height,
                },
                shortLabel: meta.shortLabel,
              },
            ]);
          }

          const collapseTimer = window.setTimeout(() => {
            setDisplayItems((prev) =>
              prev.map((item) =>
                item.id === modId ? { ...item, phase: "collapsing" } : item
              )
            );
          }, burstHoldMs);
          timersRef.current.push(collapseTimer);

          const removeTimer = window.setTimeout(() => {
            setDisplayItems((prev) => prev.filter((item) => item.id !== modId));
            if (idx === removed.length - 1 && added.length === 0) {
              completeModuleTransition(transitionId);
            }
          }, burstHoldMs + collapseMs);
          timersRef.current.push(removeTimer);
        }, startAt);

        timersRef.current.push(startTimer);
      });

      afterRemovalsDelay =
        settleDelay +
        (removed.length - 1) * staggerStep +
        burstHoldMs +
        collapseMs;
    }

    // Phase 2: Additions (smooth slot expansion + random Summon VFX)
    if (added.length > 0) {
      const addStartDelay =
        removed.length > 0
          ? afterRemovalsDelay + (reduced ? 20 : 40)
          : wasRailHidden
            ? reduced
              ? 20
              : 250
            : reduced
              ? 20
              : 80;

      const addPhaseTimer = window.setTimeout(() => {
        const union = new Set<RailModuleId>([...enabledModules]);
        const orderedNext = ALL_RAIL_MODULES.filter((m) => union.has(m));

        // Insert newly enabled items collapsed at height 0
        setDisplayItems(
          orderedNext.map((m) => ({
            id: m,
            phase: addedSet.has(m) ? "pre-expand" : "idle",
          }))
        );

        // Next paint: expand slots smoothly so neighboring icons make room
        const raf1 = requestAnimationFrame(() => {
          const raf2 = requestAnimationFrame(() => {
            setDisplayItems((prev) =>
              prev.map((item) =>
                addedSet.has(item.id) && item.phase === "pre-expand"
                  ? { ...item, phase: "expanding" }
                  : item
              )
            );
          });
          rafsRef.current.push(raf2);
        });
        rafsRef.current.push(raf1);

        // Once slots are open, stagger randomized Summon VFX on each new button
        const usedSummon: SummonEffectId[] = [];
        added.forEach((modId, idx) => {
          const summonAt = expandMs + idx * staggerStep;
          const summonTimer = window.setTimeout(() => {
            const effectId = pickRandomSummonEffect(usedSummon);
            usedSummon.push(effectId);

            const btn = buttonRefs.current.get(modId);
            const rawRect = btn?.getBoundingClientRect();

            setDisplayItems((prev) =>
              prev.map((item) =>
                item.id === modId
                  ? { ...item, phase: "summoning", effectId }
                  : item
              )
            );

            if (!reduced && rawRect && rawRect.width > 4 && rawRect.height > 4) {
              const meta = getRailModuleMeta(modId);
              const burstKey = `${transitionId}-s-${modId}-${Date.now()}`;
              setBursts((prev) => [
                ...prev,
                {
                  key: burstKey,
                  kind: "summon",
                  effectId,
                  rect: {
                    left: rawRect.left,
                    top: rawRect.top,
                    width: rawRect.width,
                    height: rawRect.height,
                  },
                  shortLabel: meta.shortLabel,
                },
              ]);
            }

            const settleTimer = window.setTimeout(() => {
              setDisplayItems((prev) =>
                prev.map((item) =>
                  item.id === modId
                    ? { id: item.id, phase: "idle" }
                    : item
                )
              );
              if (idx === added.length - 1) {
                completeModuleTransition(transitionId);
              }
            }, summonHoldMs);
            timersRef.current.push(settleTimer);
          }, summonAt);

          timersRef.current.push(summonTimer);
        });
      }, addStartDelay);

      timersRef.current.push(addPhaseTimer);
    } else if (removed.length === 0) {
      completeModuleTransition(transitionId);
    }
  }, [
    pendingModuleTransition,
    enabledModules,
    completeModuleTransition,
    clearScheduled,
  ]);

  const handleBurstDone = useCallback((key: string) => {
    setBursts((prev) => prev.filter((b) => b.key !== key));
  }, []);

  const activeRailId = workspaceToRailModule(activeTab);

  // Track sliding indicator against visible height slots so it glides smoothly during collapse & expand
  const { activeVisibleIndex, activeVisible } = useMemo(() => {
    if (launchpadOpen) return { activeVisibleIndex: -1, activeVisible: false };
    let idx = 0;
    for (const item of displayItems) {
      if (item.id === activeRailId) {
        if (
          item.phase === "bursting" ||
          item.phase === "collapsing" ||
          item.phase === "pre-expand"
        ) {
          return { activeVisibleIndex: -1, activeVisible: false };
        }
        return { activeVisibleIndex: idx, activeVisible: true };
      }
      if (item.phase !== "collapsing" && item.phase !== "pre-expand") {
        idx += 1;
      }
    }
    return { activeVisibleIndex: -1, activeVisible: false };
  }, [activeRailId, displayItems, launchpadOpen]);

  return (
    <>
      <div
        ref={shellRef}
        className="rw-rail-shell"
        data-collapsed={railHidden ? "true" : "false"}
        aria-hidden={railHidden || undefined}
      >
        <aside
          className="rw-rail-inner w-[56px] h-full shrink-0 flex flex-col items-center justify-between py-2.5 border-r select-none"
          style={{
            backgroundColor: "var(--bg-rail)",
            borderColor: "var(--border-subtle)",
          }}
          aria-label={tr("主模块导航", "Primary navigation")}
        >
          <nav className="relative flex flex-col items-center w-full px-1.5">
            {/* Single sliding spring indicator */}
            <span
              aria-hidden="true"
              className="rw-rail-indicator"
              style={{
                height: `${ITEM_HEIGHT}px`,
                transform: `translateY(${Math.max(0, activeVisibleIndex) * (ITEM_HEIGHT + ITEM_GAP)}px)`,
                opacity: activeVisible ? 1 : 0,
              }}
            />

            {displayItems.map((item) => {
              const meta = getRailModuleMeta(item.id);
              const Icon = meta.icon;
              const isActive =
                !launchpadOpen &&
                activeRailId === item.id &&
                item.phase !== "bursting" &&
                item.phase !== "collapsing" &&
                item.phase !== "pre-expand" &&
                item.phase !== "expanding";
              const isStagedOff =
                settingsOpen && !enabledModules.includes(item.id);
              const badgeCount =
                item.id === "code"
                  ? totalGitChangesCount
                  : item.id === "ai" && activeDiagnostic
                    ? 1
                    : 0;
              const hasConflict =
                item.id === "code" && totalGitConflictCount > 0;
              const label = tr(meta.labelZh, meta.labelEn);
              const animClass =
                item.phase === "bursting" && item.effectId
                  ? `rw-rail-vanish--${item.effectId}`
                  : item.phase === "summoning" && item.effectId
                    ? `rw-rail-summon--${item.effectId}`
                    : item.phase === "collapsing" ||
                        item.phase === "pre-expand" ||
                        item.phase === "expanding"
                      ? "opacity-0 pointer-events-none"
                      : "";

              return (
                <div
                  key={item.id}
                  className="rw-rail-item-slot w-full relative z-10"
                  data-phase={item.phase}
                >
                  <Tooltip
                    label={label}
                    shortcut={formatShortcut(meta.keymapAction) || meta.shortcut}
                    side="right"
                    className="w-full h-full"
                  >
                    <button
                      ref={(node) => {
                        if (node) buttonRefs.current.set(item.id, node);
                        else buttonRefs.current.delete(item.id);
                      }}
                      type="button"
                      disabled={
                        item.phase === "bursting" ||
                        item.phase === "collapsing" ||
                        item.phase === "pre-expand" ||
                        item.phase === "expanding"
                      }
                      onClick={() => setActiveTab(item.id)}
                      aria-label={label}
                      aria-current={isActive ? "page" : undefined}
                      className={`w-full h-[48px] rounded-[var(--radius-sm)] flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${animClass}`}
                      style={{
                        color: isActive
                          ? "var(--text-primary)"
                          : "var(--text-muted)",
                        opacity:
                          isStagedOff && item.phase === "idle" ? 0.38 : undefined,
                      }}
                    >
                      <div className="relative">
                        <Icon
                          className="w-[17px] h-[17px] transition-colors"
                          style={{
                            color: isActive
                              ? "var(--accent-primary)"
                              : "currentColor",
                          }}
                        />
                        {badgeCount > 0 && (
                          <span
                            className="absolute -top-1.5 -right-2 min-w-[14px] h-[14px] px-1 rounded-full flex items-center justify-center text-micro font-semibold font-mono-code leading-none"
                            style={{
                              backgroundColor:
                                hasConflict || item.id === "ai"
                                  ? "var(--accent-primary)"
                                  : "var(--bg-active)",
                              color:
                                hasConflict || item.id === "ai"
                                  ? "var(--accent-fg)"
                                  : "var(--text-primary)",
                            }}
                          >
                            {badgeCount > 99 ? "99" : badgeCount}
                          </span>
                        )}
                      </div>
                      <span
                        className="text-micro leading-none tracking-tight"
                        style={{ fontWeight: isActive ? 600 : 500 }}
                      >
                        {meta.shortLabel}
                      </span>
                    </button>
                  </Tooltip>
                </div>
              );
            })}
          </nav>

          {/* Bottom Utility: Settings */}
          <div className="flex flex-col items-center gap-1 w-full px-1.5">
            <Tooltip
              label={tr(
                "设置中心 · 主题、模块、字体与快捷键",
                "Settings · Theme, modules, fonts & keymap"
              )}
              shortcut={formatShortcut("workbench.settings") || "Ctrl+,"}
              side="right"
              className="w-full"
            >
              <button
                type="button"
                onClick={() => openSettings("appearance")}
                aria-label={tr("打开设置中心", "Open Settings")}
                className="w-full h-[46px] rounded-[var(--radius-sm)] flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer border"
                style={
                  settingsOpen
                    ? {
                        backgroundColor: "var(--bg-selected)",
                        borderColor: "var(--border-default)",
                        color: "var(--accent-primary)",
                      }
                    : {
                        backgroundColor: "transparent",
                        borderColor: "transparent",
                        color: "var(--text-muted)",
                      }
                }
              >
                <Settings className="w-[16px] h-[16px]" />
                <span className="text-micro font-medium leading-none">
                  {tr("设置", "Settings")}
                </span>
              </button>
            </Tooltip>
          </div>
        </aside>
      </div>

      {/* Rendered outside the clipped rail shell so vanish & summon particles fly freely across the canvas */}
      {bursts.length > 0 && (
        <Suspense fallback={null}>
          <LazyModuleVanishFx bursts={bursts} onBurstDone={handleBurstDone} />
        </Suspense>
      )}
    </>
  );
}
