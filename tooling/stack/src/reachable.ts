// The Reachable Operations of a function or Handler (#2634), worked out from
// source for hover: the Operations it may call directly, through the
// functions and Handlers it calls by Name, or in a Function Value it makes.
// Unlike the Recovery Offers of offers.ts, nothing hides one: a `try` that
// catches every Error still made the call, and a Lambda may run later.
// What can't be followed is a gap, and is always said. A message starts
// another Run, so a send is listed but never followed.
import {
  operationUses,
  type SemanticElement,
  type SemanticName,
  type SemanticNode,
} from '@northtalk/ts';

/** A checked source whose calls may be followed. */
export type ReachUnit = {
  /** Whether it has syntax errors, so statements may be missing from `root`. */
  broken: boolean;
  /** What to call its file, such as `events.talk`. */
  label: string;
  /** The Handlers the checker says may suspend, by Selector. */
  maySuspend: readonly string[];
  root: SemanticNode;
  text: string;
};

/** Where something is, and the calls that lead there, nearest first. */
export type Reached = {
  line: number;
  path: readonly string[];
  unit: ReachUnit;
  /** Whether it is in a Function Value made on the way. */
  value: boolean;
};
export type ReachedOperation = Reached & { grant: string; operation: string };
export type ReachedSend = Reached & {
  message: string;
  /** Absent for a Command Call that climbs the Message Path. */
  receiver?: string;
};
export type SuspensionPoint = Reached & { text: string };
/** Something that can't be followed, as a clause such as `calls f, …`. */
export type Gap = Partial<Pick<Reached, 'line'>> &
  Omit<Reached, 'line'> & { reason: string };

/** What a function or Handler may do, each kind nearest first. */
export type Reachable = {
  gaps: Gap[];
  operations: ReachedOperation[];
  points: SuspensionPoint[];
  sends: ReachedSend[];
};

/** A Fallback Handler's name here and in the checker; no Selector has a space. */
export const fallbackName = 'any message';

type Target = { kind: 'function' | 'handler'; library?: string; name: string };
/** What an expression that may be called gives. */
type Callee =
  { k: 'followed' } | { index: number; k: 'parameter' } | { k: 'unknown' };
type Argument = { at: SemanticElement; callee: Callee };
/** A parameter's default, which is in the callee's source, not the caller's. */
type Default = Argument & { parameter: string };
type Site = { at: SemanticElement; value: boolean };
type Call = Site & {
  /** Absent for a function made into a value, called with who knows what. */
  args?: Argument[];
  target: Target;
};
type Body = {
  /** Its own parameters that it calls, by position. */
  called: (Site & { index: number })[];
  calls: Call[];
  /** What each position holds when a call leaves it out. */
  defaults: Map<number, Default>;
  gaps: (Site & { reason: string })[];
  operations: (Site & { grant: string; operation: string })[];
  points: (Site & { text: string })[];
  sends: (Site & {
    message: string;
    receiver?: string;
    /** The Selector of a Command Call that no Handler answers. */
    selector?: string;
  })[];
};

const nodes = (n: SemanticNode) =>
  n.children.filter((c): c is SemanticNode => c.kind === 'node');
const word = (e: SemanticElement | undefined, ...texts: string[]) =>
  e?.kind === 'token' && e.type === 'word' && texts.includes(e.text);
const has = (n: SemanticNode, rule: string) =>
  n.children.some(c => c.kind === 'node' && c.rule === rule);
const firstName = (e: SemanticElement): SemanticName | undefined => {
  let at: SemanticElement | undefined = e;
  while (at?.kind === 'node') {
    at = at.children[0];
  }
  return at?.kind === 'name' ? at : undefined;
};
/** The one element an expression holds, through its brackets. */
const unwrap = (e: SemanticElement): SemanticElement => {
  let at = e;
  while (at.kind === 'node' && at.rule !== 'Lambda') {
    const [open, inner, close] = at.children;
    if (at.children.length === 1) {
      at = open!;
    } else if (
      at.rule === 'Primary' &&
      at.children.length === 3 &&
      open?.kind === 'token' &&
      open.type === 'op' &&
      open.text === '(' &&
      inner?.kind === 'node' &&
      close?.kind === 'token'
    ) {
      at = inner;
    } else {
      break;
    }
  }
  return at;
};

/**
 * An element's source on one line, up to `end`. It is put together from the
 * tokens, since `--` starts a comment only outside a string.
 */
const sourceOf = (unit: ReachUnit, e: SemanticElement, end = e.span.end) => {
  let text = '';
  let last = e.span.start;
  const work = [e];
  while (work.length) {
    const at = work.pop()!;
    if (at.kind === 'node') {
      for (let i = at.children.length - 1; i >= 0; i--) {
        work.push(at.children[i]!);
      }
    } else if (at.span.start < end) {
      text += at.span.start > last ? ' ' : '';
      text += unit.text.slice(at.span.start, at.span.end);
      last = at.span.end;
    }
  }
  return text.replaceAll(/\s*\n\s*/g, ' ').trim();
};
/** Source on one short line. */
const written = (unit: ReachUnit, e: SemanticElement) => {
  const text = sourceOf(unit, e);
  const shown = [...text];
  return shown.length > 40 ? `${shown.slice(0, 39).join('')}…` : text;
};
/** `move:to:` as `move … to …`. */
const phrase = (selector: string) =>
  selector.endsWith(':')
    ? selector
        .slice(0, -1)
        .split(':')
        .map(part => `${part} …`)
        .join(' ')
    : selector;

const targetOf = (name: SemanticName): Target | undefined => {
  const { binding } = name;
  return binding?.kind === 'function' || binding?.kind === 'handler'
    ? {
        kind: binding.kind,
        name: binding.importedFrom?.name ?? binding.name,
        ...(binding.importedFrom
          ? { library: binding.importedFrom.library }
          : {}),
      }
    : undefined;
};
const labelOf = ({ library, name }: Target) =>
  library ? `${library}.${phrase(name)}` : phrase(name);
const keyOf = ({ kind, name }: Target) => `${kind}\u0000${name}`;

const isJoin = (n: SemanticNode) =>
  n.rule === 'Wait' &&
  word(n.children[1], 'for') &&
  (word(n.children[2], 'all') ||
    (word(n.children[2], 'first', 'each') && word(n.children[3], 'of')));

/** What one function or Handler Clause holds, in source order, into `body`. */
const readClause = (
  unit: ReachUnit,
  clause: SemanticNode,
  uses: ReadonlyMap<SemanticNode, { grant: string; operation: string }>,
  missing: ReadonlyMap<string, string>,
  body: Body,
) => {
  const positions = new Map<number, number>();
  const rebound = new Set<number>();
  const parameters = nodes(clause).filter(
    n => n.rule === (clause.rule === 'Function' ? 'Parameter' : 'Pattern'),
  );
  parameters.forEach((parameter, i) => {
    const at =
      parameter.rule === 'Parameter' ? parameter.children[0]! : parameter;
    const name = unwrap(at);
    if (name.kind === 'name' && name.binding) {
      positions.set(name.binding.id, i);
    }
  });

  const calleeOf = (e: SemanticElement): Callee => {
    const at = unwrap(e);
    if (at.kind === 'node') {
      return { k: at.rule === 'Lambda' ? 'followed' : 'unknown' };
    }
    if (at.kind === 'token') {
      // A literal is no Function Value, so calling it only raises.
      return at.type === 'str' ||
        at.type === 'num' ||
        word(at, 'nothing', 'true', 'false', 'empty')
        ? { k: 'followed' }
        : { k: 'unknown' };
    }
    const { binding } = at;
    // The walk below says what an unreadable import leaves unknown.
    if (!binding && missing.has(at.text)) {
      return { k: 'followed' };
    }
    if (binding?.kind === 'function' || binding?.kind === 'builtin function') {
      return { k: 'followed' };
    }
    const index = binding && positions.get(binding.id);
    return index === undefined || index === null || rebound.has(binding!.id)
      ? { k: 'unknown' }
      : { k: 'parameter', index };
  };
  const callValue = (at: SemanticElement, value: boolean) => {
    const callee = calleeOf(at);
    if (callee.k === 'parameter') {
      body.called.push({ at, value, index: callee.index });
    } else if (callee.k === 'unknown') {
      const name = unwrap(at);
      body.gaps.push({
        at,
        value,
        reason:
          name.kind === 'name'
            ? `calls the Function Value ${name.text}`
            : `calls a Function Value, ${written(unit, at)}`,
      });
    }
  };
  const argumentsOf = (call: SemanticNode): Argument[] =>
    nodes(call)
      .filter(n => n.rule === 'ExpressionList')
      .flatMap(nodes)
      .filter(n => n.rule !== 'Label')
      .map(at => ({ at, callee: calleeOf(at) }));
  /** A Name that nothing in the unit answers: say so if a `use` promised it. */
  const unanswered = (
    name: SemanticName,
    value: boolean,
    does: 'calls' | 'uses' = 'calls',
  ) => {
    const library = missing.get(name.text);
    if (library !== undefined) {
      body.gaps.push({
        at: name,
        value,
        reason: `${does} ${phrase(name.text)} from ${library}, whose source can't be read`,
      });
    }
    return library !== undefined;
  };

  // The names a clause writes come first, since a loop may call one earlier.
  const writes = [clause];
  while (writes.length) {
    for (const c of writes.pop()!.children) {
      if (c.kind === 'node') {
        writes.push(c);
      } else if (c.kind === 'name' && c.binding && c.role === 'write') {
        rebound.add(c.binding.id);
      }
    }
  }
  parameters.forEach((parameter, i) => {
    const given = nodes(parameter).find(n => n.rule === 'Expression');
    if (parameter.rule === 'Parameter' && given) {
      body.defaults.set(i, {
        at: given,
        callee: calleeOf(given),
        parameter: firstName(parameter)?.text ?? written(unit, parameter),
      });
    }
  });

  // A stack, not recursion, since an expression may nest deeply.
  const work: { e: SemanticElement; join: boolean; value: boolean }[] = [
    { e: clause, join: false, value: false },
  ];
  while (work.length) {
    const { e, join, value: outer } = work.pop()!;
    if (e.kind === 'token') {
      continue;
    }
    if (e.kind === 'name') {
      // A named function used as a value may be called later, as a Lambda may.
      const target = e.role === 'value' ? targetOf(e) : undefined;
      if (target) {
        body.calls.push({ at: e, target, value: true });
      } else if (e.role === 'value' && !e.binding) {
        unanswered(e, outer, 'uses');
      }
      continue;
    }
    const value = outer || e.rule === 'Lambda';
    const waits = has(e, 'AndWait');
    const point = (at: SemanticElement, text: string) => {
      // A Lambda's Suspension Points are its own.
      if (!value) {
        body.points.push({ at, text, value });
      }
    };
    const use = uses.get(e);
    if (use) {
      body.operations.push({ at: e, value, ...use });
      // A Join's members wait at its end, not where they start.
      if (waits && !join) {
        point(e, `${use.grant}.${use.operation}`);
      }
    }
    switch (e.rule) {
      case 'Wait': {
        // Only the head of a Join, whose members have lines of their own.
        const newline = unit.text.indexOf('\n', e.span.start);
        point(e, sourceOf(unit, e, newline < 0 ? undefined : newline));
        break;
      }
      case 'Send': {
        const named = nodes(e).find(n => n.rule === 'MessageName');
        const to = e.children.findIndex(c => word(c, 'to'));
        // `send (e) with … to x` computes the message's name.
        const computed = nodes(e).find(n => n.rule === 'Expression');
        const message = named
          ? phrase(firstName(named)?.text ?? written(unit, named))
          : `(${computed ? written(unit, computed) : '…'})`;
        const receiver = e.children[to + 1];
        const send = {
          message,
          receiver: receiver ? written(unit, receiver) : '…',
        };
        body.sends.push({ at: e, value, ...send });
        if (waits && !join) {
          point(e, `send ${send.message} to ${send.receiver}`);
        }
        break;
      }
      case 'SimpleStatement': {
        const [head] = e.children;
        if (!use && head?.kind === 'name') {
          const target = targetOf(head);
          if (target) {
            body.calls.push({ at: head, target, value, args: argumentsOf(e) });
          } else {
            // Otherwise it climbs the Message Path.
            if (!unanswered(head, value)) {
              body.sends.push({
                at: head,
                value,
                message: phrase(head.text),
                selector: head.text,
              });
            }
            if (waits && !join) {
              point(head, phrase(head.text));
            }
          }
        } else if (
          head?.kind === 'node' &&
          (head.rule === 'Call' || head.rule === 'Postfix') &&
          waits &&
          !join
        ) {
          point(head, written(unit, head));
        }
        break;
      }
      case 'Call': {
        const [head] = e.children;
        if (head?.kind !== 'name') {
          break;
        }
        const target = targetOf(head);
        if (target) {
          body.calls.push({ at: head, target, value, args: argumentsOf(e) });
        } else if (head.binding) {
          callValue(head, value);
        } else if (!unanswered(head, value)) {
          body.gaps.push({
            at: head,
            value,
            reason: `calls ${head.text}, which doesn't resolve`,
          });
        }
        break;
      }
      case 'Postfix':
        e.children.forEach((c, i) => {
          if (c.kind !== 'node' || c.rule !== 'CallArgs') {
            return;
          }
          if (i === 1) {
            callValue(e.children[0]!, value);
          } else {
            body.gaps.push({
              at: e,
              value,
              reason: `calls a Function Value, ${written(unit, e)}`,
            });
          }
        });
        break;
    }
    for (let i = e.children.length - 1; i >= 0; i--) {
      work.push({ e: e.children[i]!, value, join: join || isJoin(e) });
    }
  }
};

/** The Names a unit's `use`s promise but nothing gives, with the Library. */
const missingImports = (root: SemanticNode) => {
  const missing = new Map<string, string>();
  for (const use of nodes(root).flatMap(nodes)) {
    const library = nodes(use)
      .filter(n => n.rule === 'Name')
      .at(-1);
    if (use.rule !== 'Use' || !library) {
      continue;
    }
    for (const item of nodes(use).filter(n => n.rule === 'UseItem')) {
      const names = nodes(item).flatMap(n => firstName(n) ?? []);
      if (names.length && names.every(n => !n.binding)) {
        missing.set(names.at(-1)!.text, firstName(library)?.text ?? '');
      }
    }
  }
  return missing;
};

type Bodies = ReadonlyMap<string, Body>;
const bodies = new WeakMap<SemanticNode, Bodies>();
/** Each function's Body, and each Handler's, whose Clauses share one. */
const bodiesOf = (unit: ReachUnit): Bodies => {
  const known = bodies.get(unit.root);
  if (known) {
    return known;
  }
  const uses = new Map(
    operationUses(unit.root).map(use => [
      use.node,
      { grant: use.capability, operation: use.operation },
    ]),
  );
  const missing = missingImports(unit.root);
  const out = new Map<string, Body>();
  // A `private` declaration is a Declaration inside one.
  const work = nodes(unit.root);
  while (work.length) {
    const node = work.shift()!;
    if (node.rule === 'Declaration') {
      work.unshift(...nodes(node));
      continue;
    }
    if (node.rule !== 'Function' && node.rule !== 'Handler') {
      continue;
    }
    const named = nodes(node).find(
      n => n.rule === 'Name' || n.rule === 'MessageName',
    );
    const name = named ? firstName(named)?.text : fallbackName;
    if (name === undefined) {
      continue;
    }
    const kind = node.rule === 'Function' ? 'function' : 'handler';
    const key = keyOf({ kind, name });
    const body: Body = out.get(key) ?? {
      calls: [],
      called: [],
      defaults: new Map(),
      gaps: [],
      operations: [],
      points: [],
      sends: [],
    };
    out.set(key, body);
    readClause(unit, node, uses, missing, body);
  }
  bodies.set(unit.root, out);
  return out;
};

const bySource = (a: Site, b: Site) => a.at.span.start - b.at.span.start;

type Visit = {
  body: Body;
  path: string[];
  unit: ReachUnit;
  value: boolean;
};

/** What the calls of a workspace lead to. */
export type Lookups = {
  /**
   * The Operation a Host Command's Selector calls. The checker resolves a
   * Script's own, but a Library is checked without Grants.
   */
  command: (
    selector: string,
  ) => { grant: string; operation: string } | undefined;
  /** A Library's unit, or nothing when its source isn't known. */
  library: (name: string) => ReachUnit | undefined;
};

/** What the function or Handler `name` of `home` may do. */
export const reachableFrom = (
  home: ReachUnit,
  kind: 'function' | 'handler',
  name: string,
  lookups: Lookups,
): Reachable | undefined => {
  const start = bodiesOf(home).get(keyOf({ kind, name }));
  if (!start) {
    return undefined;
  }
  const gaps: Gap[] = [];
  const answer = (unit: ReachUnit, target: Target) => {
    const there = target.library ? lookups.library(target.library) : unit;
    const body = there && bodiesOf(there).get(keyOf(target));
    return body && { body, unit: there };
  };

  // Breadth first, so the first way to a Body has the fewest calls, and the
  // first in source order among those. A Body may be reached both by calls
  // and only in a Function Value; the calls say more, so both are walked.
  const visits: Visit[] = [{ body: start, unit: home, path: [], value: false }];
  const seen = { plain: new Set([start]), value: new Set<Body>() };
  for (const visit of visits) {
    for (const call of visit.body.calls) {
      const found = answer(visit.unit, call.target);
      const value = visit.value || call.value;
      if (
        found &&
        !seen.plain.has(found.body) &&
        !(value && seen.value.has(found.body))
      ) {
        seen[value ? 'value' : 'plain'].add(found.body);
        visits.push({
          ...found,
          path: [...visit.path, labelOf(call.target)],
          value,
        });
      }
    }
  }

  // The parameters each Body calls, itself or by handing them on.
  const called = new Map<Body, Set<number>>();
  for (const { body } of visits) {
    called.set(body, new Set(body.called.map(c => c.index)));
  }
  /**
   * What `call` gives the parameters its target calls: arguments of its own,
   * and the target's defaults for those it leaves out.
   */
  const calledArguments = (visit: Visit, call: Call) => {
    const given: Argument[] = [];
    const defaults: (Default & { unit: ReachUnit })[] = [];
    const found = call.args && answer(visit.unit, call.target);
    for (const index of (found && called.get(found.body)) ?? []) {
      const argument = call.args![index];
      const left = found!.body.defaults.get(index);
      if (argument) {
        given.push(argument);
      } else if (left) {
        defaults.push({ ...left, unit: found!.unit });
      }
    }
    return { given, defaults };
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const visit of visits) {
      const own = called.get(visit.body)!;
      for (const call of visit.body.calls) {
        for (const { callee } of calledArguments(visit, call).given) {
          if (callee.k === 'parameter' && !own.has(callee.index)) {
            own.add(callee.index);
            changed = true;
          }
        }
      }
    }
  }

  // Bodies whose callers aren't known here: the first, and a named function
  // made into a value. What they do with their parameters can't be known.
  const open = new Set([start]);
  for (const visit of visits) {
    for (const call of visit.body.calls) {
      const found = call.args ? undefined : answer(visit.unit, call.target);
      if (found) {
        open.add(found.body);
      }
    }
  }
  const operations: ReachedOperation[] = [];
  const points: SuspensionPoint[] = [];
  const sends: ReachedSend[] = [];
  for (const visit of visits) {
    const { body, path, unit } = visit;
    const reached = ({ at, value }: Site): Reached => ({
      line: at.span.line,
      path,
      unit,
      value: visit.value || value,
    });
    // Each list is in source order, whichever way a site was found.
    const used = [...body.operations];
    for (const s of body.sends) {
      const command = s.selector && lookups.command(s.selector);
      if (command) {
        used.push({ at: s.at, value: s.value, ...command });
        continue;
      }
      sends.push({
        ...reached(s),
        message: s.message,
        ...(s.receiver === undefined ? {} : { receiver: s.receiver }),
      });
    }
    operations.push(
      ...used.sort(bySource).map(o => ({
        ...reached(o),
        grant: o.grant,
        operation: o.operation,
      })),
    );
    if (!visit.value) {
      points.push(...body.points.map(p => ({ ...reached(p), text: p.text })));
    }
    const unknown = [...body.gaps];
    if (open.has(body)) {
      unknown.push(
        ...body.called.map(c => ({
          at: c.at,
          value: c.value,
          reason: `calls the Function Value ${written(unit, c.at)}`,
        })),
      );
    }
    for (const call of body.calls) {
      if (!answer(unit, call.target)) {
        unknown.push({
          at: call.at,
          value: call.value,
          reason: `calls ${labelOf(call.target)}, whose source can't be read`,
        });
      }
      const { given, defaults } = calledArguments(visit, call);
      for (const { at, callee } of given) {
        if (
          callee.k === 'unknown' ||
          (callee.k === 'parameter' && open.has(body))
        ) {
          unknown.push({
            at,
            value: call.value,
            reason: `passes ${written(unit, at)} to ${labelOf(call.target)}, which calls it`,
          });
        }
      }
      for (const left of defaults) {
        if (left.callee.k === 'unknown') {
          gaps.push({
            line: left.at.span.line,
            path: [...path, labelOf(call.target)],
            reason: `calls the default of ${left.parameter}, ${written(left.unit, left.at)}`,
            unit: left.unit,
            value: visit.value || call.value,
          });
        }
      }
    }
    gaps.push(
      ...unknown.sort(bySource).map(g => ({ ...reached(g), reason: g.reason })),
    );
  }
  for (const unit of new Set(visits.map(v => v.unit))) {
    if (unit.broken) {
      gaps.push({
        reason: `${unit.label} has syntax errors`,
        path: [],
        unit,
        value: false,
      });
    }
  }
  return {
    gaps: nearest(gaps, g => g.reason),
    operations: nearest(operations, o => `${o.grant}\u0000${o.operation}`),
    points,
    sends: nearest(sends, s => `${s.message}\u0000${s.receiver ?? ''}`),
  };
};

/**
 * Each thing once, nearest first. One reached by calls alone is kept over
 * one in a Function Value, since that is certain to be this Run's.
 */
const nearest = <T extends Reached | Gap>(
  all: T[],
  key: (item: T) => string,
) => {
  const best = new Map<string, T>();
  for (const item of all) {
    const known = best.get(key(item));
    if (
      !known ||
      (known.value && !item.value) ||
      (known.value === item.value && item.path.length < known.path.length)
    ) {
      // Moved to the end too, so the order is that of what is kept.
      best.delete(key(item));
      best.set(key(item), item);
    }
  }
  return [...best.values()].sort((a, b) => a.path.length - b.path.length);
};
