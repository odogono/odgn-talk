// Did-you-mean ranking, shared by the LSP and the Lints (#2361).
/**
 * Optimal string alignment distance: Levenshtein, with a swap of two
 * neighbouring characters costing one edit.
 */
export const editDistance = (a: string, b: string) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) =>
      i === 0 ? j : j === 0 ? i : 0,
    ),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    }
  }
  return d[a.length]![b.length]!;
};

/**
 * Up to three candidates near `name`: within `max(1, ⌊len/3⌋)` edits, a
 * case-only difference first, then by distance, ties broken by name.
 */
export const nearest = (name: string, candidates: Iterable<string>) => {
  const limit = Math.max(1, Math.floor(name.length / 3));
  const lower = name.toLowerCase();
  return [...new Set(candidates)]
    .filter(c => c !== name)
    .map(c => ({
      c,
      rank: c.toLowerCase() === lower ? 0 : editDistance(name, c),
    }))
    .filter(({ rank }) => rank <= limit)
    .sort((x, y) => x.rank - y.rank || (x.c < y.c ? -1 : x.c > y.c ? 1 : 0))
    .slice(0, 3)
    .map(({ c }) => c);
};
