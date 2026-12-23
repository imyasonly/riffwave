export interface FuzzyMatch {
  score: number;
  indices: number[];
}

function isWordBoundary(text: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = text[idx - 1];
  const cur = text[idx];
  if (prev === " " || prev === "/" || prev === "\\" || prev === "-" || prev === "_" || prev === "." || prev === ":") {
    return true;
  }
  return prev === prev.toLowerCase() && cur === cur.toUpperCase() && cur !== cur.toLowerCase();
}

/**
 * Lightweight fzf-style subsequence scorer with consecutive and word-boundary bonuses.
 * Returns null if not all query characters appear in order.
 */
export function fuzzyMatch(query: string, target: string): FuzzyMatch | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, indices: [] };
  const t = target.toLowerCase();

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  const indices: number[] = [];

  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      indices.push(ti);
      let bonus = 1;
      if (consecutive > 0) bonus += 4 + consecutive * 2;
      if (isWordBoundary(target, ti)) bonus += 6;
      if (ti === qi) bonus += 3;
      score += bonus;
      consecutive++;
      qi++;
    } else {
      consecutive = 0;
    }
  }

  if (qi !== q.length) return null;

  // Prefer tighter spans and shorter targets
  const span = indices.length > 0 ? indices[indices.length - 1] - indices[0] + 1 : 0;
  score -= Math.max(0, span - q.length) * 0.4;
  score -= target.length * 0.05;
  return { score, indices };
}
