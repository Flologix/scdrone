// Hungarian (Kuhn-Munkres) min-sum assignment, O(n^3). For up to ~200 units the solve is
// sub-millisecond.
//
// The property that matters for formations: in 2D Euclidean space the min-sum assignment
// is provably non-crossing. If two assigned pairs crossed, swapping them would strictly
// decrease total cost by the triangle inequality, contradicting optimality. So this gives
// collision-safe formation transitions for free — a greedy nearest-slot approach does not
// have this property and produces criss-crossing paths.
//
// Ported from FLAI_GCS_Version/frontend/src/lib/map/hungarian.ts. The 1-indexed structure
// is the standard CP-algorithms formulation; the non-null assertions are required by
// `noUncheckedIndexedAccess` and are safe because every index is bounded by the loop
// conditions. Do not restructure this to remove them.

const INF = Number.POSITIVE_INFINITY;

/**
 * Solve a rectangular assignment problem. Returns `assignment[i] = j` meaning row `i` is
 * matched to column `j`, or `-1` if unmatched (only possible when rows > cols).
 *
 * Requires `cols >= rows`. Callers with more rows than columns must pad the matrix —
 * `assignSlotIndices` does exactly that with priced-out ghost columns.
 */
export function hungarian(cost: readonly (readonly number[])[]): number[] {
  const rows = cost.length;
  if (rows === 0) return [];
  const cols = cost[0]!.length;
  if (cols < rows) {
    throw new Error(`hungarian: cols (${cols}) must be >= rows (${rows}); transpose or pad`);
  }

  const u = new Array<number>(rows + 1).fill(0);
  const v = new Array<number>(cols + 1).fill(0);
  const p = new Array<number>(cols + 1).fill(0);
  const way = new Array<number>(cols + 1).fill(0);

  for (let i = 1; i <= rows; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(cols + 1).fill(INF);
    const used = new Array<boolean>(cols + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0]!;
      let delta = INF;
      let j1 = -1;

      for (let j = 1; j <= cols; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1]![j - 1]! - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }

      for (let j = 0; j <= cols; j++) {
        if (used[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }

      j0 = j1;
    } while (p[j0]! !== 0);

    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array<number>(rows).fill(-1);
  for (let j = 1; j <= cols; j++) {
    if (p[j]! > 0) assignment[p[j]! - 1] = j - 1;
  }
  return assignment;
}
