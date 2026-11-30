// Key completion in a Path Literal (ADR 0184, #2376): after a `/`, offer the
// keys of the value `at` reads through, when that value is statically known.
import {
  checkSyntax,
  exportsOf,
  parseSourceRecovering,
  path,
  type SemanticElement,
  type SemanticNode,
  type SemanticResult,
  type SyntaxElement,
} from '@northtalk/ts';
import { grantDeclarations, type HostManifest } from './manifest';
import { expression } from './properties';
import { shapeExpression } from './shapes';
import { elements, semanticElements, type Analysis } from './workspace';

/** A key the cursor stands in for, so the unfinished Path parses. */
const PROBE = 'northtalkPathProbe';
const exported = new WeakMap<
  SemanticResult['tree'],
  ReturnType<typeof exportsOf>
>();
/** Each workspace Library's exports, kept per checked tree. */
export const libraryExports = (all: Map<string, Analysis>) =>
  Object.fromEntries(
    [...all.values()].flatMap(a => {
      if (!a.document.library) {
        return [];
      }
      let exports = exported.get(a.checked.tree);
      if (!exports) {
        exports = exportsOf(a.checked.tree);
        exported.set(a.checked.tree, exports);
      }
      return [[a.document.library, exports]];
    }),
  );
/** How many named Shapes one key lookup may pass through. */
const DEPTH = 16;

/** Where a known value comes from, and the unit whose names it uses. */
type Home = { result: SemanticResult; text: string };
/** A value whose keys are known: a literal, or a Shape Expression. */
type Known = { home: Home; node: SemanticNode };
/** One Path segment: a key, a position, or a hole whose value isn't known. */
type Segment =
  { key: string } | { position: number } | { hole: 'one' | 'splice' };

const node = (e: SemanticElement | undefined): SemanticNode | undefined =>
  e?.kind === 'node' ? e : undefined;
const tokenText = (e: SemanticElement | undefined) =>
  e?.kind === 'token' ? e.text : undefined;
const nodes = (n: SemanticNode) =>
  n.children.filter((c): c is SemanticNode => c.kind === 'node');
// The Path Literal an `at` level is, which `expression` would unwrap to its
// token when it has one segment.
const pathLiteral = (level: SemanticElement): SemanticNode | undefined => {
  let current = node(level);
  while (current && current.rule !== 'PathLiteral') {
    current =
      current.children.length === 1 ? node(current.children[0]) : undefined;
  }
  return current;
};

// A named Shape's Shape Expression, from the unit that declares it.
const namedShape = (
  home: Home,
  name: string,
  all: Map<string, Analysis>,
): Known | undefined => {
  const binding = home.result.tree.scopes[0]?.bindings.find(
    b => b.shape && b.name === name,
  );
  if (!binding) {
    return undefined;
  }
  const from = binding.importedFrom;
  const library = from
    ? [...all.values()].find(a => a.document.library === from.library)
    : undefined;
  const declaring: Home | undefined = from
    ? library && { result: library.checked, text: library.document.text }
    : home;
  const shape =
    declaring &&
    shapeExpression(declaring.result.tree.root, from?.name ?? name);
  return shape && declaring ? { home: declaring, node: shape } : undefined;
};

// The alternatives a Shape Expression or Term allows, past `optional`,
// brackets, `or` and named Shapes.
const alternatives = (
  known: Known,
  all: Map<string, Analysis>,
  depth = 0,
): Known[] => {
  const { home, node: n } = known;
  if (depth > DEPTH) {
    return [];
  }
  if (n.rule === 'ShapeExpr') {
    return nodes(n).flatMap(t => alternatives({ home, node: t }, all, depth));
  }
  if (n.rule !== 'ShapeTerm') {
    return [known];
  }
  const [first] = n.children;
  const inner = nodes(n).at(-1);
  if (tokenText(first) === 'optional' || tokenText(first) === '(') {
    return inner ? alternatives({ home, node: inner }, all, depth) : [];
  }
  if (inner?.rule === 'Kind') {
    const name = inner.children.map(tokenText).join(' ');
    const shape = namedShape(home, name, all);
    return shape ? alternatives(shape, all, depth + 1) : [];
  }
  return inner ? [{ home, node: n }] : [];
};

const entries = (map: SemanticNode) => {
  const out: { key: string; value: SemanticNode }[] = [];
  map.children.forEach((child, i) => {
    const key = node(child);
    const value = node(map.children[i + 1]);
    if (key?.rule === 'MapKey' && value) {
      out.push({ key: tokenText(key.children[0]) ?? '', value });
    }
  });
  return out;
};

// Each key a known map has, with the source of its value's Shape when known.
const keysOf = (
  known: Known,
  all: Map<string, Analysis>,
): { detail?: string; key: string }[] =>
  alternatives(known, all).flatMap(({ home, node: n }) => {
    const value = n.rule === 'ShapeTerm' ? nodes(n)[0] : n;
    if (value?.rule === 'Map') {
      return entries(value).map(({ key }) => ({ key }));
    }
    if (value?.rule !== 'ShapeMap') {
      return [];
    }
    return nodes(value)
      .filter(f => f.rule === 'ShapeField')
      .map(field => {
        const key = nodes(field)[0]!;
        return {
          key: tokenText(key.children[0]) ?? '',
          // `optional` and the field's Shape Expression, as written.
          detail: home.text.slice(key.span.end, field.span.end).trim(),
        };
      });
  });

// The values one segment reaches from a known value.
const step = (
  known: Known,
  segment: Segment,
  all: Map<string, Analysis>,
): Known[] =>
  alternatives(known, all).flatMap(({ home, node: n }) => {
    const reach = (value: SemanticNode | undefined) =>
      value ? literal(home, value, all) : [];
    if (n.rule === 'ShapeTerm') {
      const [first] = n.children;
      const inner = nodes(n).at(-1)!;
      if (tokenText(first) === 'list') {
        return 'key' in segment ? [] : [{ home, node: inner }];
      }
      if (!('key' in segment) || inner.rule !== 'ShapeMap') {
        return [];
      }
      const field = nodes(inner).find(
        f =>
          f.rule === 'ShapeField' &&
          tokenText(nodes(f)[0]?.children[0]) === segment.key,
      );
      return field ? [{ home, node: nodes(field).at(-1)! }] : [];
    }
    if (n.rule === 'Map') {
      return 'key' in segment
        ? reach(entries(n).find(e => e.key === segment.key)?.value)
        : [];
    }
    if (n.rule !== 'List' || 'key' in segment) {
      return [];
    }
    // A List's items: each Expression, `...` before a spread one.
    const items = n.children.flatMap((c, i) =>
      c.kind === 'node'
        ? [{ value: c, spread: tokenText(n.children[i - 1]) === '...' }]
        : [],
    );
    if ('hole' in segment) {
      return segment.hole === 'one'
        ? items.filter(i => !i.spread).flatMap(i => reach(i.value))
        : [];
    }
    // A spread hides the positions after it, or before it from the end.
    const { position } = segment;
    const counted =
      position > 0 ? items.slice(0, position) : items.slice(position);
    if (counted.length < Math.abs(position) || counted.some(i => i.spread)) {
      return [];
    }
    return reach(counted.at(position > 0 ? -1 : 0)!.value);
  });

const only = (e: SemanticElement | undefined) =>
  e?.kind === 'node' && e.children.length === 1 ? e.children[0] : e;

// A Handler parameter's Clause Shape, when the whole parameter has it.
const clauseShape = (
  home: Home,
  id: number,
  all: Map<string, Analysis>,
): Known[] => {
  for (const handler of semanticElements(home.result.tree.root)) {
    if (handler.kind !== 'node' || handler.rule !== 'Handler') {
      continue;
    }
    const children = handler.children;
    for (const [i, pattern] of children.entries()) {
      if (pattern.kind !== 'node' || pattern.rule !== 'Pattern') {
        continue;
      }
      // `x` or `… as x` binds the whole argument.
      const whole = [
        only(pattern.children.at(-1)),
        only(pattern.children[0]),
      ].find(e => e?.kind === 'name' && e.binding?.id === id);
      const kind = node(children[i + 3]);
      if (
        whole &&
        tokenText(children[i + 1]) === 'is' &&
        kind?.rule === 'Kind'
      ) {
        const shape = namedShape(
          home,
          kind.children.map(tokenText).join(' '),
          all,
        );
        return shape ? [shape] : [];
      }
    }
  }
  return [];
};

// The known value an expression gives: a map or list literal, or a Name
// bound to a parameter with a Clause Shape.
const literal = (
  home: Home,
  value: SemanticNode,
  all: Map<string, Analysis>,
): Known[] => {
  const inner = expression(value);
  if (inner.kind === 'node' && ['Map', 'List'].includes(inner.rule)) {
    return [{ home, node: inner }];
  }
  if (inner.kind === 'node' && inner.rule === 'PathAccess') {
    return reachThrough(home, inner, inner.children.length, all);
  }
  if (inner.kind !== 'name' || inner.binding?.initial !== 'parameter') {
    return [];
  }
  // A parameter put into as a whole may no longer have its Clause Shape; a
  // write through it, such as `put 3 into p at /a`, keeps it.
  const { id } = inner.binding;
  const written = semanticElements(home.result.tree.root).some(e => {
    const whole = e.kind === 'node' && e.rule === 'Container' && expression(e);
    return whole && whole.kind === 'name' && whole.binding?.id === id;
  });
  return written ? [] : clauseShape(home, id, all);
};

const segmentsOf = (path: SemanticNode, end = Infinity): Segment[] => {
  const out: Segment[] = [];
  for (const child of path.children) {
    if (child.span.start >= end) {
      break;
    }
    // A hole's expression and its `}` add nothing past its `${`.
    if (child.kind !== 'token' || child.text === '}') {
      continue;
    }
    if (child.type === 'str') {
      out.push({ key: child.text });
    } else if (child.type === 'path' && child.text) {
      out.push({ position: Number(child.text) });
    } else if (child.text === '${' || child.text === '${...') {
      out.push({ hole: child.text === '${' ? 'one' : 'splice' });
    }
  }
  return out;
};

// What a PathAccess reads before its `count`-th child: its base, stepped
// through each earlier `at` level whose Path is a literal.
const reachThrough = (
  home: Home,
  access: SemanticNode,
  count: number,
  all: Map<string, Analysis>,
): Known[] => {
  const [base, ...rest] = access.children.slice(0, count);
  let known = node(base) ? literal(home, node(base)!, all) : [];
  for (const level of rest) {
    const literalPath = pathLiteral(level);
    if (literalPath) {
      known = walk(known, segmentsOf(literalPath), all);
    } else if (level.kind === 'node') {
      return [];
    }
  }
  return known;
};

const walk = (
  start: Known[],
  segments: Segment[],
  all: Map<string, Analysis>,
): Known[] =>
  segments.reduce<Known[]>(
    (known, segment) => known.flatMap(k => step(k, segment, all)),
    start,
  );

// A key as the Core's Path Literal form writes it, or null for one only a
// hole can spell.
const keyLabel = (key: string) => {
  const form = String(path([key])).slice(1);
  return form.startsWith('${') ? null : form;
};

/**
 * Keys after a `/` in a Path Literal: those of the receiver `at` reads
 * through when it is a literal or has a Clause Shape, and none otherwise.
 * Null when the cursor isn't in a Path, so `x /` still divides.
 */
export const pathKeyCompletion = (
  analysis: Analysis,
  offset: number,
  manifest: HostManifest | null,
  all: Map<string, Analysis>,
) => {
  const source = analysis.document.text;
  const typed = /\/(-?)([\p{L}\p{N}_]*)$/u.exec(source.slice(0, offset));
  if (!typed) {
    return null;
  }
  // A negative position has no keys to offer, but is still in a Path.
  const negative = typed[1] === '-';
  const start = offset - typed[1]!.length - typed[2]!.length;
  const rest = /^[\p{L}\p{N}_]*/u.exec(source.slice(offset))![0];
  // The Core lexer decides whether this `/` starts a Path: only in operand
  // position does it, so the probe text says which.
  const text =
    source.slice(0, start) +
    (negative ? '-1' : PROBE) +
    source.slice(offset + rest.length);
  const parsed = parseSourceRecovering(text);
  // A PathLiteral node, or a Path token left whole where the parse failed.
  const inPath = elements<SyntaxElement>(parsed.tree).some(e =>
    e.kind === 'node'
      ? e.rule === 'PathLiteral' && e.start < start && start < e.end
      : e.t === 'path' && e.pos < start && start < e.end,
  );
  if (!inPath || negative) {
    return inPath ? [] : null;
  }
  const libraries = libraryExports(all);
  const result = checkSyntax(
    parsed.tree,
    analysis.document.library
      ? { unit: 'library', libraries }
      : {
          libraries,
          ...(manifest
            ? { grants: grantDeclarations(manifest), objects: manifest.objects }
            : {}),
        },
  );
  const home: Home = { result, text };
  const tree = semanticElements(result.tree.root);
  // The innermost, when one Path is in another's hole.
  const target = tree
    .filter(
      (e): e is SemanticNode =>
        e.kind === 'node' &&
        e.rule === 'PathLiteral' &&
        e.span.start < start &&
        start < e.span.end,
    )
    .at(-1);
  const access =
    target &&
    tree.find(
      (e): e is SemanticNode =>
        e.kind === 'node' &&
        e.rule === 'PathAccess' &&
        e.children.some(c => pathLiteral(c) === target),
    );
  if (!target || !access) {
    return [];
  }
  const level = access.children.findIndex(c => pathLiteral(c) === target);
  const known = walk(
    reachThrough(home, access, level, all),
    segmentsOf(target, start - 1),
    all,
  );
  const seen = new Set<string>();
  return known.flatMap(k =>
    keysOf(k, all).flatMap(({ key, detail }) => {
      const label = keyLabel(key);
      if (label === null || seen.has(key)) {
        return [];
      }
      seen.add(key);
      return [
        {
          label,
          kind: 10,
          ...(detail === undefined ? {} : { detail }),
          ...(label === key ? {} : { filterText: key }),
        },
      ];
    }),
  );
};
