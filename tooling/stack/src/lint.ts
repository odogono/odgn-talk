// Chapter 12 / ADR 0027: advice over the lossless Core tree, never load errors.
import {
  canConvert,
  checkSyntax,
  parseSourceRecovering,
  stdlibSources,
  text,
  type CheckOptions,
  type BindingKind,
  type SemanticName,
  type SemanticNode,
  type SemanticTree,
  type SourceSpan,
  type SyntaxNode,
  type Token,
} from '@northtalk/ts';
import {
  advancedTags,
  lintCatalogue,
  longJoinBodyLines,
  properties,
  unitNames,
} from './generated/lints';
import { settleLibraryExports } from './library-exports';
import { lintBindings } from './lint-bindings';
import { lintOffers } from './lint-offers';
import type { OfferIndex } from './offers';
import {
  idiomAdvice,
  nodes,
  tokens,
  tokensIn,
  type IdiomAdvice,
} from './lint-idioms';
export { idiomEdit } from './lint-idioms';
import { grantDeclarations, type HostManifest } from './lsp/manifest';
export { lintCatalogue } from './generated/lints';
export { readManifest, type HostManifest } from './lsp/manifest';

export type LintProfile = 'beginner' | 'standard';
export type LintLevel = 'off' | 'hint' | 'warning';
export type LintId = (typeof lintCatalogue)[number]['id'];
export type Lint = {
  id: LintId;
  level: Exclude<LintLevel, 'off'>;
  message: string;
  span: SourceSpan;
};
export type LintOptions = {
  /** Bindings already checked from this syntax tree, for editor callers. */
  bindings?: SemanticTree;
  checkOptions?: CheckOptions;
  manifest?: HostManifest | null;
  /**
   * The Recovery Offers to check choices against: the workspace's index, or
   * `false` to skip those Lints. By default, the Standard Library's and the
   * manifest's Libraries' (#2473).
   */
  offers?: OfferIndex | false;
  profile?: LintProfile;
};

const standardRoots = new Map<string, SemanticNode>();
/**
 * The unit roots of the Standard Library and the manifest's Libraries, by
 * name, checked on first use. The Standard Library's are checked once.
 */
const libraryRoots = (manifest: HostManifest | null | undefined) => {
  let roots: Map<string, SemanticNode> | undefined;
  return (name: string) => {
    if (!roots) {
      const own = manifest?.libraries ?? [];
      roots = own.length ? new Map() : standardRoots;
      if (!roots.size) {
        const sources = new Map(
          Object.entries({
            ...stdlibSources,
            ...Object.fromEntries(own.map(l => [l.name, l.source])),
          }).map(([n, source]) => [n, parseSourceRecovering(source).tree]),
        );
        settleLibraryExports([...sources.keys()], (n, libraries) => {
          const checked = checkSyntax(sources.get(n)!, {
            unit: 'library',
            libraries,
          }).tree;
          roots!.set(n, checked.root);
          return checked;
        });
      }
    }
    return roots.get(name);
  };
};

// Manifests carry Library source, not executable Host callbacks.
const bindingTree = (tree: SyntaxNode, options: LintOptions): SemanticTree => {
  if (options.bindings) {
    return options.bindings;
  }
  const manifest = options.manifest;
  const sources = new Map(
    (manifest?.libraries ?? []).map(library => [
      library.name,
      parseSourceRecovering(library.source).tree,
    ]),
  );
  const libraries = settleLibraryExports(
    [...sources.keys()],
    (name, libraries) =>
      checkSyntax(sources.get(name)!, { unit: 'library', libraries }).tree,
  );
  return checkSyntax(tree, {
    ...(manifest
      ? {
          libraries,
          grants: grantDeclarations(manifest),
          objects: manifest.objects,
        }
      : {}),
    ...options.checkOptions,
  }).tree;
};

const literalText = (node: SyntaxNode): Token | undefined => {
  const content = tokensIn(node).filter(
    token => token.v !== '(' && token.v !== ')',
  );
  return content.length === 1 && content[0]!.t === 'str'
    ? content[0]
    : undefined;
};

const idiomSubjectKinds = new Set<BindingKind>([
  'local',
  'parameter',
  'script variable',
]);
const semanticNames = (root: SemanticNode) => {
  const out = new Map<number, SemanticName>();
  const work: SemanticNode['children'][number][] = [root];
  while (work.length) {
    const e = work.pop()!;
    if (e.kind === 'name') {
      out.set(e.span.start, e);
    } else if (e.kind === 'node') {
      work.push(...e.children);
    }
  }
  return out;
};

// Postorder summaries keep deeply nested syntax off the native call stack.
// Malformed expressions are opaque, but their enclosing blocks retain siblings.
type Summary = { first?: Token; last?: Token; malformed: boolean };
const index = (root: SyntaxNode) => {
  const order: SyntaxNode[] = [];
  const work = [root];
  while (work.length) {
    const node = work.pop()!;
    order.push(node);
    if (node.rule !== 'Error') {
      for (const child of nodes(node)) {
        work.push(child);
      }
    }
  }
  const summaries = new Map<SyntaxNode, Summary>();
  for (const node of order.reverse()) {
    const summary: Summary = { malformed: node.rule === 'Error' };
    for (const child of node.children) {
      if (child.kind === 'node') {
        const inner = summaries.get(child);
        // A body owns statement recovery; errors there do not invalidate
        // the Lambda/Handler/expression that encloses the whole body.
        if (child.rule !== 'Block' && child.rule !== 'Body') {
          summary.malformed ||= inner?.malformed ?? true;
        }
        summary.first ??= inner?.first;
        summary.last = inner?.last ?? summary.last;
      } else if (child.t !== 'nl' && child.t !== 'eof') {
        summary.first ??= child;
        summary.last = child;
      }
    }
    summaries.set(node, summary);
  }
  return summaries;
};

const blockRules = new Set([
  'Source',
  'Entry',
  'Declaration',
  'Handler',
  'Function',
  'Lambda',
  'Block',
  'Body',
  'Statement',
  'If',
  'Repeat',
  'Match',
  'Try',
  'OfferClause',
  'Wait',
  'TellBlock',
  'TimeoutBlock',
]);
const propertyNames = new Set<string>(properties);
const unitNameSet = new Set<string>(unitNames);
const catalogue = new Map(lintCatalogue.map(entry => [entry.id, entry]));
type Context = {
  argument: boolean;
  binarySize: boolean;
  conditional: boolean;
  join: boolean;
  map: boolean;
};

// Collects `tree`'s Lints at `profile`'s levels, minus suppressed ones.
const emitter = (tree: SyntaxNode, profile: LintProfile) => {
  const lints: Lint[] = [];
  const emitted = new Set<string>();
  const tokensInLine = new Set<number>();
  const suppressed = new Map<number, Set<string>>();
  for (const token of tokensIn(tree, true)) {
    for (const trivia of token.leadingTrivia) {
      const match =
        trivia.kind === 'comment' &&
        /^-- lint: ignore ([a-z]+(?:-[a-z]+)*)\s*$/.exec(trivia.raw);
      // Only a standalone directive counts. The lossless trivia has its column,
      // but indentation can precede it, so check earlier tokens on that line.
      if (match && !tokensInLine.has(trivia.line)) {
        const ids = suppressed.get(trivia.line + 1) ?? new Set<string>();
        ids.add(match[1]!);
        suppressed.set(trivia.line + 1, ids);
      }
    }
    if (token.t !== 'nl' && token.t !== 'eof') {
      tokensInLine.add(token.line);
    }
  }
  const emitAt = (
    id: LintId,
    span: SourceSpan,
    params: Record<string, string | number> = {},
  ) => {
    const entry = catalogue.get(id)!;
    const level = entry[profile];
    const key = `${id}:${span.start}`;
    if (
      level === 'off' ||
      suppressed.get(span.line)?.has(id) ||
      emitted.has(key)
    ) {
      return;
    }
    emitted.add(key);
    lints.push({
      id,
      level,
      message: entry.message.replaceAll(/{([a-z]+)}/g, (_, key: string) =>
        String(params[key] ?? `{${key}}`),
      ),
      span,
    });
  };
  return { lints, emitAt };
};

/** Lint an existing lossless tree. Error regions remain opaque; positions are original source spans. */
export const lintSyntax = (
  tree: SyntaxNode,
  options: LintOptions = {},
): Lint[] => {
  const { profile = 'standard' } = options;
  const summaries = index(tree);
  const { lints, emitAt } = emitter(tree, profile);
  const emit = (
    id: LintId,
    at: Token,
    params?: Record<string, string | number>,
  ) =>
    emitAt(
      id,
      { start: at.pos, end: at.end, line: at.line, col: at.col },
      params,
    );
  const advanced = (construct: string, at: Token) => {
    // This is a syntax-to-tag lookup, not a classification list. Only tags
    // generated from grammar.toml enable advice or supply its replacement.
    const tag = advancedTags.find(tag => tag.construct === construct);
    if (tag) {
      emit('advanced-construct', at, {
        construct: tag.construct,
        beginner: tag.beginner,
      });
    }
  };
  const idioms: IdiomAdvice[] = [];
  const work: { context: Context; node: SyntaxNode }[] = [
    {
      node: tree,
      context: {
        argument: false,
        binarySize: false,
        conditional: false,
        join: false,
        map: false,
      },
    },
  ];
  while (work.length) {
    const { node, context } = work.pop()!;
    const summary = summaries.get(node)!;
    if (
      node.rule === 'Error' ||
      (summary.malformed && !blockRules.has(node.rule))
    ) {
      continue;
    }
    const direct = tokens(node);
    const children = nodes(node);
    const first = summary.first;
    if (!first) {
      continue;
    }
    const endIndex = direct.findIndex(
      token => token.t === 'word' && token.v === 'end',
    );
    const ending = direct[endIndex];
    const head3 = direct
      .slice(0, 3)
      .map(token => token.v)
      .join(' ');
    const head4 = direct
      .slice(0, 4)
      .map(token => token.v)
      .join(' ');
    const isJoin =
      node.rule === 'Wait' &&
      (head3 === 'wait for all' ||
        head4 === 'wait for first of' ||
        head4 === 'wait for each of');

    if (
      ending &&
      [
        'Handler',
        'Function',
        'Lambda',
        'If',
        'Repeat',
        'Match',
        'Try',
        'Wait',
        'TellBlock',
        'TimeoutBlock',
      ].includes(node.rule) &&
      (!direct[endIndex + 1] || direct[endIndex + 1]!.line !== ending.line)
    ) {
      // A Timeout Block opens with `with` and closes with `end timeout`.
      let suffix = node.rule === 'TimeoutBlock' ? 'timeout' : first.v;
      if (node.rule === 'Handler' || node.rule === 'Function') {
        const name = children.find(
          child => child.rule === 'MessageName' || child.rule === 'Name',
        );
        suffix = name ? summaries.get(name)!.first!.v : suffix;
        // A Fallback Handler closes with `end any message` (ADR 0064).
        if (!name && direct[1]?.v === 'any' && direct[2]?.v === 'message') {
          suffix = 'any message';
        }
      }
      emit('prefer-explicit-end', ending, { ending: suffix });
    }
    if (node.rule === 'Handler') {
      for (const child of children) {
        if (child.rule === 'Label' && !summaries.get(child)?.malformed) {
          const label = summaries.get(child)?.first;
          if (label && unitNameSet.has(label.v)) {
            emit('label-matches-unit', label, { label: label.v });
          }
        }
      }
    }
    if (isJoin && ending) {
      const lines = ending.line - first.line - 1;
      if (lines > longJoinBodyLines) {
        emit('long-join-body', first, { lines, threshold: longJoinBodyLines });
      }
    }
    if (node.rule === 'Send' && context.join) {
      const waiting = children.some(
        child => child.rule === 'AndWait' && tokens(child).length > 0,
      );
      if (!waiting) {
        emit('plain-send-in-join', first);
      } else if (context.conditional) {
        emit('conditional-join-member', first);
      }
    }
    // A `tell` block's waiting line is a Join Member as `ask … and wait` is.
    if (
      ((node.rule === 'AskTell' && first.v === 'ask') ||
        node.rule === 'OperationLine') &&
      context.join &&
      context.conditional &&
      children.some(
        child => child.rule === 'AndWait' && tokens(child).length > 0,
      )
    ) {
      emit('conditional-join-member', first);
    }
    if (
      node.rule === 'Lambda' &&
      children.some(child => child.rule === 'Block') &&
      context.argument
    ) {
      emit('inline-block-lambda', first);
    }
    if (
      node.rule === 'Comparison' &&
      direct.some(token =>
        [
          '=',
          '<>',
          '<',
          '>',
          '<=',
          '>=',
          'is',
          'contains',
          'begins',
          'ends',
          'comes',
          'does',
        ].includes(token.v),
      ) &&
      // `does not match` is left alone, as `matches` is.
      !direct.some(token => token.v === 'match') &&
      !children.some(
        child => child.rule === 'IgnoringCase' && tokens(child).length > 0,
      )
    ) {
      // Two operands exclude emptiness/kind tests. Only a literal operand
      // establishes text intent; text nested within a call need not be text
      // that the comparison itself sees.
      const operands = children.filter(child => child.rule === 'Concat');
      if (
        operands.length === 2 &&
        operands.some(operand => {
          const literal = literalText(operand);
          return literal && /\p{L}/u.test(literal.v);
        })
      ) {
        emit('suggest-ignoring-case', direct[0]!);
      }
    }
    if (
      (node.rule === 'Or' || node.rule === 'And') &&
      direct.some(token => token.v === 'or' || token.v === 'and')
    ) {
      const lastChild = children.at(-1);
      const tail = lastChild && summaries.get(lastChild)!.last;
      // Parentheses end with ')', making the nearest comparison explicit.
      if (tail?.v === 'case') {
        const all = tokensIn(lastChild!);
        const modifier = all.at(-2);
        if (
          modifier?.v === 'ignoring' &&
          !lints.some(
            item =>
              item.id === 'ambiguous-ignoring-case' &&
              item.span.start === modifier.pos,
          )
        ) {
          emit('ambiguous-ignoring-case', modifier);
        }
      }
    }
    if (node.rule === 'Match') {
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i]!;
        if (child.kind === 'token' && child.v === 'when') {
          const next = node.children[i + 1];
          if (
            next?.kind === 'node' &&
            next.rule === 'Pattern' &&
            !summaries.get(next)!.malformed
          ) {
            const pattern = tokensIn(next);
            // A lone text element has no whole-value anchors or captures to
            // communicate intent. Other Text Patterns remain unflagged.
            if (
              pattern.length === 3 &&
              pattern[0]!.t === 'patopen' &&
              pattern[1]!.t === 'str' &&
              pattern[2]!.t === 'patclose'
            ) {
              emit('whole-value-when', child);
            }
          }
        }
      }
    }
    idioms.push(...idiomAdvice(node));
    if (node.rule === 'MapKey' && context.map && propertyNames.has(first.v)) {
      emit('key-shadows-property', first, { key: first.v });
    }
    // A shorthand `{name}` writes the key `name` too (ADR 0189).
    if (node.rule === 'Map') {
      for (const child of node.children) {
        const name =
          child.kind === 'node' && child.rule === 'Name' && child.children[0];
        if (name && name.kind === 'token' && propertyNames.has(name.v)) {
          emit('key-shadows-property', name, { key: name.v });
        }
      }
    }
    if (node.rule === 'Conversion') {
      // Each direct `as` has its own Kind node. Only a literal first operand
      // is known; after any earlier conversion its value needs evaluation.
      const asIndex = node.children.findIndex(
        child => child.kind === 'token' && child.v === 'as',
      );
      if (asIndex >= 0) {
        const kind = node.children[asIndex + 1];
        const name =
          kind?.kind === 'node' && kind.rule === 'Kind'
            ? tokens(kind)
                .map(token => token.v)
                .join(' ')
            : '';
        const operand = node.children[0];
        const literal =
          operand?.kind === 'node' ? literalText(operand) : undefined;
        if (
          (name === 'civil date' || name === 'instant') &&
          literal &&
          !canConvert(text(literal.v), name).asBool()
        ) {
          emit('unconvertible-literal', literal, { kind: name });
        }
      }
    }
    if (node.rule === 'PatternPrimary' && first.v === '^') {
      advanced('The pin', first);
    }
    if (
      node.rule === 'FieldType' ||
      (context.binarySize && node.rule === 'Primary')
    ) {
      for (const token of direct) {
        if (token.t === 'op' && token.v === '^') {
          advanced('A pinned Binary Pattern size', token);
        }
      }
    }
    if (node.rule === 'Chunk' && first.v === 'code') {
      advanced('The `code point` chunk', first);
    }
    if (node.rule === 'The' && direct.some(token => token.v === 'point')) {
      advanced(
        'The `code point` chunk',
        direct.find(token => token.v === 'code')!,
      );
    }
    if (
      node.rule === 'Key' &&
      direct.map(token => token.v).join(' ') === 'code points'
    ) {
      advanced('The `code points` property', first);
    }
    if (node.rule === 'OfferClause') {
      advanced('A Recovery Offer', first);
    }
    if (node.rule === 'RecoveryMarker') {
      advanced('A Recovery Catch', first);
    }
    if (node.rule === 'ChooseOffer') {
      advanced('An offer choice', first);
    }
    if (node.rule === 'Send' && direct[1]?.v === '(') {
      advanced('A computed message name', direct[1]);
    }
    if (node.rule === 'Send') {
      const list = children.find(child => child.rule === 'ExpressionList');
      const spread = list && tokens(list).find(token => token.v === '...');
      if (spread) {
        advanced('A spread in `send … with`', spread);
      }
    }
    if (node.rule === 'Element') {
      for (const token of direct) {
        if (token.v === 'lazily') {
          advanced('`lazily`', token);
        }
      }
    }

    const boundary =
      node.rule === 'Lambda' ||
      node.rule === 'Handler' ||
      node.rule === 'Function';
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      const body =
        child.rule === 'Block' ||
        child.rule === 'Body' ||
        child.rule === 'SimpleStatement';
      work.push({
        node: child,
        context: {
          argument:
            node.rule === 'ExpressionList'
              ? true
              : boundary
                ? false
                : context.argument,
          binarySize: node.rule === 'FieldType' ? true : context.binarySize,
          conditional:
            boundary || isJoin
              ? false
              : context.conditional || (node.rule === 'If' && body),
          join: boundary ? false : isJoin && body ? true : context.join,
          map:
            node.rule === 'Map'
              ? true
              : node.rule === 'PatternPrimary'
                ? false
                : context.map,
        },
      });
    }
  }
  const bindings = bindingTree(tree, options);
  if (idioms.length) {
    const names = semanticNames(bindings.root);
    for (const { id, at, subject, subjectIs, params, locals } of idioms) {
      // Names a Run's other code can't write: its locals and parameters.
      if (
        locals &&
        !locals.every(local => {
          const bound = names.get(local.pos)?.binding?.kind;
          return bound === 'local' || bound === 'parameter';
        })
      ) {
        continue;
      }
      // A Constant or Built-in never changes, so a rewrite for one is
      // unusual; advise only on names whose value the Script holds. A
      // Built-in call is advice only if the Script hasn't shadowed it.
      const kind = subject && names.get(subject.pos)?.binding?.kind;
      if (!subject) {
        emit(id, at, params);
      } else if (
        kind &&
        (subjectIs === 'builtin function'
          ? kind === 'builtin function'
          : idiomSubjectKinds.has(kind))
      ) {
        emit(id, at, params);
      }
    }
  }
  lintBindings(
    bindings,
    options.manifest,
    emitAt,
    options.checkOptions?.unit,
    Object.keys(options.checkOptions?.libraries ?? {}),
    options.checkOptions?.grants,
  );
  if (options.offers !== false) {
    lintOffers(
      bindings.root,
      options.offers ?? libraryRoots(options.manifest),
      emitAt,
    );
  }
  return sorted(lints);
};

const sorted = (lints: Lint[]) =>
  lints.sort((a, b) => a.span.start - b.span.start || a.id.localeCompare(b.id));

/**
 * Only the Recovery Offer Lints of a checked tree, for the LSP, which runs
 * them on every edit since they read the Libraries' bodies, not only their
 * exports (#2473).
 */
export const lintOfferSyntax = (
  tree: SyntaxNode,
  bindings: SemanticTree,
  profile: LintProfile,
  offers: OfferIndex,
): Lint[] => {
  const { lints, emitAt } = emitter(tree, profile);
  lintOffers(bindings.root, offers, emitAt);
  return sorted(lints);
};

/** Parse an edited Script and return syntax diagnostics separately from advice. */
export const lint = (source: string, options: LintOptions = {}) => {
  const parsed = parseSourceRecovering(source);
  return {
    lints: lintSyntax(parsed.tree, options),
    diagnostics: parsed.diagnostics,
  };
};
