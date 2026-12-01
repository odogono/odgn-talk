import {
  exportsOf,
  type LibraryExport,
  type SemanticTree,
} from '@northtalk/ts';

/** Each Library's export summary, by Library name. */
export type LibraryExports = Record<string, Record<string, LibraryExport>>;

/**
 * Check each named Library against the others' export summaries until they
 * settle. Export kinds and contracts are known after the first pass;
 * suspension can propagate through a chain of imports on later ones, so a
 * chain of n Libraries settles within n + 1 passes. The Core checker infers
 * the summaries without loading or running any Library.
 */
export const settleLibraryExports = (
  names: readonly string[],
  check: (name: string, libraries: LibraryExports) => SemanticTree,
): LibraryExports => {
  let exports: LibraryExports = {};
  for (let pass = 0; pass <= names.length; pass++) {
    // Own keys, even for a Library named `__proto__`.
    const next: LibraryExports = Object.fromEntries(
      names.map(name => [name, exportsOf(check(name, exports))]),
    );
    const settled = JSON.stringify(next) === JSON.stringify(exports);
    exports = next;
    if (settled) {
      break;
    }
  }
  return exports;
};
