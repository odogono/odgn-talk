// Reload Preflight inspects the live queues without dispatching or evaluating
// Guards. Only plain Run records are walked, never Host objects or bindings.
import type { Delivery, LiveRun, QueuedInput, ScriptState } from './group';
import type { ObjectState } from './objects';
import { HostError, LoadError } from './errors';
import { Value, functionsBelongTo } from './values';
import type { Body } from './code-unit';
import type { FunctionCode, Script } from './machine';
import type {
  ReloadCandidate,
  ReloadChange,
  ReloadFinding,
  ReloadReview,
} from './reload-types';
import type { retainedRunRecords } from './group-snapshot';

export type Replacement = Pick<
  ScriptState,
  'identity' | 'loaded' | 'units' | 'grants'
> & { s: ScriptState };
export type Review = ReloadReview & {
  identities: Map<string, { candidate: string; loaded: string }>;
  replacements: Replacement[];
};
type Source = {
  check: (
    s: ScriptState,
    source: string,
  ) => { identity: string; stage: () => Replacement };
  inputs: QueuedInput[];
  records: () => ReturnType<typeof retainedRunRecords>;
  runs: LiveRun[];
  scripts: ScriptState[];
};

const clause = (body: Body) => ({
  arity: body.params.length,
  deciding: !!body.deciding,
  policy: body.policy,
});
const handlers = (loaded: Script, name: string) => ({
  clauses: loaded.clauses.get(name)?.map(clause) ?? [],
  fallback: loaded.fallback.map(clause),
});

// Traverse explicitly to allow deeply nested values. Shared values can occur
// at distinct locations, each of which the Host needs to review.
const retained = (
  root: unknown,
  location: string,
  changed: Set<string>,
  findings: ReloadFinding[],
) => {
  const work: { item: unknown; path: string }[] = [
    { item: root, path: location },
  ];
  while (work.length) {
    const { item, path } = work.pop()!;
    if (!item || typeof item !== 'object') {
      continue;
    }
    if (Value.isValue(item)) {
      if (functionsBelongTo([item], undefined)) {
        continue;
      }
      const fn = item.asFunction();
      if (fn && changed.has(fn.home) && (fn.code as FunctionCode).home.live) {
        findings.push({
          kind: 'function',
          severity: 'warning',
          script: fn.home,
          location: path,
        });
      }
      if (item.kind === 'list') {
        for (let i = item.length; i > 0; i--) {
          work.push({ item: item.index(i), path: path + '[' + i + ']' });
        }
      } else {
        const entries =
          fn?.captures ?? (item.kind === 'map' ? item.entries() : []);
        for (let i = entries.length - 1; i >= 0; i--) {
          const [key, value] = entries[i]!;
          work.push({
            item: value,
            path: path + '[' + JSON.stringify(key) + ']',
          });
        }
      }
    } else if (!ArrayBuffer.isView(item)) {
      for (const [key, value] of Object.entries(item).reverse()) {
        work.push({ item: value, path: path + '.' + key });
      }
    }
  }
};

const checkRetained = (
  g: Source,
  changed: Set<string>,
  replacements: Replacement[],
  findings: ReloadFinding[],
) => {
  const scan = (v: unknown, location: string) =>
    retained(v, location, changed, findings);
  const message = (
    queue: 'mailbox' | 'input',
    name: string,
    args: Value[],
    id: string | undefined,
    to: string | ObjectState | null,
    state?: ScriptState | null,
  ) => {
    const targets = new Set<string>();
    if (state) {
      targets.add(state.name);
    }
    if (typeof to === 'string') {
      targets.add(to);
    } else {
      for (let o = to; o; o = o.parent) {
        if (o.owner) {
          targets.add(o.owner);
        }
      }
    }
    for (const { s, loaded } of replacements) {
      if (to !== null && !targets.has(s.name)) {
        continue;
      }
      const before = handlers(s.loaded, name);
      const after = handlers(loaded, name);
      if (to === null && !before.clauses.length && !after.clauses.length) {
        continue;
      }
      findings.push({
        kind: 'message',
        severity: 'warning',
        script: s.name,
        queue,
        id,
        destination:
          typeof to === 'string'
            ? to
            : (to?.handle.value.toString() ?? 'broadcast'),
        name,
        arity: args.length,
        before,
        after,
        uncertain: true,
      });
    }
  };
  const delivery = (
    d: Delivery,
    queue: 'mailbox' | 'input',
    to: string | ObjectState,
    state?: ScriptState | null,
  ) => {
    const id = d.id ?? d.reply ?? d.from ?? undefined;
    const location = 'message ' + JSON.stringify([id, d.message]);
    const home = d.fn?.asFunction()?.home;
    if (home !== undefined && changed.has(home)) {
      findings.push({
        script: home,
        kind: 'invocation',
        severity: 'refusal',
        location,
      });
    } else if (!d.fn) {
      message(queue, d.message, d.args, id, to, state);
    }
    scan(d.args, location + '.args');
    if (d.fn) {
      scan(d.fn, location + '.function');
    }
    if (d.during) {
      scan(d.during, location + '.during');
    }
  };
  for (const s of g.scripts) {
    const next = replacements.find(r => r.s === s);
    s.loaded.variableNames.forEach((name, i) => {
      if (!next || next.loaded.variableNames.includes(name)) {
        scan(
          s.loaded.variables[i],
          'variable ' + JSON.stringify([s.name, name]),
        );
      }
    });
    for (const d of s.queue) {
      if (!('run' in d)) {
        delivery(d, 'mailbox', d.at ?? s.name, s);
      }
    }
  }
  for (const { action: a } of g.inputs) {
    switch (a.k) {
      case 'delivery':
        delivery(a.delivery, 'input', a.to, a.state);
        break;
      case 'broadcast':
        message('input', a.m.name, a.m.args ?? [], a.id, null);
        scan(a.m.args, 'broadcast ' + a.id);
        break;
      case 'answer':
        scan(a.value, 'answer ' + a.id);
        break;
      case 'fail':
        scan(a.error?.data, 'failure ' + a.id);
        break;
      case 'settle':
        if ('answer' in a.settlement) {
          scan(a.settlement.answer, 'answer ' + a.id);
        }
        if ('fail' in a.settlement) {
          scan(a.settlement.fail.data, 'failure ' + a.id);
        }
        break;
    }
  }
  if (g.runs.length) {
    const { runs, calls } = g.records();
    for (const r of runs) {
      const home = r.delivery.function?.asFunction()?.home;
      if (home !== undefined && changed.has(home)) {
        findings.push({
          script: home,
          severity: 'refusal',
          kind: 'invocation',
          location: 'run ' + r.id,
        });
      }
      scan(r, 'run ' + r.id);
    }
    for (const c of calls) {
      scan(c.args, 'call ' + c.id);
    }
  }
};

export const reviewReload = (
  g: Source,
  candidates: readonly ReloadCandidate[],
  previous?: Review['identities'],
): Review => {
  const sources = new Map<string, string>();
  const duplicates = new Set<string>();
  for (const { name, source } of candidates) {
    if (typeof name !== 'string' || typeof source !== 'string') {
      throw new HostError('invalid value');
    }
    if (sources.has(name)) {
      duplicates.add(name);
    } else {
      sources.set(name, source);
    }
  }
  const identities: Review['identities'] = new Map();
  const changed = new Set<string>();
  const findings: ReloadFinding[] = [];
  const changes: ReloadChange[] = [];
  const replacements: Replacement[] = [];
  const order = new Map(g.scripts.map((s, i) => [s.name, i]));
  for (const s of g.scripts) {
    const script = s.name;
    const source = sources.get(script);
    if (source === undefined) {
      continue;
    }
    sources.delete(script);
    if (duplicates.has(script)) {
      findings.push({ script, severity: 'refusal', kind: 'duplicate' });
    }
    const { identity, stage } = g.check(s, source);
    identities.set(script, { loaded: s.identity, candidate: identity });
    const reviewed = previous?.get(script);
    if (
      reviewed &&
      (reviewed.loaded !== s.identity || reviewed.candidate !== identity)
    ) {
      findings.push({
        script,
        kind: 'identity',
        severity: 'refusal',
        previous: reviewed.loaded,
        current: s.identity,
        candidate: identity,
      });
    }
    if (s.identity === identity) {
      continue;
    }
    changed.add(script);
    try {
      const r = stage();
      replacements.push(r);
      const old = s.loaded.variableNames;
      const names = r.loaded.variableNames;
      const removed = old.filter(n => !names.includes(n));
      const extensions = s.units.slice(1).map(unit => unit.identity);
      changes.push({
        script,
        previous: s.identity,
        identity,
        carried: names.filter(n => old.includes(n)),
        added: names.filter(n => !old.includes(n)),
        removed,
        extensions,
      });
      const bindings = r.units[0]!.tree.scopes[0]!.bindings;
      for (const [index, unit] of s.units.entries()) {
        for (const { kind, name, span } of unit.tree.scopes[0]!.bindings) {
          if (!span) {
            continue;
          }
          const range = { unit: index, ...span };
          if (kind === 'script variable' && removed.includes(name)) {
            findings.push({
              kind: 'removed variable',
              script,
              name,
              range,
              severity: 'warning',
            });
          } else if (
            (kind === 'constant' ||
              kind === 'function' ||
              kind === 'handler') &&
            !bindings.some(b => b.kind === kind && b.name === name)
          ) {
            findings.push({
              kind: 'removed declaration',
              range,
              script,
              name,
              declaration: kind,
              severity: 'warning',
            });
          }
        }
      }
      extensions.forEach((identity, i) =>
        findings.push({
          kind: 'removed extension',
          position: i + 1,
          identity,
          severity: 'warning',
          script,
        }),
      );
    } catch (error) {
      if (error instanceof LoadError) {
        for (const diagnostic of error.diagnostics) {
          findings.push({
            kind: 'load',
            script,
            severity: 'refusal',
            diagnostic: { ...diagnostic },
          });
        }
      } else if (
        error instanceof HostError &&
        error.code === 'state too large'
      ) {
        findings.push({ kind: error.code, script, severity: 'refusal' });
      } else {
        throw error;
      }
    }
    if (s.stopped) {
      findings.push({ kind: 'stopped', script, severity: 'refusal' });
    }
    for (const run of g.runs) {
      if (run.script === script) {
        findings.push({ kind: 'live run', script, severity: 'refusal', run });
      }
    }
  }
  for (const script of sources.keys()) {
    findings.push({ kind: 'unknown', script, severity: 'refusal' });
    if (duplicates.has(script)) {
      findings.push({ kind: 'duplicate', script, severity: 'refusal' });
    }
  }
  if (changed.size) {
    checkRetained(g, changed, replacements, findings);
  }
  findings.sort(
    (a, b) =>
      (order.get(a.script) ?? order.size) - (order.get(b.script) ?? order.size),
  );
  return { findings, changes, replacements, identities };
};
