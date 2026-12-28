// Shared browser-safe Compact (`.nt`) debugger helpers used by both
// `LiveDebugger` / `ReplayDebugger` and Folio's Play worker.
// Kept strictly free of LSP, lint, and Node/Bun imports.
import type { CodeUnit, PumpResult } from '@northtalk/ts';
import type { DebugController, DebugPause } from '@northtalk/ts/debug';
import {
  authoredLocalName,
  frameLocalRenames,
  isSyntheticLocal,
  mapGeneratedPosition,
  transpileExpression,
  type CompactSourceMap,
} from '@northtalk/compact';

export type CompactSourceMapLookup = (
  unit: string,
  script?: string,
) => CompactSourceMap | undefined;

export type CompactStepKind = 'step' | 'stepOut' | 'stepOver';

export type CompactWatchFrame = {
  readonly handler?: string;
  readonly locals?: readonly (readonly [string, unknown])[];
};

export type CompactWatchBody =
  | { readonly body: string; readonly ok: true }
  | { readonly error: string; readonly line?: number; readonly ok: false };

/**
 * Hides Compact synthetic temporaries (unless `includeSynthetic` is true) and
 * restores authored spellings for locals renamed from NorthTalk reserved words.
 */
export const filterCompactLocals = <T>(
  locals: readonly [string, T][],
  sourceMap: CompactSourceMap | undefined,
  includeSynthetic = false,
): [string, T][] => {
  if (!sourceMap) {
    return locals.map(([name, value]) => [name, value]);
  }
  const out: [string, T][] = [];
  for (const [name, value] of locals) {
    if (!includeSynthetic && isSyntheticLocal(sourceMap, name)) {
      continue;
    }
    out.push([authoredLocalName(sourceMap, name), value]);
  }
  return out;
};

/**
 * Maps an authored `.nt` line (and optional column) to the best bytecode
 * instruction in `unit`, preferring non-synthetic spans over hoisted temps.
 */
export const resolveCompactBreakpointPc = (
  unit: CodeUnit,
  sourceMap: CompactSourceMap,
  line: number,
  col?: number,
): { readonly col: number; readonly pc: number } | undefined => {
  type Candidate = {
    col: number;
    pc: number;
    synthetic: boolean;
  };
  const matches: Candidate[] = [];
  for (let pc = 0; pc < unit.code.length; pc++) {
    const ins = unit.code[pc]!;
    const mapped = mapGeneratedPosition(sourceMap, ins.line, ins.col);
    if (!mapped || mapped.line !== line) {
      continue;
    }
    if (col !== undefined && mapped.col < col) {
      continue;
    }
    matches.push({ pc, col: mapped.col, synthetic: mapped.synthetic });
  }
  if (!matches.length) {
    return undefined;
  }
  const nonSynthetic = matches.filter(m => !m.synthetic);
  const pool = nonSynthetic.length ? nonSynthetic : matches;
  const chosen =
    col === undefined
      ? pool[0]!
      : pool.reduce((best, cur) =>
          cur.col < best.col || (cur.col === best.col && cur.pc < best.pc)
            ? cur
            : best,
        );
  return { pc: chosen.pc, col: chosen.col };
};

/** Maps a Core `DebugPause` (including any Recovery Offers) back to authored `.nt` positions. */
export const mapCompactPause = (
  pause: DebugPause,
  sourceMapFor: CompactSourceMapLookup,
): DebugPause => {
  const sourceMap = sourceMapFor(pause.unit, pause.script);
  const mapped = sourceMap
    ? mapGeneratedPosition(sourceMap, pause.line, pause.col)
    : undefined;
  const recovery = pause.recovery
    ? {
        ...pause.recovery,
        offers: pause.recovery.offers.map(offer => {
          const offerMap = sourceMapFor(offer.at.unit, pause.script);
          const offerPos = offerMap
            ? mapGeneratedPosition(offerMap, offer.at.line, offer.at.col)
            : undefined;
          return offerPos
            ? {
                ...offer,
                at: {
                  ...offer.at,
                  line: offerPos.line,
                  col: offerPos.col,
                },
              }
            : offer;
        }),
      }
    : undefined;
  return {
    ...pause,
    ...(mapped ? { line: mapped.line, col: mapped.col } : {}),
    ...(recovery ? { recovery } : {}),
  };
};

const frameDepthOf = (
  controller: DebugController,
  pause: DebugPause,
): number => {
  const raw = controller.snapshot();
  const run = raw.scripts
    .find(s => s.name === pause.script)
    ?.runs.find(r => r.id === pause.run);
  return run?.frames.length ?? 0;
};

const advanceControllerStep = (
  controller: DebugController,
  kind: CompactStepKind,
): PumpResult =>
  kind === 'step'
    ? controller.step()
    : kind === 'stepOver'
      ? controller.stepOver()
      : controller.stepOut();

/**
 * Advances statement stepping on a `DebugController`, skipping purely
 * synthetic hoisted statements and additional generated statements on the same
 * authored `.nt` line at the same call depth.
 */
export const stepCompactController = (
  controller: DebugController,
  kind: CompactStepKind,
  sourceMapFor: CompactSourceMapLookup,
): PumpResult => {
  const startRaw = controller.current;
  const startMapped = startRaw ? mapCompactPause(startRaw, sourceMapFor) : null;
  const startDepth = startRaw ? frameDepthOf(controller, startRaw) : 0;

  let res = advanceControllerStep(controller, kind);
  for (let guard = 0; guard < 128; guard++) {
    const pause = controller.current;
    if (!pause || pause.reason !== 'step') {
      break;
    }
    const sourceMap = sourceMapFor(pause.unit, pause.script);
    if (!sourceMap) {
      break;
    }
    const mapped = mapGeneratedPosition(sourceMap, pause.line, pause.col);
    if (!mapped) {
      break;
    }
    const sameAuthoredLine =
      startMapped !== null &&
      startMapped.unit === pause.unit &&
      startMapped.line === mapped.line &&
      frameDepthOf(controller, pause) === startDepth;
    if (!mapped.synthetic && !sameAuthoredLine) {
      break;
    }
    res = advanceControllerStep(controller, kind === 'stepOut' ? 'step' : kind);
  }
  return res;
};

/**
 * Translates a watch expression for a paused frame, scoping reserved-word
 * local renames to that frame so sibling handlers/functions never collide.
 */
export const compactWatchBody = (
  expression: string,
  sourceMap: CompactSourceMap | undefined,
  frame?: CompactWatchFrame,
): CompactWatchBody => {
  if (!sourceMap) {
    return { ok: true, body: `return ${expression}` };
  }
  const localRenames = frameLocalRenames(
    sourceMap,
    frame?.handler,
    frame?.locals?.map(([name]) => name),
  );
  const translated = transpileExpression(expression, { localRenames });
  if (!translated.ok) {
    const first = translated.diagnostics[0]!;
    return { ok: false, error: first.message, line: first.line };
  }
  return { ok: true, body: translated.body };
};
