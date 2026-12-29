export type VanishEffectId =
  | "shatter"
  | "dev_rm_rf"
  | "dev_compile"
  | "ai_tokenize"
  | "rock_pick_strum"
  | "rock_amp_blast";

export type SummonEffectId =
  | "reassemble"
  | "dev_checkout"
  | "dev_hot_reload"
  | "ai_materialize"
  | "rock_power_chord"
  | "rock_amp_poweron";

export type ModuleFxEffectId = VanishEffectId | SummonEffectId;

const ALL_EFFECTS: readonly VanishEffectId[] = [
  "shatter",
  "dev_rm_rf",
  "dev_compile",
  "ai_tokenize",
  "rock_pick_strum",
  "rock_amp_blast",
] as const;

const ALL_SUMMON_EFFECTS: readonly SummonEffectId[] = [
  "reassemble",
  "dev_checkout",
  "dev_hot_reload",
  "ai_materialize",
  "rock_power_chord",
  "rock_amp_poweron",
] as const;

let lastPickedEffect: VanishEffectId | null = null;
let lastPickedSummonEffect: SummonEffectId | null = null;

/**
 * Picks a vanish animation completely at random with no user preference.
 * Avoids repeating entries in `exclude` and the immediately preceding burst.
 */
export function pickRandomVanishEffect(
  exclude?: readonly VanishEffectId[]
): VanishEffectId {
  const blocked = new Set<VanishEffectId>(exclude ?? []);
  if (lastPickedEffect && blocked.size < ALL_EFFECTS.length - 1) {
    blocked.add(lastPickedEffect);
  }
  const candidates = ALL_EFFECTS.filter((id) => !blocked.has(id));
  const pool = candidates.length > 0 ? candidates : ALL_EFFECTS;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  lastPickedEffect = chosen;
  return chosen;
}

/**
 * Picks a summon (enable) animation completely at random with no user preference.
 * Avoids repeating entries in `exclude` and the immediately preceding summon.
 */
export function pickRandomSummonEffect(
  exclude?: readonly SummonEffectId[]
): SummonEffectId {
  const blocked = new Set<SummonEffectId>(exclude ?? []);
  if (lastPickedSummonEffect && blocked.size < ALL_SUMMON_EFFECTS.length - 1) {
    blocked.add(lastPickedSummonEffect);
  }
  const candidates = ALL_SUMMON_EFFECTS.filter((id) => !blocked.has(id));
  const pool = candidates.length > 0 ? candidates : ALL_SUMMON_EFFECTS;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  lastPickedSummonEffect = chosen;
  return chosen;
}

export interface VanishBurstRequest {
  key: string;
  kind?: "vanish" | "summon";
  effectId: ModuleFxEffectId;
  rect: { left: number; top: number; width: number; height: number };
  shortLabel: string;
}
