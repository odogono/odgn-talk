// Validate section 16 against the whole saved queue, before a partial
// restore can discard the direct evidence. Older saves have no section.
import { invalidSave } from './save-format';
import type { ValueRecords } from './save-file';
import type {
  BroadcastAncestry,
  DeliveryRecord,
  GroupRecord,
} from './save-records';

const ascending = (ids: number[], max: number) => {
  let last = 0;
  for (const id of ids) {
    if (id <= last || id > max) {
      invalidSave();
    }
    last = id;
  }
};

export const checkedAncestry = (
  group: GroupRecord,
  v: ValueRecords<unknown>,
  saved?: BroadcastAncestry,
): BroadcastAncestry => {
  const active = new Set<number>();
  const direct = new Map<number, number>();
  const queued = new Set<number>();
  for (const x of v.inputs) {
    if (x.k === 'broadcast') {
      if (!x.id || x.id > group.broadcasts || queued.has(x.id)) {
        invalidSave();
      }
      queued.add(x.id);
    }
  }
  const evidence = (root: number, b: number) => {
    if (
      !root ||
      root > group.deliveries ||
      b > group.broadcasts ||
      queued.has(b) ||
      (direct.has(root) && direct.get(root) !== b)
    ) {
      invalidSave();
    }
    direct.set(root, b);
  };
  const visit = (d: DeliveryRecord<unknown>) => {
    const root = d.root || d.id;
    if (!root || root > group.deliveries) {
      invalidSave();
    }
    active.add(root);
    if (d.id) {
      evidence(root, d.broadcast);
    }
  };
  for (const r of v.runs) {
    visit(r.delivery);
  }
  for (const work of v.work) {
    for (const w of work) {
      if (w.k === 'message') {
        visit(w.delivery);
      }
    }
  }
  for (const x of v.inputs) {
    if (x.k === 'deliver') {
      visit(x.delivery);
    }
  }
  for (const b of v.decisions.open) {
    for (const p of b.parts) {
      evidence(p.delivery, b.id);
    }
  }
  if (!saved) {
    const ceiling = group.broadcasts - queued.size;
    const complete = v.decisions.open.map(x => x.id).sort((a, b) => a - b);
    const uncertain: number[] = [];
    const associations: BroadcastAncestry['associations'] = [];
    for (const root of [...active].sort((a, b) => a - b)) {
      const broadcast = direct.get(root);
      if (broadcast) {
        associations.push({ root, broadcast });
      }
      if (broadcast === undefined && complete.length < ceiling) {
        uncertain.push(root);
      }
    }
    return {
      associations,
      ceiling: uncertain.length ? ceiling : 0,
      complete: uncertain.length ? complete : [],
      uncertain,
    };
  }
  const { associations, ceiling, complete, uncertain } = saved;
  ascending(
    associations.map(a => a.root),
    group.deliveries,
  );
  ascending(complete, ceiling);
  ascending(uncertain, group.deliveries);
  if (
    ceiling > group.broadcasts ||
    (uncertain.length ? complete.length >= ceiling : ceiling !== 0)
  ) {
    invalidSave();
  }
  const known = new Map<number, number>();
  for (const { root, broadcast } of associations) {
    if (!active.has(root) || !broadcast) {
      invalidSave();
    }
    evidence(root, broadcast);
    known.set(root, broadcast);
  }
  for (const root of active) {
    if (direct.get(root) && !known.has(root)) {
      invalidSave();
    }
  }
  for (const root of uncertain) {
    if (!active.has(root) || direct.has(root)) {
      invalidSave();
    }
  }
  return saved;
};
