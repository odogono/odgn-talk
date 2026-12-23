// `missing-variant` (#2633): a `match` on a parameter that a Parameter Shape
// or Clause Shape holds to a Tagged Union, where no branch could match one of
// the union's Variants. It is advice, so whatever can't be known stays
// silent: a Variant is missing only when every branch certainly fails on it.
import {
  bool,
  dec,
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
import { child, elements, first, nodes, unwrap } from './lint-bindings';

type ShapeMap = Extract<ShapeData, { map: unknown }>;
type ShapeLiteral = Extract<ShapeData, { literal: unknown }>['literal'];
/** A `match` that misses Variants, with what the Lint and its fix say. */
export type MissingVariants = {
  /** The Tag Key, as a branch or the Shape spells it. */
  key: string;
  match: SemanticNode;
  /** The Shape's name, as written on the parameter. */
  shape: string;
  span: SourceSpan;
  /** The missing Variants' Tags in declaration order, as the Shape spells them. */
  tags: string[];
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
  | { k: 'any' | 'list' | 'nothing' | 'unknown' }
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
      return { k: 'nothing' };
    }
    if (value.type === 'str') {
      literal = text(value.text);
    } else if (value.text === 'true' || value.text === 'false') {
      literal = bool(value.text === 'true');
    }
  }
  return literal ? { k: 'literal', value: literal } : { k: 'unknown' };
};

/** The checked root of the Library `name`, if its source is known. */
export type LibraryRoot = (name: string) => SemanticNode | undefined;
type Unit = ReadonlyMap<string, ShapeData>;

// The Shapes a unit declares and imports by name, and each reference to one
// followed, into the Library that declares it. One that isn't known stays a
// reference, which might accept anything.
const shapesOf = (tree: SemanticTree, library: LibraryRoot) => {
  /** The unit whose names each reference uses. */
  const homes = new Map<ShapeData, Unit>();
  /** Each Tag's source spelling, since text in source has no escapes. */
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
      const written = new Map<string, string>();
      for (const leaf of leavesOf(inner)) {
        if (
          leaf.kind === 'token' &&
          leaf.type === 'str' &&
          !written.has(leaf.text)
        ) {
          written.set(leaf.text, onOneLine(leaf.raw, leaf.text));
        }
      }
      const work = [data];
      while (work.length) {
        const at = work.pop()!;
        if (typeof at === 'string') {
          continue;
        }
        if ('ref' in at) {
          homes.set(at, unit);
        } else if ('literal' in at) {
          const spelling =
            at.literal.k === 'text' && written.get(at.literal.value);
          if (spelling) {
            spellings.set(at.literal, spelling);
          }
        } else if ('oneOf' in at) {
          work.push(...at.oneOf);
        } else if ('optional' in at) {
          work.push(at.optional);
        } else if ('list' in at) {
          work.push(at.list);
        } else if ('map' in at) {
          work.push(...at.map.map(field => field.shape));
        }
      }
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
  const spell = (literal: ShapeLiteral) => {
    if (literal.k === 'text') {
      return spellings.get(literal) ?? `"${literal.value}"`;
    }
    if (literal.k === 'bool') {
      return literal.value;
    }
    const digits = `${literal.neg ? '-' : ''}${literal.text}`;
    return literal.k === 'quantity' ? `${digits} ${literal.unit}` : digits;
  };
  const named = new Map(read(tree.root));
  for (const binding of tree.scopes[0]?.bindings ?? []) {
    if (binding.shape && binding.importedFrom && !named.has(binding.name)) {
      named.set(binding.name, { ref: binding });
    }
  }
  return { named, follow, spell };
};
type Shapes = ReturnType<typeof shapesOf>;

// A union's alternatives, with nested unions flattened, if all are maps.
const variantsOf = (shape: ShapeData, { follow }: Shapes) => {
  const variants: ShapeMap[] = [];
  const seen = new Set<ShapeData>();
  const work = [shape];
  while (work.length) {
    const at = follow(work.pop()!);
    if (typeof at === 'string') {
      return undefined;
    }
    // A Shape named twice is one alternative.
    if (seen.has(at)) {
      continue;
    }
    seen.add(at);
    if ('oneOf' in at) {
      work.push(...[...at.oneOf].reverse());
    } else if ('map' in at) {
      variants.push(at);
    } else {
      return undefined;
    }
  }
  return variants.length > 1 ? variants : undefined;
};

type Tag = { literal: ShapeLiteral; value: Value };
/** Each Tag Key of the union, with its Variants' Tags in their order. */
const tagKeys = (variants: ShapeMap[], { follow }: Shapes) => {
  const keys = new Map<string, Tag[]>();
  for (const { key } of variants[0]!.map) {
    const tags: Tag[] = [];
    for (const variant of variants) {
      const field = variant.map.find(f => f.key === key);
      const shape = field && !field.optional && follow(field.shape);
      const literal =
        shape && typeof shape !== 'string' && 'literal' in shape
          ? shape.literal
          : undefined;
      const value = literal && valueOf(literal);
      if (!value || tags.some(tag => tag.value.equals(value))) {
        break;
      }
      tags.push({ literal: literal!, value });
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
    // An imported Shape or a Host Object.
    return true;
  };
  return mayMatch;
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

/** Each `match` in the unit with a Variant that none of its branches could match. */
export const missingVariants = (
  tree: SemanticTree,
  library: LibraryRoot,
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
    const subject = expression && unwrap(expression);
    const names =
      subject?.kind === 'name' && subject.binding
        ? uses.get(subject.binding.id)
        : undefined;
    if (
      !expression ||
      subject?.kind !== 'name' ||
      !names ||
      match.children.some(e => isToken(e, 'else'))
    ) {
      return undefined;
    }
    const [head, ...rest] = names;
    const shape = parameterShape(head!, parents);
    const data = shape === undefined ? undefined : shapes.named.get(shape);
    const variants = data && variantsOf(data, shapes);
    if (
      !shape ||
      !variants ||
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
    // Choosing by Tag, rather than by another field, is what makes a missing
    // Tag look like a mistake.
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
    const tags = named.tags
      .filter((_, i) => !branches.some(b => mayMatch(b, variants[i]!)))
      .map(tag => shapes.spell(tag.literal));
    const keyword = match.children[0]!;
    return tags.length
      ? {
          key: named.key,
          match,
          shape,
          span: { ...keyword.span, end: subject.span.end },
          tags,
        }
      : undefined;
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
  library: LibraryRoot,
  emit: Emit,
) => {
  for (const { shape, span, tags } of missingVariants(tree, library)) {
    const many = tags.length > 1;
    emit('missing-variant', span, {
      tags: many
        ? `${tags.slice(0, -1).join(', ')} or ${tags.at(-1)}`
        : tags[0]!,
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
  library: LibraryRoot,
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
  const { key, match, tags } = found;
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
    count: tags.length,
    newText: tags
      .map(
        tag =>
          `${indent}when {${key}: ${tag}} then${newline}${indent}  -- TODO: handle ${tag}${newline}`,
      )
      .join(''),
  };
};
