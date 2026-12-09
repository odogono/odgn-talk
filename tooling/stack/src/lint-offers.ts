// `offer-arity` and `unknown-offer` (#2473): a `choose offer` or a literal
// `offerAvailable` in a Recovery Catch, checked against the offers its `try`
// reaches (#2472). A Recovery Catch may also choose an offer of a `try` in a
// calling frame, which no tool can see, so a choice of a caller's offer is
// warned about too; that is rare, and `-- lint: ignore` silences it. Code
// that calls a Function Value may reach offers that can't be known, and is
// left alone. `offerAvailable` outside a Recovery Catch asks about a failure
// chain the code can't know, so it is not checked.
import type {
  SemanticElement,
  SemanticNode,
  SemanticToken,
  SourceSpan,
} from '@northtalk/ts';
import { nearest } from './nearest';
import {
  OfferIndex,
  recoveryCatchIn,
  type LibraryRoots,
  type Reach,
} from './offers';

type Emit = (
  id: 'offer-arity' | 'unknown-offer',
  span: SourceSpan,
  params: Record<string, string | number>,
) => void;

const nodes = (n: SemanticNode) =>
  n.children.filter((c): c is SemanticNode => c.kind === 'node');

// The literal an Expression is, if it is one token, maybe in parentheses:
// `"skip"`, `2`, `(0x2)`.
const literal = (e: SemanticElement | undefined): SemanticToken | undefined => {
  let current = e;
  while (current?.kind === 'node') {
    const [open, inner, close] = current.children;
    if (current.children.length === 1) {
      current = open;
    } else if (
      current.children.length === 3 &&
      open?.kind === 'token' &&
      open.text === '(' &&
      close?.kind === 'token' &&
      close.text === ')'
    ) {
      current = inner;
    } else {
      return undefined;
    }
  }
  return current?.kind === 'token' ? current : undefined;
};

const argumentsOf = (node: SemanticNode) =>
  nodes(node)
    .find(c => c.rule === 'ExpressionList')
    ?.children.filter(
      (c): c is SemanticNode => c.kind === 'node' && c.rule === 'Expression',
    ) ?? [];

/** An offer asked for: its Name and, when known, its arity, with spans. */
type Asked = {
  arity?: number;
  aritySpan: SourceSpan;
  name: string;
  nameSpan: SourceSpan;
};

const askedBy = (node: SemanticNode): Asked | undefined => {
  if (node.rule === 'ChooseOffer') {
    const name = nodes(node).find(c => c.rule === 'Name');
    const leaf = name?.children[0];
    if (!name || leaf?.kind !== 'name') {
      return undefined;
    }
    return {
      name: leaf.text,
      nameSpan: name.span,
      arity: argumentsOf(node).length,
      aritySpan: { ...name.span, end: node.span.end },
    };
  }
  const [head] = node.children;
  if (
    node.rule !== 'Call' ||
    head?.kind !== 'name' ||
    head.text !== 'offerAvailable' ||
    head.binding?.kind !== 'builtin function'
  ) {
    return undefined;
  }
  const [nameArg, arityArg] = argumentsOf(node);
  const name = literal(nameArg);
  if (!nameArg || name?.type !== 'str') {
    return undefined;
  }
  const arity = literal(arityArg);
  return {
    name: name.text,
    nameSpan: nameArg.span,
    // A decimal or `0x` literal, as JavaScript reads it too: `2.0` is 2.
    ...(arity?.type === 'num' &&
    Number.isInteger(Number(arity.text)) &&
    Number(arity.text) >= 0
      ? { arity: Number(arity.text), aritySpan: arityArg!.span }
      : { aritySpan: nameArg.span }),
  };
};

const argumentCount = (n: number) =>
  n === 0 ? 'no arguments' : n === 1 ? '1 argument' : `${n} arguments`;

const check = (asked: Asked, reach: Reach, emit: Emit) => {
  // Code that calls a Function Value may reach any offer.
  if (!reach.complete) {
    return;
  }
  const named = reach.offers.filter(o => o.name === asked.name);
  if (!named.length) {
    const [guess] = nearest(
      asked.name,
      reach.offers.map(o => o.name),
    );
    emit('unknown-offer', asked.nameSpan, {
      name: asked.name,
      hint: guess ? ` Did you mean ${guess}?` : '',
    });
  } else if (
    asked.arity !== undefined &&
    !named.some(o => o.arity === asked.arity)
  ) {
    const arities = [...new Set(named.map(o => o.arity))].sort((a, b) => a - b);
    emit('offer-arity', asked.aritySpan, {
      name: asked.name,
      arity: argumentCount(asked.arity),
      expected:
        arities.length === 1
          ? argumentCount(arities[0]!)
          : `${arities.slice(0, -1).join(', ')} or ${arities.at(-1)} arguments`,
    });
  }
};

/**
 * Check each offer a Recovery Catch of `root` asks for by literal Name.
 * `offers` is the workspace's index, or one over `libraries`.
 */
export const lintOffers = (
  root: SemanticNode,
  offers: OfferIndex | LibraryRoots,
  emit: Emit,
) => {
  let index = typeof offers === 'function' ? undefined : offers;
  const reaches = new Map<SemanticNode, Reach>();
  // A stack, not recursion, since an expression may nest deeply; each node
  // with its depth, so `holding` keeps just its ancestors.
  const holding: SemanticNode[] = [];
  const work: [SemanticNode, number][] = [[root, 0]];
  while (work.length) {
    const [node, depth] = work.pop()!;
    holding.length = depth;
    holding.push(node);
    const asked = askedBy(node);
    const at = asked && recoveryCatchIn(holding, node.span.start);
    if (asked && at) {
      index ??= new OfferIndex(offers as LibraryRoots);
      let reach = reaches.get(at.tryNode);
      if (!reach) {
        reach = index.forCatch(root, at.tryNode, at.around);
        reaches.set(at.tryNode, reach);
      }
      check(asked, reach, emit);
    }
    work.push(
      ...nodes(node)
        .reverse()
        .map((c): [SemanticNode, number] => [c, depth + 1]),
    );
  }
};
