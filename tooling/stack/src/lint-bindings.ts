// Advice over the Core's recovered bindings. Never execute Script or Host code.
import type {
  GrantDecls,
  SemanticElement,
  SemanticName,
  SemanticNode,
  SemanticTree,
  SourceSpan,
} from '@northtalk/ts';
import { builtins, properties } from './generated/lints';
import type { LintId } from './lint';
import { lintCatches } from './lint-catches';
import { commandSelectors, type HostManifest } from './lsp/manifest';
import { expression, propertyRead } from './lsp/properties';

type Emit = (
  id: LintId,
  span: SourceSpan,
  params?: Record<string, string | number>,
) => void;
export const nodes = (node: SemanticNode) =>
  node.children.filter((e): e is SemanticNode => e.kind === 'node');
const leaves = (node: SemanticNode) =>
  node.children.filter(e => e.kind !== 'node');
export const child = (node: SemanticNode, rule: SemanticNode['rule']) =>
  nodes(node).find(e => e.rule === rule);
const boundary = (node: SemanticNode) =>
  ['Handler', 'Function', 'Lambda'].includes(node.rule);
export const elements = (
  root: SemanticNode,
  enterBodies = false,
): SemanticElement[] => {
  const out: SemanticElement[] = [];
  const work: SemanticElement[] = [root];
  while (work.length) {
    const e = work.pop()!;
    out.push(e);
    if (e.kind === 'node' && (enterBodies || !boundary(e))) {
      for (let i = e.children.length - 1; i >= 0; i--) {
        work.push(e.children[i]!);
      }
    }
  }
  return out;
};
export const first = (node: SemanticNode) => {
  let e: SemanticElement = node;
  while (e.kind === 'node' && e.children.length) {
    e = e.children[0]!;
  }
  return e.kind === 'node' ? undefined : e;
};
export const unwrap = (root: SemanticNode): SemanticElement => {
  let e: SemanticElement = root;
  const wrappers = new Set([
    'Expression',
    'Default',
    'Or',
    'And',
    'Not',
    'Comparison',
    'Concat',
    'Range',
    'Additive',
    'Multiplicative',
    'Power',
    'Unary',
    'Conversion',
    'ChunkLevel',
    'Postfix',
    'Primary',
    'Name',
    'Container',
  ]);
  while (e.kind === 'node' && wrappers.has(e.rule)) {
    const content: SemanticElement[] = e.children.filter(
      c => c.kind !== 'token' || !['(', ')'].includes(c.text),
    );
    if (content.length !== 1) {
      break;
    }
    e = content[0]!;
  }
  return e;
};
// A node's tokens and names, in source order, bodies included.
const words = (node: SemanticNode) =>
  elements(node, true).filter(
    (x): x is Exclude<SemanticElement, SemanticNode> => x.kind !== 'node',
  );
const message = (node: SemanticNode) => {
  const name = child(node, 'MessageName');
  return name && first(name);
};
const propertyNames = new Set<string>(properties);

type Pattern =
  | { kind: 'any' }
  | { kind: 'literal'; signature: string }
  | { items: Pattern[]; kind: 'list'; rest: boolean }
  | { entries: Map<string, Pattern>; kind: 'map' }
  | { kind: 'opaque' };
const any: Pattern = { kind: 'any' };
const opaque: Pattern = { kind: 'opaque' };

// Only prove coverage for names/wildcards, literal patterns and structural
// lists/maps. Pins and Text/Binary Patterns depend on values or matcher rules.
const patternIndex = (order: SemanticElement[]) => {
  const patterns = new Map<SemanticNode, Pattern>();
  for (const e of [...order].reverse()) {
    if (e.kind !== 'node') {
      continue;
    }
    if (e.rule === 'Pattern') {
      patterns.set(e, patterns.get(child(e, 'PatternPrimary')!) ?? opaque);
    } else if (e.rule === 'PatternPrimary') {
      const head = first(e);
      const ps = nodes(e).filter(n => n.rule === 'Pattern');
      if (
        e.children.length === 1 &&
        (head?.kind === 'name' || head?.text === '_')
      ) {
        patterns.set(e, any);
      } else if (head?.text === '[') {
        patterns.set(e, {
          kind: 'list',
          items: ps.map(p => patterns.get(p) ?? opaque),
          rest: leaves(e).some(t => t.text === '...'),
        });
      } else if (head?.text === '{') {
        const entries = new Map<string, Pattern>();
        for (let i = 0; i < e.children.length; i++) {
          const item = e.children[i]!;
          if (item.kind === 'node' && item.rule === 'MapKey') {
            const value = e.children[i + 1];
            entries.set(
              first(item)!.text,
              value?.kind === 'node' ? (patterns.get(value) ?? opaque) : opaque,
            );
          } else if (item.kind === 'node' && item.rule === 'Name') {
            entries.set(first(item)!.text, any);
          }
        }
        patterns.set(e, { kind: 'map', entries });
      } else {
        const content = elements(e).filter(c => c.kind !== 'node');
        if (
          content.every(c => c.kind === 'token') &&
          content.length &&
          head?.kind === 'token' &&
          (['str', 'num'].includes(head.type) ||
            ['-', 'true', 'false', 'nothing'].includes(head.text))
        ) {
          patterns.set(e, {
            kind: 'literal',
            signature: JSON.stringify(
              content.map(c => [c.kind === 'token' ? c.type : c.kind, c.text]),
            ),
          });
        } else {
          patterns.set(e, opaque);
        }
      }
    }
  }
  return patterns;
};
const covers = (earlier: Pattern, later: Pattern): boolean => {
  const work: [Pattern, Pattern][] = [[earlier, later]];
  while (work.length) {
    const [a, b] = work.pop()!;
    if (a.kind === 'any') {
      continue;
    }
    if (a.kind === 'opaque' || a.kind !== b.kind) {
      return false;
    }
    if (a.kind === 'literal' && b.kind === 'literal') {
      if (a.signature !== b.signature) {
        return false;
      }
    } else if (a.kind === 'list' && b.kind === 'list') {
      if (
        a.rest
          ? b.items.length < a.items.length
          : b.rest || b.items.length !== a.items.length
      ) {
        return false;
      }
      for (let i = 0; i < a.items.length; i++) {
        work.push([a.items[i]!, b.items[i]!]);
      }
    } else if (a.kind === 'map' && b.kind === 'map') {
      for (const [key, value] of a.entries) {
        const other = b.entries.get(key);
        if (!other) {
          return false;
        }
        work.push([value, other]);
      }
    }
  }
  return true;
};

type KeyRead = { at: SourceSpan; base: SemanticNode; key: string | null };
export const keyRead = (root: SemanticNode): KeyRead | undefined => {
  const e = unwrap(root);
  if (e.kind !== 'node') {
    return;
  }
  if (e.rule === 'The') {
    const direct = leaves(e);
    const base = nodes(e).at(-1);
    if (!base || !direct.some(t => t.text === 'of')) {
      return;
    }
    const optional =
      direct[1]?.kind === 'token' &&
      direct[1].type === 'word' &&
      direct[1].text === 'optional';
    const keyNode = child(e, 'Key');
    if (
      !optional &&
      !keyNode &&
      direct[1]?.kind === 'token' &&
      direct[1].type === 'word' &&
      direct.length > 3
    ) {
      return;
    }
    const key = keyNode ? first(keyNode) : direct[optional ? 2 : 1];
    if (keyNode && leaves(keyNode).length > 1) {
      return optional
        ? { at: keyNode.span, base, key: 'code points' }
        : undefined;
    }
    // Optional reads always use map keys, including Built-in spellings.
    if (
      !optional &&
      key?.kind === 'token' &&
      key.type === 'word' &&
      propertyNames.has(key.text)
    ) {
      return;
    }
    if (key?.kind === 'token' && key.type === 'op' && key.text === '(') {
      return { at: e.span, base, key: null };
    }
    if (key) {
      return { at: key.span, base, key: key.text };
    }
  } else if (e.rule === 'Postfix') {
    const last = nodes(e).at(-1);
    const key = last?.rule === 'Key' ? last : undefined;
    const base = child(e, 'Primary');
    const name = key && first(key);
    if (
      base &&
      key &&
      leaves(key).length === 1 &&
      name &&
      !propertyNames.has(name.text)
    ) {
      // A chain's final lookup has a different base; leave it unknown.
      return {
        at: name.span,
        base: nodes(e).length === 2 ? base : e,
        key: name.text,
      };
    }
  }
};
// A map literal's keys, shorthand included; a spread's aren't known (ADR 0189).
const literalKeys = (root: SemanticNode): Set<string> | undefined => {
  const value = unwrap(root);
  return value.kind === 'node' &&
    value.rule === 'Map' &&
    !leaves(value).some(t => t.text === '...')
    ? new Set(
        nodes(value)
          .filter(n => n.rule === 'MapKey' || n.rule === 'Name')
          .map(n => first(n)!.text),
      )
    : undefined;
};

const sameBinding = (a: SemanticNode, b: SemanticNode) => {
  const left = unwrap(a);
  const right = unwrap(b);
  return (
    left.kind === 'name' &&
    right.kind === 'name' &&
    left.binding !== null &&
    left.binding.id === right.binding?.id
  );
};
const presenceProofs = (
  expression: SemanticNode,
  read: KeyRead,
): SourceSpan[] => {
  const proofs: SourceSpan[] = [];
  const work: SemanticElement[] = [unwrap(expression)];
  while (work.length) {
    const e = work.pop()!;
    if (e.kind !== 'node') {
      continue;
    }
    if (e.rule === 'And') {
      work.push(...nodes(e).map(unwrap));
      continue;
    }
    if (
      e.rule !== 'Comparison' ||
      leaves(e)
        .map(t => t.text)
        .join(' ') !== 'is in'
    ) {
      continue;
    }
    const args = nodes(e).filter(n => n.rule === 'Concat');
    const key = args[0] && unwrap(args[0]);
    const collection = args[1] && unwrap(args[1]);
    if (
      key?.kind !== 'token' ||
      key.type !== 'str' ||
      key.text !== read.key ||
      collection?.kind !== 'node' ||
      collection.rule !== 'The'
    ) {
      continue;
    }
    const property = child(collection, 'Key');
    const base = child(collection, 'Postfix');
    if (
      property &&
      first(property)?.text === 'keys' &&
      base &&
      sameBinding(base, read.base)
    ) {
      proofs.push(e.span);
    }
  }
  return proofs;
};
const unchangedSince = (
  root: SemanticNode,
  read: KeyRead,
  after: number,
  before: number,
) => {
  const base = unwrap(read.base);
  if (base.kind !== 'name' || !base.binding) {
    return false;
  }
  return !elements(root).some(
    e =>
      e.span.start >= after &&
      e.span.start < before &&
      ((e.kind === 'name' &&
        e.role === 'write' &&
        e.binding?.id === base.binding!.id) ||
        (base.binding!.kind === 'script variable' &&
          ((e.kind === 'node' &&
            [
              'Call',
              'CallArgs',
              'AskTell',
              'OperationLine',
              'Send',
              'Wait',
            ].includes(e.rule)) ||
            (e.kind === 'name' && e.role === 'command')))),
  );
};
const atMostOnce = (node: SemanticNode) => {
  const expression = child(node, 'Expression');
  const count = expression && unwrap(expression);
  return (
    leaves(node).some(t => t.text === 'times') &&
    count?.kind === 'token' &&
    count.type === 'num' &&
    Number(count.text) <= 1
  );
};
const presenceGuard = (
  node: SemanticNode,
  read: KeyRead,
  parents: Map<SemanticElement, SemanticNode>,
): boolean => {
  let current: SemanticElement = node;
  while (parents.has(current)) {
    const parent: SemanticNode = parents.get(current)!;
    if (boundary(parent)) {
      break;
    }
    const valid = (expression: SemanticNode) =>
      presenceProofs(expression, read).some(proof => {
        if (!unchangedSince(parent, read, proof.end, node.span.start)) {
          return false;
        }
        let inside: SemanticElement = node;
        while (inside !== parent && parents.has(inside)) {
          const loop: SemanticNode = parents.get(inside)!;
          if (
            loop.rule === 'Repeat' &&
            loop.span.start >= proof.end &&
            !atMostOnce(loop) &&
            !unchangedSince(loop, read, loop.span.start, loop.span.end)
          ) {
            return false;
          }
          inside = loop;
        }
        return true;
      });
    if (parent.rule === 'And') {
      const before = parent.children.slice(0, parent.children.indexOf(current));
      if (before.some(e => e.kind === 'node' && valid(e))) {
        return true;
      }
    }
    if (parent.rule === 'If') {
      const condition = child(parent, 'Expression');
      const body = nodes(parent).find(
        e => e.rule === 'Block' || e.rule === 'SimpleStatement',
      );
      if (body === current && condition && valid(condition)) {
        return true;
      }
    }
    current = parent;
  }
  return false;
};

// Expression errors are catchable; allocation/Fuel Limit Faults are not.
// Boundaries create code values rather than execute their bodies.
const mayFail = (root: SemanticNode): boolean =>
  elements(root).some(e => {
    if (e.kind !== 'node') {
      return false;
    }
    const direct = leaves(e);
    return (
      [
        'Call',
        'The',
        'Chunk',
        'MatchSearch',
        'ReplaceExpression',
        'Send',
        'AskTell',
        'OperationLine',
        'Wait',
        'BinaryBuild',
      ].includes(e.rule) ||
      (e.rule === 'Postfix' && (!!child(e, 'Key') || !!child(e, 'CallArgs'))) ||
      ([
        'Conversion',
        'Unary',
        'Power',
        'Multiplicative',
        'Additive',
        'Range',
        'Concat',
        'Comparison',
        'And',
        'Or',
        'Not',
      ].includes(e.rule) &&
        direct.length > 0) ||
      (e.rule === 'Element' && direct.some(t => t.text === '...')) ||
      (e.rule === 'SimpleStatement' &&
        (first(e)?.kind === 'name' ||
          !['put', 'return', 'pass', 'veto', 'exit', 'next'].includes(
            first(e)?.text ?? '',
          )))
    );
  });

type Escape = 'run' | 'loop' | 'next' | 'throw';
type Flow = {
  canError: boolean;
  errors: Set<SemanticName>;
  escapes: Map<Escape, Set<SemanticName>>;
  live: boolean;
  writes: Set<SemanticName>;
};
const flowFrom = (writes: Iterable<SemanticName> = []): Flow => ({
  live: true,
  writes: new Set(writes),
  canError: false,
  errors: new Set(),
  escapes: new Map(),
});
const union = (sets: Iterable<SemanticName>[]) =>
  new Set(sets.flatMap(s => [...s]));
const mergeFlows = (target: Flow, branches: Flow[]) => {
  target.live = branches.some(b => b.live);
  target.writes = union(branches.filter(b => b.live).map(b => b.writes));
  target.canError ||= branches.some(b => b.canError);
  target.errors = union([target.errors, ...branches.map(b => b.errors)]);
  for (const branch of branches) {
    for (const [kind, writes] of branch.escapes) {
      target.escapes.set(kind, union([target.escapes.get(kind) ?? [], writes]));
    }
  }
};

// The work stack follows statement order without recursive syntax walks.
// Branches carry separate writes; finally runs even on an escaping path, and
// loop back edges expose writes to errors reachable on a later iteration.
const lintTry = (body: SemanticNode, emit: Emit) => {
  const work: (() => void)[] = [];
  const emitted = new Set<SemanticName>();
  const fail = (flow: Flow) => {
    flow.canError = true;
    flow.errors = union([flow.errors, flow.writes]);
    for (const write of flow.writes) {
      if (!emitted.has(write)) {
        emitted.add(write);
        emit('try-write-before-fail', write.span, { name: write.text });
      }
    }
  };
  const schedule = (node: SemanticNode, flow: Flow) =>
    work.push(() => {
      if (!flow.live || boundary(node)) {
        return;
      }
      const children = nodes(node);
      const bodies = children.filter(c =>
        ['Block', 'SimpleStatement'].includes(c.rule),
      );
      if (node.rule === 'Block' || node.rule === 'Statement') {
        for (const inner of children.reverse()) {
          schedule(inner, flow);
        }
        return;
      }
      // A Timeout Block's duration, then its body, in sequence (ADR 0073).
      if (node.rule === 'TimeoutBlock') {
        const duration = children.find(c => c.rule === 'Expression');
        if (duration && mayFail(duration)) {
          fail(flow);
        }
        const body = children.find(c => c.rule === 'Block');
        if (body) {
          schedule(body, flow);
        }
        return;
      }
      if (node.rule === 'Try') {
        const protectedFlow = flowFrom(flow.writes);
        const finallyIndex = node.children.findIndex(
          e => e.kind === 'token' && e.text === 'finally',
        );
        const cleanup =
          finallyIndex < 0
            ? undefined
            : node.children
                .slice(finallyIndex + 1)
                .find(
                  (e): e is SemanticNode =>
                    e.kind === 'node' && e.rule === 'Block',
                );
        const catches = bodies.slice(1).filter(b => b !== cleanup);
        const finish = () => {
          if (!cleanup) {
            return;
          }
          const wasLive = flow.live;
          const normalWrites = new Set(flow.writes);
          const escapes = new Map(flow.escapes);
          const incoming = union([
            flow.writes,
            flow.errors,
            ...escapes.values(),
          ]);
          const cleanupFlow = flowFrom(incoming);
          work.push(() => {
            flow.canError ||= cleanupFlow.canError;
            flow.errors = union([flow.errors, cleanupFlow.errors]);
            flow.live = wasLive && cleanupFlow.live;
            const introduced = new Set(
              [...cleanupFlow.writes].filter(write => !incoming.has(write)),
            );
            flow.writes = union([normalWrites, introduced]);
            flow.escapes = cleanupFlow.live ? escapes : new Map();
            if (cleanupFlow.live) {
              for (const [kind, writes] of flow.escapes) {
                flow.escapes.set(kind, union([writes, introduced]));
              }
            }
            for (const [kind, writes] of cleanupFlow.escapes) {
              flow.escapes.set(
                kind,
                union([flow.escapes.get(kind) ?? [], writes]),
              );
            }
          });
          schedule(cleanup, cleanupFlow);
        };
        work.push(() => {
          const branches = [protectedFlow];
          work.push(() => {
            mergeFlows(flow, branches);
            finish();
          });
          if (protectedFlow.canError) {
            for (const catcher of [...catches].reverse()) {
              const caughtFlow = flowFrom(protectedFlow.errors);
              branches.push(caughtFlow);
              schedule(catcher, caughtFlow);
            }
          }
        });
        if (bodies[0]) {
          schedule(bodies[0], protectedFlow);
        }
        return;
      }
      if (['If', 'Match', 'Repeat'].includes(node.rule)) {
        const headerFails = children
          .filter(
            c => !['Block', 'SimpleStatement', 'Pattern'].includes(c.rule),
          )
          .some(mayFail);
        if (headerFails) {
          fail(flow);
        }
        const branches = bodies.map(() => flowFrom(flow.writes));
        const skipped = flowFrom(flow.writes);
        if (node.rule === 'Repeat') {
          const once = atMostOnce(node);
          work.push(() => {
            for (const branch of branches) {
              const next = branch.escapes.get('next');
              const back = union([
                branch.live ? branch.writes : [],
                next ?? [],
              ]);
              if (!once && (branch.canError || headerFails) && back.size) {
                fail(flowFrom(back));
              }
              const breaks = branch.escapes.get('loop');
              // A loop transfer reaches the loop's next iteration or successor,
              // while a Run exit remains escaping for an enclosing finally.
              if (next || breaks) {
                branches.push(flowFrom(union([next ?? [], breaks ?? []])));
              }
              branch.escapes.delete('next');
              branch.escapes.delete('loop');
            }
            mergeFlows(flow, [...branches, skipped]);
          });
        } else {
          if (
            node.rule !== 'If' ||
            !leaves(node).some(t => t.text === 'else')
          ) {
            branches.push(skipped);
          }
          work.push(() => mergeFlows(flow, branches));
        }
        for (let i = bodies.length - 1; i >= 0; i--) {
          schedule(bodies[i]!, branches[i]!);
        }
        return;
      }
      if (mayFail(node)) {
        fail(flow);
      }
      for (const e of elements(node)) {
        if (
          e.kind === 'name' &&
          e.role === 'write' &&
          e.binding?.kind === 'script variable'
        ) {
          flow.writes.add(e);
        }
      }
      const head = first(node)?.text;
      if (
        head &&
        ['return', 'throw', 'pass', 'veto', 'exit', 'next'].includes(head)
      ) {
        const kind: Escape =
          head === 'exit'
            ? 'loop'
            : head === 'next'
              ? 'next'
              : head === 'throw'
                ? 'throw'
                : 'run';
        flow.escapes.set(
          kind,
          union([flow.escapes.get(kind) ?? [], flow.writes]),
        );
        flow.live = false;
      }
    });
  schedule(body, flowFrom());
  while (work.length) {
    work.pop()!();
  }
};

// The hint recognizes the adjacent initialization idiom; it never rewrites
// the body. Binding identity avoids advice for a Lambda's shadowing local.
const lintCollecting = (block: SemanticNode, emit: Emit) => {
  const statements = nodes(block).filter(n => n.rule === 'Statement');
  for (let i = 1; i < statements.length; i++) {
    const loop = child(statements[i]!, 'Repeat');
    const init = child(statements[i - 1]!, 'SimpleStatement');
    if (
      !loop ||
      child(loop, 'Collecting') ||
      !init ||
      leaves(init)
        .map(t => t.text)
        .join(' ') !== 'put into'
    ) {
      continue;
    }
    const expression = child(init, 'Expression');
    const value = expression && unwrap(expression);
    const container = child(init, 'Container');
    const target = container && unwrap(container);
    if (
      value?.kind !== 'node' ||
      value.rule !== 'List' ||
      nodes(value).length ||
      target?.kind !== 'name' ||
      !target.binding ||
      !['local', 'parameter'].includes(target.binding.kind)
    ) {
      continue;
    }
    const pattern = child(loop, 'Pattern');
    if (
      pattern &&
      elements(pattern).some(
        e =>
          e.kind === 'name' &&
          e.role === 'binding' &&
          e.binding?.id === target.binding!.id,
      )
    ) {
      continue;
    }
    const body = child(loop, 'Block');
    if (
      body &&
      elements(body).some(e => {
        if (
          e.kind !== 'node' ||
          e.rule !== 'SimpleStatement' ||
          leaves(e)
            .map(t => t.text)
            .join(' ') !== 'put after'
        ) {
          return false;
        }
        const container = child(e, 'Container');
        const appended = container && unwrap(container);
        return (
          appended?.kind === 'name' &&
          appended.binding?.id === target.binding!.id
        );
      })
    ) {
      emit('suggest-collecting', first(loop)!.span, { name: target.text });
    }
  }
};

// `filter(xs, given o: …)` is a Whose Clause when its Lambda's body would be
// a valid condition: it calls only Built-ins, holds no Lambda and doesn't read
// the body's `it`, which a Whose Clause rebinds (ADR 0074).
const lintWhose = (
  all: SemanticElement[],
  suppliedLibraries: Set<string>,
  emit: Emit,
) => {
  for (const call of all) {
    if (call.kind !== 'node' || call.rule !== 'Call') {
      continue;
    }
    const fn = first(call);
    const imported = fn?.kind === 'name' && fn.binding?.importedFrom;
    if (
      !imported ||
      imported.library !== 'list' ||
      imported.name !== 'filter' ||
      suppliedLibraries.has('list')
    ) {
      continue;
    }
    const args = child(call, 'ExpressionList');
    const operands = args ? nodes(args) : [];
    const lambda = operands.length === 2 ? unwrap(operands[1]!) : undefined;
    if (lambda?.kind !== 'node' || lambda.rule !== 'Lambda') {
      continue;
    }
    // One plain parameter: a Pattern of one PatternPrimary holding a name.
    const params = nodes(lambda).filter(n => n.rule === 'Pattern');
    const [primary] = params.length === 1 ? params[0]!.children : [];
    const param =
      primary?.kind === 'node' &&
      primary.rule === 'PatternPrimary' &&
      primary.children.length === 1
        ? primary.children[0]
        : undefined;
    const body = child(lambda, 'Expression');
    if (
      param?.kind !== 'name' ||
      !leaves(lambda).some(t => t.text === ':') ||
      !body ||
      elements(body, true).some(
        e =>
          (e.kind === 'node' &&
            (e.rule === 'Lambda' ||
              e.rule === 'Error' ||
              (e.rule === 'Call' &&
                first(e)?.kind === 'name' &&
                (first(e) as SemanticName).binding?.kind !==
                  'builtin function'))) ||
          (e.kind === 'name' && e.text === 'it'),
      )
    ) {
      continue;
    }
    emit('suggest-whose', fn.span, { name: param.text });
  }
};

// `put [] into acc`, then `repeat for each x in xs` whose body is only `if c
// then put x after acc`, is `put every item of xs whose c into acc` with `x`
// read as `it` (ADR 0074), when xs is known to be a list: `repeat for each`
// raises on anything else, where `every item of` would walk text's items. The
// condition must be one a Whose Clause allows that doesn't read acc or `it`,
// `x` must not be read after the loop, and no `try` may see a partial acc.
const everyOf = (
  init: SemanticNode,
  loop: SemanticNode,
  isList: (expression: SemanticNode) => boolean,
  parents: Map<SemanticElement, SemanticNode>,
  declaration: SemanticNode | undefined,
) => {
  const value = child(init, 'Expression');
  const list = value && unwrap(value);
  const container = child(init, 'Container');
  const acc = container && unwrap(container);
  if (
    leaves(init)
      .map(t => t.text)
      .join(' ') !== 'put into' ||
    list?.kind !== 'node' ||
    list.rule !== 'List' ||
    nodes(list).length ||
    acc?.kind !== 'name' ||
    acc.binding?.kind !== 'local' ||
    leaves(loop)
      .slice(0, 3)
      .map(t => t.text)
      .join(' ') !== 'repeat for each' ||
    leaves(loop).some(t => t.text === 'by') ||
    child(loop, 'Collecting') ||
    child(loop, 'Counting')
  ) {
    return undefined;
  }
  const pattern = child(loop, 'Pattern');
  const primary =
    pattern?.children.length === 1 ? pattern.children[0] : undefined;
  const x =
    primary?.kind === 'node' &&
    primary.rule === 'PatternPrimary' &&
    primary.children.length === 1 &&
    primary.children[0]!.kind === 'name'
      ? primary.children[0]
      : undefined;
  const source = child(loop, 'Expression');
  const body = child(loop, 'Block');
  const statements = body ? nodes(body) : [];
  const branch =
    statements.length === 1 ? child(statements[0]!, 'If') : undefined;
  if (
    x?.kind !== 'name' ||
    !x.binding ||
    !source ||
    !isList(source) ||
    !branch ||
    leaves(branch).some(t => t.text === 'else')
  ) {
    return undefined;
  }
  const condition = child(branch, 'Expression');
  let put = child(branch, 'SimpleStatement');
  const block = child(branch, 'Block');
  if (!put && block && nodes(block).length === 1) {
    put = child(nodes(block)[0]!, 'SimpleStatement');
  }
  const putValue = put && child(put, 'Expression');
  const appended = putValue && unwrap(putValue);
  const target = put && child(put, 'Container');
  const into = target && unwrap(target);
  if (
    !condition ||
    !put ||
    leaves(put)
      .map(t => t.text)
      .join(' ') !== 'put after' ||
    appended?.kind !== 'name' ||
    appended.binding?.id !== x.binding.id ||
    into?.kind !== 'name' ||
    into.binding?.id !== acc.binding.id
  ) {
    return undefined;
  }
  const accId = acc.binding.id;
  const xId = x.binding.id;
  if (
    elements(condition, true).some(
      e =>
        (e.kind === 'node' &&
          (e.rule === 'Lambda' ||
            e.rule === 'Error' ||
            (e.rule === 'Call' &&
              (first(e) as SemanticName | undefined)?.binding?.kind !==
                'builtin function'))) ||
        (e.kind === 'name' && (e.text === 'it' || e.binding?.id === accId)),
    ) ||
    elements(source, true).some(
      e => e.kind === 'name' && e.binding?.id === accId,
    )
  ) {
    return undefined;
  }
  const inLoop = new Set(elements(loop, true));
  const outside = declaration
    ? elements(declaration, true).filter(
        e => e.kind === 'name' && e.binding?.id === xId && !inLoop.has(e),
      )
    : [];
  for (let up = parents.get(loop); up; up = parents.get(up)) {
    if (up.rule === 'Try') {
      return undefined;
    }
    if (boundary(up)) {
      break;
    }
  }
  return outside.length ? undefined : acc;
};

// List nesting is valid, so this is an optional hint, not a bug claim.
// Track only straight-line local values. Each body starts afresh; branches,
// recovery and loop back edges do not inherit facts from another body.
const lintListAppend = (
  all: SemanticElement[],
  parents: Map<SemanticElement, SemanticNode>,
  suppliedLibraries: Set<string>,
  emit: Emit,
) => {
  const listFunctions = new Set([
    'zip',
    'unique',
    'reverse',
    'flatten',
    'sort',
    'sortBy',
    'sortWith',
    'filter',
    'map',
    'partition',
  ]);
  // Script Variables can change across calls or suspension; only locals and
  // immutable Constants carry evidence. Lambda Captures are read-only copies.
  const constants = new Set<number>();
  const isList = (expression: SemanticNode, known: Set<number>): boolean => {
    if (
      elements(expression, true).some(
        e => e.kind === 'node' && e.rule === 'Error',
      )
    ) {
      return false;
    }
    const value = unwrap(expression);
    if (value.kind === 'name') {
      return value.binding !== null && known.has(value.binding.id);
    }
    if (value.kind !== 'node') {
      return false;
    }
    if (value.rule === 'List') {
      return true;
    }
    if (value.rule === 'Call') {
      const fn = first(value);
      const imported = fn?.kind === 'name' && fn.binding?.importedFrom;
      return !!(
        imported &&
        imported.library === 'list' &&
        !suppliedLibraries.has('list') &&
        listFunctions.has(imported.name)
      );
    }
    return false;
  };
  for (const e of all) {
    if (
      e.kind === 'node' &&
      e.rule === 'Declaration' &&
      first(e)?.text === 'constant'
    ) {
      const name = child(e, 'Name');
      const binding = name && first(name);
      const expression = child(e, 'Expression');
      if (
        binding?.kind === 'name' &&
        binding.binding?.kind === 'constant' &&
        expression &&
        isList(expression, constants)
      ) {
        constants.add(binding.binding.id);
      }
    }
  }
  // Direct evidence also works in inline `if` arms and Entry syntax, which
  // need not have their own Block. The emitter deduplicates block advice.
  for (const simple of all) {
    if (
      simple.kind !== 'node' ||
      simple.rule !== 'SimpleStatement' ||
      leaves(simple)
        .map(t => t.text)
        .join(' ') !== 'put after'
    ) {
      continue;
    }
    const expression = child(simple, 'Expression');
    if (expression && isList(expression, constants)) {
      emit('suggest-list-splice', first(simple)!.span);
    }
  }
  const collectingTarget = (loop: SemanticNode | undefined) => {
    const clause =
      loop?.rule === 'Repeat' ? child(loop, 'Collecting') : undefined;
    const name = clause && child(clause, 'Name');
    const target = name && first(name);
    return target?.kind === 'name' && target.binding?.kind === 'local'
      ? target.binding.id
      : undefined;
  };
  for (const block of all) {
    if (block.kind !== 'node' || block.rule !== 'Block') {
      continue;
    }
    let known = new Set(constants);
    const collection = collectingTarget(parents.get(block));
    if (collection !== undefined) {
      known.add(collection);
    }
    let declaration: SemanticNode | undefined = block;
    while (declaration && declaration.rule !== 'Declaration') {
      declaration = parents.get(declaration);
    }
    let previous: SemanticNode | undefined;
    for (const statement of nodes(block)) {
      const simple = child(statement, 'SimpleStatement');
      const loop = child(statement, 'Repeat');
      const init = previous;
      previous = simple;
      const filtered =
        loop &&
        init &&
        everyOf(
          init,
          loop,
          expression => isList(expression, known),
          parents,
          declaration,
        );
      if (filtered) {
        emit('suggest-every-of', first(init)!.span, { name: filtered.text });
      }
      if (!simple) {
        known = new Set(constants);
        const target = collectingTarget(child(statement, 'Repeat'));
        if (target !== undefined) {
          known.add(target);
        }
        continue;
      }
      const operation = leaves(simple)
        .map(t => t.text)
        .join(' ');
      const expression = child(simple, 'Expression');
      const list = expression && isList(expression, known);
      if (operation === 'put after' && list) {
        emit('suggest-list-splice', first(simple)!.span);
      }
      // Invalidate every written binding, including a Container's root, and
      // implicit outputs such as `it`. Aliases copy the current value evidence.
      for (const e of elements(simple)) {
        if (
          e.kind === 'name' &&
          e.binding &&
          (e.role === 'write' || e.role === 'binding')
        ) {
          known.delete(e.binding.id);
        }
      }
      if (operation === 'put into' && list) {
        const container = child(simple, 'Container');
        const target = container && unwrap(container);
        if (target?.kind === 'name' && target.binding?.kind === 'local') {
          known.add(target.binding.id);
        }
      }
    }
  }
};

// A `get` and a later `set` of the same Store key through the same Grant,
// with the value flowing from one to the other, loses an update another
// Script makes in between (ADR 0050). Within one Handler, in source order and
// not into nested Lambdas: the read taints `it`, a `put` of a tainted
// expression taints its target, and a later `ask` replaces `it`. A key is the
// same literal text, or the same binding with no write in between.
type StoreKey = { binding?: number; text: string };
const storeCall = (node: SemanticNode) => {
  const words = leaves(node);
  const target = child(node, 'Expression');
  const grant = target && unwrap(target);
  const args = nodes(child(node, 'ExpressionList') ?? node).filter(
    n => n.rule === 'Expression',
  );
  const key = args[0] && unwrap(args[0]);
  if (
    words[0]?.text !== 'ask' ||
    child(node, 'AndWait')?.children.length ||
    grant?.kind !== 'name' ||
    grant.role !== 'grant' ||
    !key
  ) {
    return undefined;
  }
  const storeKey: StoreKey | undefined =
    key.kind === 'token' && key.type === 'str'
      ? { text: JSON.stringify(key.text) }
      : key.kind === 'name' && key.binding
        ? { binding: key.binding.id, text: key.text }
        : undefined;
  return (
    storeKey && {
      grant: grant.text,
      operation: words[2]?.text,
      key: storeKey,
      value: args[1],
    }
  );
};
const lintStoreRace = (handler: SemanticNode, emit: Emit) => {
  const body = child(handler, 'Block');
  const it = body && itOf(body);
  if (!body || it === undefined) {
    return;
  }
  const order = elements(body).filter(
    (e): e is SemanticNode | SemanticName =>
      e.kind === 'node' || e.kind === 'name',
  );
  type Read = {
    at: number;
    grant: string;
    key: StoreKey;
    tainted: Set<number>;
  };
  const reads: Read[] = [];
  const references = (root: SemanticNode, tainted: Set<number>) =>
    elements(root).some(
      e => e.kind === 'name' && e.binding !== null && tainted.has(e.binding.id),
    );
  for (const e of order) {
    if (e.kind === 'name') {
      continue;
    }
    if (
      e.rule === 'SimpleStatement' &&
      first(e)?.text === 'put' &&
      leaves(e).some(t => t.text === 'into')
    ) {
      const value = child(e, 'Expression');
      const container = child(e, 'Container');
      const target = container && unwrap(container);
      for (const read of reads) {
        if (value && references(value, read.tainted)) {
          for (const write of elements(container!)) {
            if (
              write.kind === 'name' &&
              write.role === 'write' &&
              write.binding
            ) {
              read.tainted.add(write.binding.id);
            }
          }
        } else if (target?.kind === 'name' && target.binding) {
          read.tainted.delete(target.binding.id);
        }
      }
      continue;
    }
    // A `tell` block's line may be an `ask`, so it may replace `it` too.
    if (
      e.rule !== 'AskTell' &&
      e.rule !== 'OperationLine' &&
      !(e.rule === 'Send' && child(e, 'AndWait')?.children.length)
    ) {
      continue;
    }
    const call = e.rule === 'AskTell' ? storeCall(e) : undefined;
    if (call?.operation === 'set' && call.value) {
      for (const read of reads) {
        const sameKey =
          read.key.binding === undefined
            ? call.key.binding === undefined && read.key.text === call.key.text
            : read.key.binding === call.key.binding &&
              !elements(body).some(
                w =>
                  w.kind === 'name' &&
                  (w.role === 'write' || w.role === 'binding') &&
                  w.binding?.id === read.key.binding &&
                  w.span.start > read.at &&
                  w.span.start < e.span.start,
              );
        if (
          read.grant === call.grant &&
          sameKey &&
          references(call.value, read.tainted)
        ) {
          emit('store-race', leaves(e)[2]!.span, { key: call.key.text });
          break;
        }
      }
    }
    // An `ask` or a waiting `send` replaces `it`.
    for (const read of reads) {
      read.tainted.delete(it);
    }
    if (call?.operation === 'get') {
      reads.push({
        at: e.span.start,
        grant: call.grant,
        key: call.key,
        tainted: new Set([it]),
      });
    }
  }
};
// Interpolated Text, or `&` over anything but literals and Constants, as the
// SQL of `sqlite`'s `query` or `change` splices values that parameters should
// bind (ADR 0070). A manifest that names the Grant's Capability narrows it.
const constantText = (e: SemanticElement): boolean => {
  if (e.kind === 'token') {
    return e.type === 'str' || e.type === 'num';
  }
  if (e.kind === 'name') {
    return (
      e.binding?.kind === 'constant' || e.binding?.kind === 'builtin constant'
    );
  }
  return (
    e.rule === 'Concat' &&
    e.children.every(
      c =>
        (c.kind === 'token' && c.text === '&') ||
        (c.kind === 'node' && constantText(unwrap(c))),
    )
  );
};
const lintSql = (
  call: SemanticNode,
  parents: Map<SemanticElement, SemanticNode>,
  manifest: HostManifest | null | undefined,
  emit: Emit,
) => {
  const tell = parents.get(call);
  const operation =
    call.rule === 'AskTell' ? leaves(call)[2]?.text : first(call)?.text;
  const target = child(
    call.rule === 'AskTell' ? call : tell?.rule === 'TellBlock' ? tell : call,
    'Expression',
  );
  const grant = target && unwrap(target);
  const sql = nodes(child(call, 'ExpressionList') ?? call).find(
    n => n.rule === 'Expression',
  );
  if (
    (operation !== 'query' && operation !== 'change') ||
    grant?.kind !== 'name' ||
    grant.role !== 'grant' ||
    (manifest?.capabilities.has(grant.text) &&
      manifest.capabilities.get(grant.text) !== 'sqlite') ||
    !sql
  ) {
    return;
  }
  const text = unwrap(sql);
  if (
    elements(sql).some(e => e.kind === 'node' && e.rule === 'Interpolated') ||
    (text.kind === 'node' && text.rule === 'Concat' && !constantText(text))
  ) {
    emit('interpolated-sql', sql.span);
  }
};
// The binding `it` has in a Handler body, from any use of it there.
const itOf = (body: SemanticNode): number | undefined => {
  for (const e of elements(body)) {
    if (e.kind === 'name' && e.text === 'it' && e.binding) {
      return e.binding.id;
    }
  }
  return undefined;
};

/** Literal properties of `me` and well-known objects, against the manifest. */
const lintProperties = (
  all: readonly SemanticElement[],
  manifest: HostManifest,
  emit: Emit,
) => {
  for (const e of all) {
    if (e.kind !== 'node') {
      continue;
    }
    const read = propertyRead(e, manifest, all);
    if (read && !read.found.length) {
      emit('unknown-property', read.key.span, {
        kind: read.kinds.map(k => k.name).join(' or '),
        property: read.name,
      });
    }
    const [head, target] = e.children;
    if (
      e.rule === 'SimpleStatement' &&
      head?.kind === 'token' &&
      head.text === 'set' &&
      target?.kind === 'node'
    ) {
      const written = expression(target);
      const set =
        written.kind === 'node'
          ? propertyRead(written, manifest, all)
          : undefined;
      if (set?.found.length && set.found.every(f => f.prop.readOnly)) {
        emit('read-only-property', set.key.span, {
          kind: set.found.map(f => f.kind.name).join(' or '),
          property: set.name,
        });
      }
    }
  }
};

const firstWord = (selector: string) => {
  const colon = selector.indexOf(':');
  return colon < 0 ? selector : selector.slice(0, colon);
};

/** Whether the leading words of a `Wait` node open a Join (`all`, `first of`, or `each of`). */
export const isJoinHead = (words: readonly string[]): boolean => {
  const head3 = words.slice(0, 3).join(' ');
  const head4 = words.slice(0, 4).join(' ');
  return (
    head3 === 'wait for all' ||
    head4 === 'wait for first of' ||
    head4 === 'wait for each of'
  );
};

export const lintBindings = (
  tree: SemanticTree,
  manifest: HostManifest | null | undefined,
  emit: Emit,
  unit: 'script' | 'library' = 'script',
  suppliedLibraries: readonly string[] = [],
  extraGrants?: GrantDecls,
) => {
  const all = elements(tree.root, true);
  const parents = new Map<SemanticElement, SemanticNode>();
  for (const e of all) {
    if (e.kind === 'node') {
      for (const c of e.children) {
        parents.set(c, e);
      }
    }
  }
  const supplied = new Set([
    ...suppliedLibraries,
    ...(manifest?.libraries ?? []).map(library => library.name),
  ]);
  lintListAppend(all, parents, supplied, emit);
  lintWhose(all, supplied, emit);
  const patterns = patternIndex(all);
  const constantKeys = new Map<number, Set<string>>();
  for (const e of all) {
    if (
      e.kind !== 'node' ||
      e.rule !== 'Declaration' ||
      first(e)?.text !== 'constant'
    ) {
      continue;
    }
    const name = child(e, 'Name');
    const binding = name && first(name);
    const expression = child(e, 'Expression');
    const keys = expression && literalKeys(expression);
    if (binding?.kind === 'name' && binding.binding && keys) {
      constantKeys.set(binding.binding.id, keys);
    }
  }
  if (unit === 'script' && manifest) {
    lintProperties(all, manifest, emit);
  }
  const handlers = new Map<string, SemanticNode[]>();
  for (const e of all) {
    if (e.kind === 'node' && e.rule === 'Handler') {
      const name = message(e);
      if (name) {
        handlers.set(name.text, [...(handlers.get(name.text) ?? []), e]);
      }
    }
  }
  // Each Selector a Host Command the Script's Grants offer answers, with the
  // Grants offering it: a labelled one answers its labelled spelling too,
  // and a Handler may shadow either on its own (ADR 0115).
  const commands = new Map<string, string[]>();
  const hostCommandSelectors = new Set<string>();
  for (const [grant, operations] of manifest?.grants ?? []) {
    for (const op of operations.values()) {
      for (const selector of op.command ? commandSelectors(op) : []) {
        commands.set(selector, [...(commands.get(selector) ?? []), grant]);
        hostCommandSelectors.add(selector);
      }
    }
  }
  for (const operations of Object.values(extraGrants ?? {})) {
    for (const [opName, decl] of Object.entries(operations)) {
      if (decl.command) {
        for (const selector of commandSelectors({
          name: opName,
          args: decl.args ?? [],
          ...(decl.labels ? { labels: decl.labels } : {}),
        })) {
          hostCommandSelectors.add(selector);
        }
      }
    }
  }
  // First words shared by `say`, any local or imported Handler, or any Host
  // Command, used to flag unmatched labelled calls (ADR 0190).
  const knownCommandBases = new Set<string>(['say']);
  for (const name of handlers.keys()) {
    knownCommandBases.add(firstWord(name));
  }
  for (const binding of tree.scopes[0]?.bindings ?? []) {
    if (binding.kind === 'handler') {
      knownCommandBases.add(firstWord(binding.name));
    }
  }
  for (const selector of hostCommandSelectors) {
    knownCommandBases.add(firstWord(selector));
  }
  for (const [name, clauses] of handlers) {
    const earlier: Pattern[][] = [];
    for (const clause of clauses) {
      const args = nodes(clause)
        .filter(n => n.rule === 'Pattern')
        .map(p => patterns.get(p) ?? opaque);
      if (
        earlier.some(
          ps =>
            ps.length === args.length &&
            ps.every((p, i) => covers(p, args[i]!)),
        )
      ) {
        emit('unreachable-clause', message(clause)!.span, {
          message: name.replaceAll(':', ' ').trim(),
        });
      }
      // A Guard, or a Clause Shape (`p is a S`, ADR 0171), may skip the
      // clause, so it covers nothing after it.
      if (!leaves(clause).some(t => t.text === 'where' || t.text === 'is')) {
        earlier.push(args);
      }
      if (unit === 'script' && manifest && !manifest.messages.includes(name)) {
        emit('unknown-message', message(clause)!.span, {
          message: name.replaceAll(':', ' ').trim(),
        });
      }
      // The Script's own Handler takes its calls from the Host Command.
      const grants = unit === 'script' ? commands.get(name) : undefined;
      if (grants) {
        emit('shadowed-host-command', message(clause)!.span, {
          name: name.replaceAll(':', ' ').trim(),
          grant: grants.join(', '),
        });
      }
    }
  }
  // A command no Handler in reach answers goes up the Message Path, where
  // the Host may answer it: check its arguments against the declaration, and
  // flag unmatched labelled calls whose base word is known (ADR 0190).
  for (const e of all) {
    if (e.kind !== 'name' || e.role !== 'command' || e.binding) {
      continue;
    }
    const statement = parents.get(e);
    if (statement?.rule !== 'SimpleStatement') {
      continue;
    }
    // A Host Command is checked at load as an Operation call instead.
    const declared = hostCommandSelectors.has(e.text)
      ? undefined
      : manifest?.messageDecls.get(e.text);
    if (
      e.text.includes(':') &&
      !hostCommandSelectors.has(e.text) &&
      !declared &&
      !manifest?.messages.includes(e.text) &&
      !elements(statement, true).some(
        n => n.kind === 'node' && n.rule === 'Error',
      )
    ) {
      const parts = e.text.split(':');
      const base = parts[0]!;
      const firstLabel = parts[1]!;
      if (knownCommandBases.has(base)) {
        emit('unmatched-labelled-command', e.span, {
          selector: e.text.replaceAll(':', ' ').trim(),
          hint:
            firstLabel === 'at'
              ? 'If at was meant as Path Access, wrap that argument in parentheses.'
              : `Check the label, or look for a missing operator or comma before ${firstLabel}.`,
        });
      }
    }
    if (!declared) {
      continue;
    }
    const list = child(statement, 'ExpressionList');
    const count = list
      ? nodes(list).filter(n => n.rule === 'Expression').length
      : 0;
    const total = declared.args.length;
    const required = declared.args.filter(a => a.k !== 'optional').length;
    if (count < required || count > total) {
      const plural = (n: number) => (n === 1 ? 'argument' : 'arguments');
      emit('message-argument-count', e.span, {
        message: e.text.replaceAll(':', ' ').trim(),
        expected:
          required === total
            ? `${total} ${plural(total)}`
            : `${required} to ${total} arguments`,
        count: `${count} ${plural(count)}`,
      });
    }
  }
  // A Fallback clause that routes on a Selector the Script has named clauses
  // for runs only when those clauses fail (ADR 0064).
  const known = (t: SemanticElement | undefined) =>
    t?.kind === 'token' && t.type === 'str' && handlers.has(t.text)
      ? t
      : undefined;
  for (const e of all) {
    if (e.kind !== 'node' || e.rule !== 'Handler' || message(e)) {
      continue;
    }
    const head = leaves(e).map(t => t.text);
    if (head[1] !== 'any' || head[2] !== 'message') {
      continue;
    }
    const pattern = child(e, 'Pattern');
    const bound = pattern && words(pattern);
    const param = bound?.length === 1 ? bound[0]!.text : null;
    const routed: Exclude<SemanticElement, SemanticNode>[] = [];
    if (pattern && !param) {
      // `{name: "x", …}` in the head.
      const ws = words(pattern);
      ws.forEach((t, i) => {
        const k = known(ws[i + 2]);
        if (t.text === 'name' && ws[i + 1]?.text === ':' && k) {
          routed.push(k);
        }
      });
    }
    if (param) {
      // `the name of m is "x"`, either way round, in the Guard or body.
      const ws = words(e);
      const read = (j: number) =>
        ws[j]?.text === 'the' &&
        ws[j + 1]?.text === 'name' &&
        ws[j + 2]?.text === 'of' &&
        ws[j + 3]?.text === param;
      ws.forEach((t, i) => {
        if (t.text === 'is' && read(i - 4)) {
          const k = known(ws[i + 1]);
          if (k) {
            routed.push(k);
          }
        } else if (t.text === 'is' && read(i + 1)) {
          const k = known(ws[i - 1]);
          if (k) {
            routed.push(k);
          }
        }
      });
    }
    for (const t of routed) {
      emit('fallback-routes-known', t.span, {
        message: t.text.replaceAll(':', ' ').trim(),
      });
    }
  }
  const scriptNames = new Set(
    tree.scopes[0]?.bindings
      .filter(b => b.kind === 'script variable')
      .map(b => b.name),
  );
  const natives = new Map<string, string>(builtins.map(b => [b.name, b.kind]));
  const shadowed = new Set<number>();
  for (const e of all) {
    if (e.kind === 'name') {
      if (
        e.role === 'binding' &&
        scriptNames.has(e.text) &&
        (['Pattern', 'PatternPrimary', 'Field'].includes(
          parents.get(e)?.rule ?? '',
        ) ||
          (parents.get(e)?.rule === 'Name' &&
            ['Pattern', 'PatternPrimary'].includes(
              parents.get(parents.get(e)!)?.rule ?? '',
            )))
      ) {
        emit('pin-trap', e.span, { name: e.text });
      }
      const binding = e.binding;
      if (
        unit === 'script' &&
        binding?.scope === 0 &&
        binding.span?.start === e.span.start &&
        natives.has(binding.name) &&
        !shadowed.has(binding.id)
      ) {
        shadowed.add(binding.id);
        emit('shadows-builtin', e.span, {
          name: e.text,
          kind: natives.get(e.text)! === 'function' ? 'function' : 'Constant',
        });
      }
      continue;
    }
    if (e.kind !== 'node') {
      continue;
    }
    if (e.rule === 'Block') {
      lintCollecting(e, emit);
    }
    if (e.rule === 'Handler') {
      lintStoreRace(e, emit);
    }
    if (e.rule === 'AskTell' || e.rule === 'OperationLine') {
      lintSql(e, parents, manifest, emit);
    }
    if (e.rule === 'Try') {
      lintCatches(e, emit);
    }
    if (e.rule === 'Try' && leaves(e).some(t => t.text === 'catch')) {
      const body = child(e, 'Block');
      if (body) {
        lintTry(body, emit);
      }
    }
    if (e.rule === 'Send' && child(e, 'AndWait')?.children.length) {
      let ancestor = parents.get(e);
      while (ancestor && !boundary(ancestor) && ancestor.rule !== 'Wait') {
        ancestor = parents.get(ancestor);
      }
      const receiver = child(e, 'Expression');
      const name = message(e);
      const clauses = name && handlers.get(name.text);
      const join =
        ancestor?.rule === 'Wait' &&
        isJoinHead(leaves(ancestor).map(t => t.text));
      if (
        join &&
        receiver &&
        unwrap(receiver).kind === 'token' &&
        (unwrap(receiver) as { text: string }).text === 'me' &&
        clauses?.length &&
        clauses.every(c =>
          leaves(c).some(t =>
            ['queued', 'dropping', 'replacing'].includes(t.text),
          ),
        )
      ) {
        emit('serialised-self-join', first(e)!.span, { message: name!.text });
      }
    }
    if (
      e.rule === 'Comparison' &&
      leaves(e)
        .map(t => t.text)
        .join(' ') === 'is empty'
    ) {
      const operand = child(e, 'Concat');
      const read = operand && keyRead(operand);
      if (!read) {
        continue;
      }
      const base = unwrap(read.base);
      if (base.kind === 'name' && base.binding?.kind === 'object') {
        continue;
      }
      if (presenceGuard(e, read, parents)) {
        continue;
      }
      let keys =
        literalKeys(read.base) ??
        (base.kind === 'name' && base.binding?.kind === 'constant'
          ? constantKeys.get(base.binding.id)
          : undefined);
      // A preceding straight-line put of a map literal establishes keys until
      // another write or a call can change the binding. Branches are unknown.
      if (!keys && base.kind === 'name' && base.binding) {
        let statement: SemanticElement = e;
        while (
          parents.get(statement) &&
          parents.get(statement)!.rule !== 'Block'
        ) {
          statement = parents.get(statement)!;
        }
        const block = parents.get(statement);
        if (block?.rule === 'Block') {
          const prior = block.children.slice(
            0,
            block.children.indexOf(statement),
          );
          for (const previous of prior.reverse()) {
            if (previous.kind !== 'node') {
              continue;
            }
            const content = elements(previous);
            const writes = content.filter(
              (c): c is SemanticName =>
                c.kind === 'name' &&
                c.role === 'write' &&
                c.binding?.id === base.binding!.id,
            );
            if (writes.length) {
              const simple = child(previous, 'SimpleStatement');
              const container = simple && child(simple, 'Container');
              const expression = simple && child(simple, 'Expression');
              if (
                first(simple ?? previous)?.text === 'put' &&
                container &&
                unwrap(container).kind === 'name' &&
                expression
              ) {
                keys = literalKeys(expression);
              }
              break;
            }
            if (
              content.some(
                c =>
                  c.kind === 'node' &&
                  [
                    'Call',
                    'CallArgs',
                    'Send',
                    'AskTell',
                    'OperationLine',
                    'Wait',
                  ].includes(c.rule),
              ) ||
              content.some(c => c.kind === 'name' && c.role === 'command')
            ) {
              break;
            }
          }
        }
      }
      if (read.key === null || !keys?.has(read.key)) {
        emit('is-empty-on-missing-key', read.at, {
          key:
            read.key === null ? 'the computed key' : JSON.stringify(read.key),
        });
      }
    }
  }
};
