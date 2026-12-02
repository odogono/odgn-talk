// Snapshot control-stack and frame validation for restored `Run` instances
// (`machine.ts`). Runs after the snapshot graph is linked and before Host
// rebinding, throwing `HostError('invalid save')` on any invariant mismatch.
import type { CodeUnit } from './code-unit';
import { HostError } from './errors';
import {
  CatchAccept,
  EndCleanup,
  JoinAsk,
  JoinEnd,
  JoinSend,
  JoinSendNamed,
  JoinSendSpread,
} from './generated/opcodes';
import type {
  CodePosition,
  Control,
  Frame,
  Limit,
  Member,
  RunRecord,
  Script,
  Search,
  Suspension,
} from './machine';
import { Value } from './values';

type MemberTarget = { index: number; kind: 'local' | 'variable' } | undefined;

type JoinState = {
  frame: Frame;
  members: Member[];
  start: number;
};

/** Narrow internal view of `Run` validated after snapshot restore. */
export type RunSnapshotView = {
  readonly alloc: number;
  readonly cancelling: boolean;
  readonly cleanupFrom: number | null;
  readonly controls: Control[];
  readonly done: boolean;
  readonly frames: Frame[];
  readonly fuel: number;
  readonly join: JoinState | null;
  memberTarget(m: Member): MemberTarget;
  readonly offerAttempt: number;
  readonly raisedAt: CodePosition | null;
  readonly records: RunRecord[];
  readonly script: Script;
  readonly segmentBase: Value[];
  readonly suspended: Suspension | null;
};

const requireSnapshot = (ok: unknown): void => {
  if (!ok) {
    throw new HostError('invalid save');
  }
};

const snapshotCounter = (n: number) => Number.isSafeInteger(n) && n >= 0;

const cleanupEnd = (unit: CodeUnit, start: number): number => {
  const starts = new Set(
    unit.unwind.filter(e => e.kind === 'finally').map(e => e.target),
  );
  let depth = 0;
  for (let pc = start; pc < unit.code.length; pc++) {
    if (pc !== start && starts.has(pc)) {
      depth++;
    }
    if (unit.code[pc]!.opcode === EndCleanup) {
      if (!depth) {
        return pc + 1;
      }
      depth--;
    }
  }
  return unit.code.length;
};

/**
 * The frames as control `i` had them, before the controls after it held
 * some aside: each later dispatch gives back the frames it holds above its
 * owner, whose place is its own pc again, and each later cleanup those it
 * holds above its running block. `pcs` has the places that differ.
 */
export const framesAt = (
  runFrames: Frame[],
  controls: Control[],
  i: number,
): { frames: Frame[]; pcs: Map<Frame, number> } => {
  let frames = runFrames;
  const pcs = new Map<Frame, number>();
  for (let j = controls.length - 1; j > i; j--) {
    const c = controls[j]!;
    if (c.k === 'dispatch') {
      const owner = frames[c.owner];
      requireSnapshot(owner);
      pcs.set(owner!, c.ownerPc);
      frames = [...frames.slice(0, c.owner + 1), ...c.held];
      continue;
    }
    const step = c.cleanups[c.next - 1];
    if (step && !step.leave && c.held.length) {
      requireSnapshot(step.frame < frames.length);
      frames = [...frames.slice(0, step.frame + 1), ...c.held];
    }
  }
  return { frames, pcs };
};

/**
 * Validate decoded Run control after the graph is complete, before Host rebinding.
 */
export const validateRunSnapshot = (
  run: RunSnapshotView,
  knownCode: ReadonlySet<object>,
): void => {
  try {
    const { frames: runFrames, controls } = run;
    requireSnapshot(
      snapshotCounter(run.offerAttempt) &&
        snapshotCounter(run.fuel) &&
        snapshotCounter(run.alloc),
    );
    requireSnapshot(Array.isArray(runFrames) && Array.isArray(controls));
    requireSnapshot(
      Array.isArray(run.segmentBase) &&
        run.segmentBase.length === run.script.variables.length,
    );
    requireSnapshot(
      run.cleanupFrom === null ||
        (snapshotCounter(run.cleanupFrom) && run.cleanupFrom <= run.fuel),
    );
    requireSnapshot(run.done || runFrames.length > 0);
    const frames = new Set<Frame>();
    const add = (f: Frame) => {
      requireSnapshot(f && typeof f === 'object');
      requireSnapshot(!frames.has(f));
      frames.add(f);
    };
    runFrames.forEach(add);
    for (const c of controls) {
      requireSnapshot(c && Array.isArray(c.held));
      c.held.forEach(add);
    }
    if (run.suspended?.k === 'join') {
      requireSnapshot(run.join && run.suspended.members === run.join.members);
    }
    if (run.join) {
      requireSnapshot(Array.isArray(run.join.members));
      requireSnapshot(runFrames.includes(run.join.frame));
      for (const m of run.join.members) {
        requireSnapshot(
          m.site &&
            m.site.frame === run.join.frame &&
            snapshotCounter(m.site.pc),
        );
        const f = m.site.frame;
        requireSnapshot(
          knownCode.has(f.code) && f.code.unit.bodies.includes(f.body),
        );
        let end = run.join.start;
        while (end < f.body.end && f.code.unit.code[end]!.opcode !== JoinEnd) {
          end++;
        }
        requireSnapshot(m.site.pc > run.join.start && m.site.pc < end);
        const ins = f.code.unit.code[m.site.pc];
        requireSnapshot(
          ins &&
            [JoinAsk, JoinSend, JoinSendNamed, JoinSendSpread].includes(
              ins.opcode,
            ),
        );
        requireSnapshot(m.site.pc >= f.body.start && m.site.pc < f.body.end);
        const t = run.memberTarget(m);
        requireSnapshot(
          !t ||
            ((t.kind === 'local' || t.kind === 'variable') &&
              snapshotCounter(t.index) &&
              (t.kind === 'local'
                ? t.index > 0 && t.index < f.locals.length
                : t.index < run.script.variables.length)),
        );
      }
    }
    for (const f of frames) {
      requireSnapshot(
        knownCode.has(f.code) && f.code.unit.bodies.includes(f.body),
      );
      requireSnapshot(
        snapshotCounter(f.pc) && f.pc >= f.body.start && f.pc < f.body.end,
      );
      requireSnapshot(
        Array.isArray(f.locals) &&
          f.locals.length === f.body.locals.length &&
          f.locals.every(Value.isValue),
      );
      requireSnapshot(Array.isArray(f.stack));
      requireSnapshot(typeof f.restricted === 'boolean');
    }
    // Validate the error control stack: each record refers to the frames,
    // Unwind Table entries and offers it names, nesting as the machine makes them.
    const cancel = controls.findIndex(
      c => c.k === 'cleanup' && c.then?.k === 'cancel',
    );
    requireSnapshot(
      run.cancelling
        ? cancel < 0
          ? run.done
          : cancel === controls.length - 1 &&
            controls.every((c, i) => i === cancel || c.k === 'dispatch')
        : cancel < 0,
    );
    requireSnapshot(
      run.raisedAt === null ||
        (run.raisedAt &&
          typeof run.raisedAt.unit === 'string' &&
          typeof run.raisedAt.handler === 'string' &&
          [run.raisedAt.pc, run.raisedAt.line, run.raisedAt.col].every(
            snapshotCounter,
          )),
    );
    const levels =
      runFrames.length + controls.reduce((n, c) => n + c.held.length, 0);
    const maxEntries = Math.max(
      0,
      ...[...runFrames, ...controls.flatMap(c => c.held)].map(
        f => f.code.unit.unwind.length,
      ),
    );
    const limit = (l: Limit | null) =>
      l === null ||
      (l &&
        snapshotCounter(l.frame) &&
        snapshotCounter(l.entry) &&
        l.frame < levels &&
        l.entry <= maxEntries);
    const search = (x: Search) =>
      requireSnapshot(
        x &&
          [x.frame, x.entry, x.raised, x.position].every(snapshotCounter) &&
          limit(x.limit) &&
          limit(x.skip),
      );
    const entryOf = (frame: Frame | undefined, ei: number, kind: string) => {
      const e = frame?.code.unit.unwind[ei];
      requireSnapshot(
        snapshotCounter(ei) &&
          e &&
          e.kind === kind &&
          e.start >= frame!.body.start &&
          e.end <= frame!.body.end,
      );
      return e!;
    };
    let owner = -1;
    for (const [i, c] of controls.entries()) {
      requireSnapshot(Value.isValue(c.error));
      const { frames: atFrames, pcs } = framesAt(runFrames, controls, i);
      if (c.k === 'dispatch') {
        requireSnapshot(c.error.kind === 'map');
        requireSnapshot(
          snapshotCounter(c.owner) &&
            c.owner >= owner &&
            c.owner < atFrames.length,
        );
        owner = c.owner;
        requireSnapshot(
          snapshotCounter(c.place) &&
            snapshotCounter(c.ownerPc) &&
            Array.isArray(c.ownerStack),
        );
        search(c.search);
        const f = atFrames[c.owner]!;
        requireSnapshot(c.ownerPc >= f.body.start && c.ownerPc < f.body.end);
        requireSnapshot(c.search.entry > 0);
        const e = entryOf(f, c.search.entry - 1, 'catch');
        requireSnapshot(c.place >= e.start && c.place < e.end);
        requireSnapshot(c.search.frame === c.owner);
        continue;
      }
      requireSnapshot(c.k === 'cleanup');
      requireSnapshot(
        Array.isArray(c.cleanups) &&
          snapshotCounter(c.next) &&
          c.next <= c.cleanups.length &&
          typeof c.left === 'boolean' &&
          snapshotCounter(c.failed) &&
          (c.failedFrame === null || snapshotCounter(c.failedFrame)),
      );
      const cleanupLevels = atFrames.length + c.held.length;
      const at = (index: number) =>
        index < atFrames.length
          ? atFrames[index]
          : c.held[index - atFrames.length];
      const steps = new Set<string>();
      for (const step of c.cleanups) {
        requireSnapshot(step && typeof step.leave === 'boolean');
        if (step.leave) {
          continue;
        }
        requireSnapshot(
          snapshotCounter(step.frame) && step.frame < cleanupLevels,
        );
        const e = entryOf(at(step.frame), step.entry, 'finally');
        requireSnapshot(step.target === e.target && step.depth === e.depth);
        const key = `${step.frame}:${step.entry}`;
        requireSnapshot(!steps.has(key));
        steps.add(key);
      }
      const running = c.cleanups[c.next - 1];
      if (running && !running.leave) {
        const f = atFrames[running.frame];
        const pc = f && (pcs.get(f) ?? f.pc);
        requireSnapshot(
          f &&
            pc! >= running.target &&
            pc! < cleanupEnd(f.code.unit, running.target),
        );
      }
      const t = c.then;
      requireSnapshot(t && typeof t === 'object');
      switch (t.k) {
        case 'end':
        case 'cancel':
          break;
        case 'accept': {
          requireSnapshot(
            snapshotCounter(t.frame) &&
              t.frame < atFrames.length &&
              snapshotCounter(t.pc) &&
              Array.isArray(t.stack),
          );
          const f = atFrames[t.frame]!;
          requireSnapshot(
            t.pc > f.body.start &&
              t.pc < f.body.end &&
              f.code.unit.code[t.pc - 1]?.opcode === CatchAccept,
          );
          break;
        }
        case 'search':
          search(t.search);
          requireSnapshot(t.search.frame < atFrames.length);
          break;
        case 'transfer': {
          requireSnapshot(
            snapshotCounter(t.frame) &&
              snapshotCounter(t.attempt) &&
              t.attempt > 0 &&
              t.attempt <= run.offerAttempt &&
              limit(t.limit) &&
              Array.isArray(t.args) &&
              t.args.every(Value.isValue),
          );
          const d = controls[i - 1];
          const frame = c.left
            ? at(t.frame)
            : d?.k === 'dispatch'
              ? t.frame <= d.owner
                ? atFrames[t.frame]
                : d.held[t.frame - d.owner - 1]
              : undefined;
          const e = entryOf(frame, t.offerEntry, 'offer');
          const offer = frame!.code.unit.offers?.[t.record]?.offers[t.offer];
          requireSnapshot(
            t.record === e.target &&
              snapshotCounter(t.offer) &&
              offer &&
              offer.binds.length === t.args.length,
          );
          break;
        }
        default:
          requireSnapshot(false);
      }
    }
    const attempts = new Set<number>();
    for (const r of run.records) {
      if (r.kind === 'offer-chosen') {
        requireSnapshot(
          snapshotCounter(r.attempt) &&
            r.attempt > 0 &&
            r.attempt <= run.offerAttempt &&
            !attempts.has(r.attempt),
        );
        attempts.add(r.attempt);
      }
    }
    let lastAttempt = 0;
    for (const attempt of attempts) {
      lastAttempt = Math.max(lastAttempt, attempt);
    }
    // A save keeps no offer records, only the attempt count they number to.
    requireSnapshot(run.offerAttempt >= lastAttempt);
  } catch {
    throw new HostError('invalid save');
  }
};
