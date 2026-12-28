// Prototype zero-based search and match-bound helper Library for both
// NorthTalk Compact (`.nt`) and traditional NorthTalk (`.talk`).
//
// Per #2668 and docs/design/northtalk-compact.md, existing Standard Library
// functions (`indexOf`, `offset`, `lastOffset`) keep their 1-based position /
// `0`-on-miss contracts across all boundaries. These explicit helpers return
// 0-based indexes (and `nothing` on a miss) and convert 1-based inclusive
// Match ranges (including empty `1..0` matches -> `{start: 0, end: 0}`) into
// safe zero-based end-exclusive slice bounds.

/**
 * Prototype `indexing` Library authored in NorthTalk Compact (`.nt`).
 * Transpile and compile with `core.compileLibrary` to use from either `.nt`
 * or `.talk` Scripts and Libraries.
 */
export const ZERO_BASED_HELPERS_COMPACT = `/// Explicit zero-based search and match-bound helpers (prototype Library).
use { indexOf } from list
use { lastOffset } from text

/// Returns the zero-based index of \`needle\` in \`xs\`, or \`nothing\` when absent.
fn findIndex(xs, needle) {
  pos = indexOf(xs, needle)
  if pos == 0 {
    return nothing
  }
  return pos - 1
}

/// Returns the zero-based Character index of the first match of \`needle\` in \`s\`, or \`nothing\` when absent.
fn findOffset(needle, s) {
  pos = offset(needle, s)
  if pos == 0 {
    return nothing
  }
  return pos - 1
}

/// Returns the zero-based Character index of the last match of \`needle\` in \`s\`, or \`nothing\` when absent.
fn findLastOffset(needle, s) {
  pos = lastOffset(needle, s)
  if pos == 0 {
    return nothing
  }
  return pos - 1
}

/// Converts a Match map or one-based inclusive Range into zero-based end-exclusive
/// \`{start, end}\` slice bounds (handling empty \`1..0\` -> \`{start: 0, end: 0}\`
/// and absent \`nothing\` -> \`nothing\`).
fn matchSliceBounds(matchOrRange) {
  if matchOrRange is nothing {
    return nothing
  }
  r = matchOrRange is map ? matchOrRange.range : matchOrRange
  if r is nothing {
    return nothing
  }
  startIdx = rangeStart(r) - 1
  endIdx = rangeEnd(r)
  if endIdx <= startIdx {
    return {start: startIdx, end: startIdx}
  }
  return {start: startIdx, end: endIdx}
}

/// Slices \`s\` by a Match map or one-based inclusive Range using zero-based bounds,
/// returning \`nothing\` when \`matchOrRange\` is absent and \`""\` on empty matches.
fn matchSlice(s, matchOrRange) {
  bounds = matchSliceBounds(matchOrRange)
  if bounds is nothing {
    return nothing
  }
  return s[bounds.start:bounds.end]
}
`;
