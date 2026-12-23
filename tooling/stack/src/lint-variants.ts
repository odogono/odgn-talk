// missing-variant (#2633, #2639) reports only alternatives that every
// branch certainly misses, on an unchanged parameter or its Tag Key.
import {
  bool,
  dec,
  nothing,
  quantity,
  shapeData,
  text,
  type SemanticElement,
  type SemanticName,
  type SemanticNode,
  type SemanticToken,
  type SemanticTree,
  type ShapeData,
  type SourceSpan,
  type SyntaxNode,
  type Value,
  simpleFold,
} from '@northtalk/ts';
import {
  child,
  elements,
  first,
  keyRead,
  nodes,
  unwrap,
} from './lint-bindings';
import type { LibraryRoots } from './offers';

type ShapeMap = Extract<ShapeData, { map: unknown }>;
type ShapeLiteral = Extract<ShapeData, { literal: unknown }>['literal'];
/** A `match` that misses alternatives, with what the Lint and its fix say. */
export type MissingVariants = {
  /** Only whole-map patterns need a Tag Key in the fix. */
  key?: string;
  match: SemanticNode;
  /** Missing Tags or literals in declaration order, as the Shape spells them. */
  missing: string[];
  /** The Shape's name, as written on the parameter. */
  shape: string;
  span: SourceSpan;
};

// A text literal is never syntax, whatever it holds, such as the Tag "-".
const isToken = (e: SemanticElement | undefined, ...texts: string[]) =>
  e?.kind === 'token' && e.type !== 'str' && texts.includes(e.text);
const leavesOf = (node: SemanticNode) =>
  elements(node, true).filter(
    (e): e is SemanticName | SemanticToken => e.kind !== 'node',
  );

const valueOf = (literal: ShapeLiteral): Value | undefined => {
  if (literal.k === 'text') {
    return text(literal.value);
  }
  if (literal.k === 'bool') {
    return bool(literal.value === 'true');
  }
  return numeric(
    literal.neg,
    literal.text,
    literal.k === 'quantity' ? literal.unit : undefined,
  );
};
const numeric = (neg: boolean, digits: string, unit?: string) => {
  try {
    const n = dec(`${neg ? '-' : ''}${digits.replaceAll('_', '')}`);
    return unit === undefined ? n : quantity(n, unit);
  } catch {
    return undefined;
  }
};
const equal = (a: Value, b: Value, ignoringCase: boolean) => {
  const x = a.asText();
  const y = b.asText();
  return ignoringCase && x !== undefined && y !== undefined
    ? simpleFold(x) === simpleFold(y)
    : a.equals(b);
};
// Text as its source spells it or, when that would break the line a fix or a
// message puts it on, as one line of backtick text with escapes.
// eslint-disable-next-line no-control-regex -- Controls are what this finds.
const lineBreaking = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;
const onOneLine = (raw: string, value: string) =>
  lineBreaking.test(raw)
    ? `\`${value
        .replaceAll(/[$\\`]/g, String.raw`\$&`)
        .replaceAll('\n', String.raw`\n`)
        .replaceAll('\r', String.raw`\r`)
        .replaceAll(
          new RegExp(lineBreaking, 'g'),
          c => String.raw`\u${c.codePointAt(0)!.toString(16).padStart(4, '0')}`,
        )}\``
    : raw;

// What a pattern asks for, as far as tooling can tell. Pins, Text, Binary and
// Path Patterns depend on values or matcher rules, so they are `unknown`.
type Pattern =
  | { k: 'any' | 'list' | 'unknown' }
  | { k: 'literal'; value: Value }
  | { entries: Map<string, { key: string; pattern: Pattern }>; k: 'map' };

const patternOf = (node: SemanticNode): Pattern => {
  const primary =
    node.rule === 'Pattern' ? child(node, 'PatternPrimary') : node;
  const head = primary && first(primary);
  if (!primary || !head) {
    return { k: 'unknown' };
  }
  if (isToken(head, '{')) {
    const entries = new Map<string, { key: string; pattern: Pattern }>();
    primary.children.forEach((entry, i) => {
      if (entry.kind !== 'node') {
        return;
      }
      const name = first(entry);
      if (entry.rule === 'MapKey' && name) {
        const value = primary.children[i + 1];
        entries.set(name.text, {
          key:
            name.kind === 'token' ? onOneLine(name.raw, name.text) : name.text,
          pattern: value?.kind === 'node' ? patternOf(value) : { k: 'unknown' },
        });
      } else if (entry.rule === 'Name' && name) {
        entries.set(name.text, { key: name.text, pattern: { k: 'any' } });
      }
    });
    return { k: 'map', entries };
  }
  if (isToken(head, '[')) {
    return { k: 'list' };
  }
  const leaves = leavesOf(primary);
  if (leaves.length === 1 && (head.kind === 'name' || isToken(head, '_'))) {
    return { k: 'any' };
  }
  if (!leaves.every((e): e is SemanticToken => e.kind === 'token')) {
    return { k: 'unknown' };
  }
  const neg = isToken(leaves[0], '-');
  const [value, unit, extra] = neg ? leaves.slice(1) : leaves;
  if (extra || !value) {
    return { k: 'unknown' };
  }
  let literal: Value | undefined;
  if (value.type === 'num' && (!unit || unit.type === 'unit')) {
    literal = numeric(neg, value.text, unit?.text);
  } else if (!neg && !unit) {
    if (value.text === 'nothing' && value.type === 'word') {
      return { k: 'literal', value: nothing };
    }
    if (value.type === 'str') {
      literal = text(value.text);
    } else if (value.text === 'true' || value.text === 'false') {
      literal = bool(value.text === 'true');
    }
  }
  return literal ? { k: 'literal', value: literal } : { k: 'unknown' };
};

// Lowering normalises Units and drops text delimiters. Pair each literal
// with its own source term in declaration order, and hand over each reference
// without following it.
const recordShape = (
  declaration: SemanticNode,
  shape: ShapeData,
  spellings: Map<ShapeLiteral, string>,
  onRef: (ref: ShapeData) => void,
) => {
  const terms: string[] = [];
  for (const node of elements(declaration)) {
    if (node.kind !== 'node' || node.rule !== 'ShapeTerm') {
      continue;
    }
    const [head, second, third] = node.children;
    if (head?.kind !== 'token') {
      continue;
    }
    if (head.type === 'str') {
      terms.push(onOneLine(head.raw, head.text));
    } else if (head.type === 'num' || isToken(head, '-')) {
      const [digits, unit] =
        head.type === 'num' ? [head, second] : [second, third];
      if (digits?.kind === 'token') {
        const suffix = unit?.kind === 'token' ? ' ' + unit.raw : '';
        terms.push((head === digits ? '' : '-') + digits.raw + suffix);
      }
    }
  }
  let index = 0;
  const visit = (at: ShapeData) => {
    if (typeof at === 'string') {
      return;
    }
    if ('ref' in at) {
      onRef(at);
    } else if ('literal' in at) {
      const literal = at.literal;
      const spelling = literal.k === 'bool' ? literal.value : terms[index++];
      if (spelling !== undefined) {
        spellings.set(literal, spelling);
      }
    } else if ('oneOf' in at) {
      at.oneOf.forEach(visit);
    } else if ('map' in at) {
      at.map.forEach(field => visit(field.shape));
    } else if ('optional' in at) {
      visit(at.optional);
    } else if ('list' in at) {
      visit(at.list);
    }
  };
  visit(shape);
};

type Unit = ReadonlyMap<string, ShapeData>;

// The Shapes a unit declares and imports by name, and each reference to one
// followed, into the Library that declares it. One that isn't known stays a
// reference, which might accept anything.
const shapesOf = (tree: SemanticTree, library: LibraryRoots) => {
  /** The unit whose names each reference uses. */
  const homes = new Map<ShapeData, Unit>();
  /** Each literal as its own declaration spells it. */
  const spellings = new Map<ShapeLiteral, string>();
  const read = (root: SemanticNode): Unit => {
    const unit = new Map<string, ShapeData>();
    for (const declaration of nodes(root)) {
      if (declaration.rule !== 'Declaration') {
        continue;
      }
      const inner = child(declaration, 'Declaration') ?? declaration;
      const data = shapeData.get(inner);
      const name = child(inner, 'Name');
      if (!data || !name) {
        continue;
      }
      const nameText = first(name)!.text;
      if (!unit.has(nameText)) {
        unit.set(nameText, data);
      }
      recordShape(inner, data, spellings, ref => homes.set(ref, unit));
    }
    return unit;
  };
  const units = new Map<string, Unit | undefined>();
  const unitOf = (name: string) => {
    if (!units.has(name)) {
      const root = library(name);
      units.set(name, root && read(root));
    }
    return units.get(name);
  };
  const follow = (shape: ShapeData): ShapeData => {
    let at = shape;
    // Libraries that import each other can't load, but can be written.
    const seen = new Set<ShapeData>();
    while (typeof at !== 'string' && 'ref' in at && !seen.has(at)) {
      seen.add(at);
      const from = at.ref.importedFrom;
      const next = from
        ? unitOf(from.library)?.get(from.name)
        : homes.get(at)?.get(at.ref.name);
      if (!next) {
        return at;
      }
      at = next;
    }
    return at;
  };
  const named = new Map(read(tree.root));
  for (const binding of tree.scopes[0]?.bindings ?? []) {
    if (binding.shape && binding.importedFrom && !named.has(binding.name)) {
      named.set(binding.name, { ref: binding });
    }
  }
  return { named, follow, spellings };
};
type Shapes = ReturnType<typeof shapesOf>;

type Scalar = { spelling: string; value: Value };
const scalarOf = (shape: ShapeData, shapes: Shapes): Scalar | undefined => {
  if (shape === 'nothing') {
    return { spelling: 'nothing', value: nothing };
  }
  if (typeof shape !== 'string' && 'literal' in shape) {
    const value = valueOf(shape.literal);
    const spelling = shapes.spellings.get(shape.literal);
    if (value && spelling !== undefined) {
      return { spelling, value };
    }
  }
};

// Flatten in declaration order. A shared Shape contributes only once.
const alternativesOf = (shape: ShapeData, shapes: Shapes) => {
  const variants: ShapeMap[] = [];
  const literals: Scalar[] = [];
  const seen = new Set<ShapeData>();
  const work = [shape];
  while (work.length) {
    const at = shapes.follow(work.pop()!);
    if (seen.has(at)) {
      continue;
    }
    seen.add(at);
    if (typeof at !== 'string' && 'oneOf' in at) {
      work.push(...[...at.oneOf].reverse());
    } else if (typeof at !== 'string' && 'optional' in at) {
      work.push('nothing', at.optional);
    } else if (typeof at !== 'string' && 'map' in at) {
      variants.push(at);
    } else {
      const scalar = scalarOf(at, shapes);
      if (!scalar) {
        return undefined;
      }
      literals.push(scalar);
    }
  }
  if (variants.length > 1 && !literals.length) {
    return { variants };
  }
  return literals.length > 1 && !variants.length ? { literals } : undefined;
};

/** Each Tag Key of the union, with its Variants' Tags in their order. */
const tagKeys = (variants: ShapeMap[], shapes: Shapes) => {
  const keys = new Map<string, Scalar[]>();
  for (const { key } of variants[0]!.map) {
    const tags: Scalar[] = [];
    for (const variant of variants) {
      const field = variant.map.find(f => f.key === key);
      const tag =
        field &&
        !field.optional &&
        scalarOf(shapes.follow(field.shape), shapes);
      if (!tag || tags.some(other => other.value.equals(tag.value))) {
        break;
      }
      tags.push(tag);
    }
    if (tags.length === variants.length) {
      keys.set(key, tags);
    }
  }
  return keys;
};

/** False only when no value the Shape accepts can match the pattern. */
const matcher = ({ follow }: Shapes, ignoringCase: boolean) => {
  // Shapes share parts, so each pair is answered once.
  const memo = new Map<Pattern, Map<ShapeData, boolean>>();
  const mayMatch = (pattern: Pattern, shape: ShapeData): boolean => {
    if (pattern.k === 'any' || pattern.k === 'unknown') {
      return true;
    }
    const at = follow(shape);
    const known = memo.get(pattern) ?? new Map<ShapeData, boolean>();
    memo.set(pattern, known);
    let answer = known.get(at);
    if (answer === undefined) {
      // Until it is known, for Shapes that reach themselves.
      known.set(at, true);
      answer = test(pattern, at);
      known.set(at, answer);
    }
    return answer;
  };
  const test = (pattern: Pattern, shape: ShapeData): boolean => {
    const kind = pattern.k === 'literal' ? pattern.value.kind : pattern.k;
    if (typeof shape === 'string') {
      return shape === 'any' || shape === 'value' || shape === kind;
    }
    if ('oneOf' in shape) {
      return shape.oneOf.some(s => mayMatch(pattern, s));
    }
    if ('optional' in shape) {
      return kind === 'nothing' || mayMatch(pattern, shape.optional);
    }
    if ('literal' in shape) {
      const value = valueOf(shape.literal);
      return (
        !value ||
        (pattern.k === 'literal' && equal(pattern.value, value, ignoringCase))
      );
    }
    if ('list' in shape) {
      return kind === 'list';
    }
    if ('quantity' in shape || 'unitKind' in shape) {
      return kind === 'quantity';
    }
    if ('map' in shape) {
      return (
        pattern.k === 'map' &&
        [...pattern.entries].every(([key, entry]) => {
          const field = shape.map.find(f => f.key === key);
          return field ? mayMatch(entry.pattern, field.shape) : shape.open;
        })
      );
    }
    // An imported Shape that can't be found, or a Host Object.
    return true;
  };
  return mayMatch;
};

// A literal branch must identify at least one alternative. A pin or
// other unknown pattern could cover any of the remaining values.
const missingScalars = (
  values: Scalar[],
  branches: Pattern[],
  ignoringCase: boolean,
) => {
  const missing: Scalar[] = [];
  let named = false;
  if (branches.some(b => b.k === 'any' || b.k === 'unknown')) {
    return [];
  }
  for (const scalar of values) {
    const matches = (value: Value) => equal(value, scalar.value, ignoringCase);
    if (branches.some(b => b.k === 'literal' && matches(b.value))) {
      named = true;
    } else if (!missing.some(other => matches(other.value))) {
      missing.push(scalar);
    }
  }
  return named ? missing.map(scalar => scalar.spelling) : [];
};

const matchSubject = (expression: SemanticNode) => {
  const read = keyRead(expression);
  const parameter = unwrap(read?.base ?? expression);
  if (parameter.kind !== 'name' || !parameter.binding) {
    return;
  }
  let key = read?.key;
  if (key === null) {
    const node = unwrap(expression);
    const computed = node.kind === 'node' && child(node, 'Expression');
    const literal = computed && unwrap(computed);
    if (!literal || literal.kind !== 'token' || literal.type !== 'str') {
      return;
    }
    key = literal.text;
  }
  return { binding: parameter.binding.id, key };
};

type Parents = Map<SemanticElement, SemanticNode>;
const enclosing = (e: SemanticElement, parents: Parents, rules: string[]) => {
  let at = parents.get(e);
  while (at && !rules.includes(at.rule)) {
    at = parents.get(at);
  }
  return at;
};

// The `Kind` after a parameter's `is a`, when that parameter is one Name.
const parameterShape = (head: SemanticName, parents: Parents) => {
  const owner = enclosing(head, parents, ['Parameter', 'Handler', 'Lambda']);
  if (!owner || owner.rule === 'Lambda') {
    return undefined;
  }
  let at: SemanticElement = head;
  while (parents.get(at) !== owner) {
    at = parents.get(at)!;
  }
  if (at.kind === 'node' && leavesOf(at).length !== 1) {
    return undefined;
  }
  const [is, article, kind] = owner.children.slice(
    owner.children.indexOf(at) + 1,
  );
  return isToken(is, 'is') &&
    isToken(article, 'a', 'an') &&
    kind?.kind === 'node' &&
    kind.rule === 'Kind'
    ? leavesOf(kind)
        .map(leaf => leaf.text)
        .join(' ')
    : undefined;
};

// Whether this read is in a condition, a Guard or another `match`'s subject,
// which may have settled the parameter's Variant already.
const tested = (read: SemanticName, parents: Parents) => {
  let at: SemanticElement = read;
  for (let up = parents.get(at); up; at = up, up = parents.get(at)) {
    const before = up.children[up.children.indexOf(at) - 1];
    if (isToken(before, 'if', 'match', 'where', 'while', 'until')) {
      return true;
    }
  }
  return false;
};

/** Each `match` with an alternative that none of its branches could match. */
export const missingVariants = (
  tree: SemanticTree,
  library: LibraryRoots,
): MissingVariants[] => {
  const shapes = shapesOf(tree, library);
  if (!shapes.named.size) {
    return [];
  }
  const all = elements(tree.root, true);
  const parents: Parents = new Map();
  const uses = new Map<number, SemanticName[]>();
  const clauses = new Map<string, SemanticNode>();
  for (const e of all) {
    if (e.kind === 'name' && e.binding?.kind === 'parameter') {
      const names = uses.get(e.binding.id) ?? [];
      names.push(e);
      uses.set(e.binding.id, names);
    }
    if (e.kind !== 'node') {
      continue;
    }
    for (const c of e.children) {
      parents.set(c, e);
    }
    const selector = e.rule === 'Handler' && child(e, 'MessageName');
    if (selector) {
      const name = first(selector)!.text;
      clauses.set(name, clauses.get(name) ?? e);
    }
  }

  const analyse = (match: SemanticNode): MissingVariants | undefined => {
    const expression = child(match, 'Expression');
    const subject = expression && matchSubject(expression);
    if (
      !expression ||
      !subject ||
      match.children.some(e => isToken(e, 'else'))
    ) {
      return undefined;
    }
    const names = uses.get(subject.binding);
    if (!names) {
      return undefined;
    }
    const [head, ...rest] = names;
    const shape = parameterShape(head!, parents);
    const data = shape === undefined ? undefined : shapes.named.get(shape);
    const alternatives = data && alternativesOf(data, shapes);
    if (
      !shape ||
      !alternatives ||
      // Written, or bound again by a pattern.
      rest.some(name => name.role !== 'value' && name.role !== 'capture')
    ) {
      return undefined;
    }
    // Code before this `match` may have dealt with some Variants.
    const handler = enclosing(head!, parents, ['Handler', 'Function']);
    const selector =
      handler?.rule === 'Handler' && child(handler, 'MessageName');
    if (
      (selector && clauses.get(first(selector)!.text) !== handler) ||
      rest.some(
        name => name.span.start < match.span.start && tested(name, parents),
      )
    ) {
      return undefined;
    }
    const ignoring = child(match, 'IgnoringCase');
    const ignoringCase = !!ignoring && leavesOf(ignoring).length > 0;
    const branches = nodes(match)
      .filter(e => e.rule === 'Pattern')
      .map(patternOf);
    const keyword = match.children[0]!;
    const finding = {
      match,
      shape,
      span: { ...keyword.span, end: expression.span.end },
    };
    const { variants, literals } = alternatives;
    if (literals || subject.key !== undefined) {
      const values =
        subject.key === undefined
          ? literals
          : variants && tagKeys(variants, shapes).get(subject.key);
      const missing = values && missingScalars(values, branches, ignoringCase);
      return missing?.length ? { ...finding, missing } : undefined;
    }
    // Whole maps require a branch choosing by Tag.
    const named = [...tagKeys(variants, shapes)].flatMap(([key, tags]) => {
      const entry = branches
        .map(b => (b.k === 'map' ? b.entries.get(key) : undefined))
        .find(e => {
          const pattern = e?.pattern;
          return (
            pattern?.k === 'literal' &&
            tags.some(tag => equal(pattern.value, tag.value, ignoringCase))
          );
        });
      return entry ? [{ key: entry.key, tags }] : [];
    })[0];
    if (!named) {
      return undefined;
    }
    const mayMatch = matcher(shapes, ignoringCase);
    const missing = named.tags
      .filter((_, i) => !branches.some(b => mayMatch(b, variants[i]!)))
      .map(tag => tag.spelling);
    return missing.length ? { ...finding, key: named.key, missing } : undefined;
  };
  return all.flatMap(e => {
    const found = e.kind === 'node' && e.rule === 'Match' && analyse(e);
    return found ? [found] : [];
  });
};

type Emit = (
  id: 'missing-variant',
  span: SourceSpan,
  params: Record<string, string>,
) => void;
export const lintVariants = (
  tree: SemanticTree,
  library: LibraryRoots,
  emit: Emit,
) => {
  for (const { shape, span, missing } of missingVariants(tree, library)) {
    const many = missing.length > 1;
    emit('missing-variant', span, {
      tags: many
        ? `${missing.slice(0, -1).join(', ')} or ${missing.at(-1)}`
        : missing[0]!,
      shape,
      branches: many ? 'a branch for each' : 'a branch for it',
      them: many ? 'them' : 'it',
    });
  }
};

const hasError = (syntax: SyntaxNode, { start, end }: SourceSpan) => {
  const work = [syntax];
  while (work.length) {
    const node = work.pop()!;
    if (node.start >= end || node.end <= start) {
      continue;
    }
    if (node.rule === 'Error') {
      return true;
    }
    work.push(...node.children.filter(c => c.kind === 'node'));
  }
  return false;
};

/**
 * The branches the LSP offers to add for the Lint reported at `start`, just
 * above `end match`, or absent when this `match` has no place for them.
 */
export const missingVariantsEdit = (
  tree: SemanticTree,
  library: LibraryRoots,
  syntax: SyntaxNode,
  source: string,
  start: number,
) => {
  const found = missingVariants(tree, library).find(
    m => m.span.start === start,
  );
  if (!found) {
    return undefined;
  }
  const { key, match, missing } = found;
  const ending = match.children.filter(e => isToken(e, 'end')).at(-1);
  const when = match.children.filter(e => isToken(e, 'when')).at(-1);
  if (
    !ending ||
    !when ||
    // The checked tree leaves out a statement with a syntax error.
    hasError(syntax, match.span)
  ) {
    return undefined;
  }
  const lineStart = (offset: number) =>
    source.lastIndexOf('\n', offset - 1) + 1;
  const at = lineStart(ending.span.start);
  const indent = source.slice(lineStart(when.span.start), when.span.start);
  if (source.slice(at, ending.span.start).trim() || indent.trim()) {
    return undefined;
  }
  const newline = source.slice(at - 2, at) === '\r\n' ? '\r\n' : '\n';
  return {
    start: at,
    end: at,
    count: missing.length,
    newText: missing
      .map(
        spelling =>
          `${indent}when ${key === undefined ? spelling : `{${key}: ${spelling}}`} then${newline}${indent}  -- TODO: handle ${spelling}${newline}`,
      )
      .join(''),
  };
};
