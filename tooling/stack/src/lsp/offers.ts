// Recovery Offers in the editor (#2472): the offers a function or Handler can
// make, in its hover; what a catch-all hides; and offer Names to complete
// after `choose offer` and in `offerAvailable("…")`.
import {
  clauseOffer,
  OfferIndex,
  offerSignature,
  recoveryCatchIn,
  tryParts,
  type Reach,
  type ReachedOffer,
} from '../offers';
import { lintAcrossLibraries } from '../lint';
import { rangeAt } from './protocol';
import { libraryUri, type Analysis, type WorkspaceSnapshot } from './workspace';

const indexes = new WeakMap<WorkspaceSnapshot, OfferIndex>();
/** The snapshot's offers, worked out on first use. */
export const offerIndex = (all: WorkspaceSnapshot): OfferIndex => {
  let index = indexes.get(all);
  if (!index) {
    index = new OfferIndex(name => all.library(name)?.checked.tree.root);
    indexes.set(all, index);
  }
  return index;
};

/**
 * Add `offer-arity`, `unknown-offer` and `missing-variant` to the workspace's own documents.
 * They read the bodies of the Libraries a document calls, which may change
 * while its check, keyed by their exports, is reused, so they run each time.
 */
export const addLibraryLints = (all: WorkspaceSnapshot) => {
  for (const analysis of all.values()) {
    const { document } = analysis;
    // A Standard Library or manifest copy, which nobody edits.
    if (document.library && document.uri === libraryUri(document.library)) {
      continue;
    }
    const lints = lintAcrossLibraries(
      analysis.syntax,
      analysis.checked.tree,
      offerIndex(all),
      name => all.library(name)?.checked.tree.root,
    );
    if (!lints.length) {
      continue;
    }
    analysis.lints = [...analysis.lints, ...lints];
    analysis.diagnostics.push(
      ...lints.map(l => ({
        range: rangeAt(document.text, l.span.start, l.span.end),
        severity: l.level === 'warning' ? 2 : 4,
        code: l.id,
        source: 'northtalk lint',
        message: l.message,
      })),
    );
  }
};

const line = (o: ReachedOffer) =>
  `  ${offerSignature(o)} (${o.via ? `via ${o.via}` : 'own'})`;
const unknownMore = 'It calls a Function Value, which may make other offers.';

/** Hover text for what a function or Handler can make, if anything. */
export const offersText = (reach: Reach): string | undefined =>
  reach.offers.length
    ? [
        'Offers:',
        ...reach.offers.map(line),
        ...(reach.complete ? [] : [unknownMore]),
      ].join('\n')
    : undefined;

/** The offers of the declaration `name` of `home`, for its hover. */
export const declarationOffers = (
  all: WorkspaceSnapshot,
  home: Analysis,
  kind: 'function' | 'handler',
  name: string,
) =>
  offersText(offerIndex(all).ofDeclaration(home.checked.tree.root, kind, name));

const spanned = (n: { span: { end: number; start: number } }, at: number) =>
  n.span.start <= at && at < n.span.end;

/**
 * Hover on a catch-all's `catch` or its Name: the offers it hides from
 * callers, since it accepts every Error before they could choose one.
 */
export const catchAllHover = (
  all: WorkspaceSnapshot,
  analysis: Analysis,
  offset: number,
) => {
  for (const node of analysis.nodes) {
    if (node.rule !== 'Try' || !spanned(node, offset)) {
      continue;
    }
    for (const c of tryParts(node).catches) {
      const word = node.children[c.index]!;
      const on = spanned(word, offset)
        ? word
        : c.catchAll && c.pattern && spanned(c.pattern, offset)
          ? c.pattern
          : undefined;
      if (!on || !c.catchAll) {
        continue;
      }
      const reach = offerIndex(all).hiddenBy(analysis.checked.tree.root, node);
      if (!reach.offers.length) {
        return null;
      }
      return {
        contents: {
          kind: 'plaintext',
          value: [
            'This catch accepts every Error, so it hides these offers from callers:',
            ...reach.offers.map(line),
          ].join('\n'),
        },
        range: rangeAt(analysis.document.text, on.span.start, on.span.end),
      };
    }
  }
  return null;
};

/** The Recovery Catch at `offset` in `analysis`; see `recoveryCatchIn`. */
export const recoveryCatchAt = (analysis: Analysis, offset: number) =>
  recoveryCatchIn(
    analysis.nodes.filter(n => spanned(n, offset)),
    offset,
  );

/** The canonical offers chapter 7 names, for when the reach is unknown. */
export const canonicalOffers: ReachedOffer[] = [
  { name: 'skip', arity: 0, params: [] },
  { name: 'useValue', arity: 1, params: ['value'] },
  { name: 'stop', arity: 0, params: [] },
  { name: 'retry', arity: 0, params: [] },
];

/** Every offer the workspace declares, for code whose reach is unknown. */
const workspaceOffers = (all: WorkspaceSnapshot): ReachedOffer[] => {
  const out: ReachedOffer[] = [];
  for (const analysis of all.values()) {
    for (const node of analysis.nodes) {
      if (node.rule === 'OfferClause') {
        out.push(clauseOffer(node));
      }
    }
  }
  return out;
};

export type OfferCompletion = {
  /** A ranked-lower guess, not an offer known to be reachable. */
  guess: boolean;
  offer: ReachedOffer;
};

/**
 * The offers to complete at `offset`: what the Recovery Catch there may
 * choose, with the canonical offers ranked lower when that can't be known;
 * outside a Recovery Catch, where only `offerAvailable` may ask, the
 * canonical offers and every offer the workspace declares.
 */
export const offerCompletions = (
  all: WorkspaceSnapshot,
  analysis: Analysis,
  offset: number,
  at = recoveryCatchAt(analysis, offset),
): OfferCompletion[] => {
  const known = at
    ? offerIndex(all).forCatch(
        analysis.checked.tree.root,
        at.tryNode,
        at.around,
      )
    : { complete: false, offers: [] };
  const guesses = known.complete
    ? []
    : [...canonicalOffers, ...(at ? [] : workspaceOffers(all))];
  const seen = new Set<string>();
  const out: OfferCompletion[] = [];
  for (const [guess, offers] of [
    [false, known.offers],
    [true, guesses],
  ] as const) {
    for (const offer of offers) {
      const key = `${offer.name}/${offer.arity}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ guess, offer });
      }
    }
  }
  return out;
};

/**
 * Completion after `choose offer `, as Call snippets, or of a Name in
 * `offerAvailable("…")`, which lexes as text. Undefined anywhere else.
 * `inText` says the cursor is in a text literal, where only the second may be.
 */
export const offerCompletion = (
  all: WorkspaceSnapshot,
  analysis: Analysis,
  offset: number,
  line: string,
  snippets: boolean,
  inText: boolean,
) => {
  // A text left open on the line may not lex as one yet.
  const openText = inText || line.split('"').length % 2 === 0;
  const choose = openText
    ? null
    : /\bchoose\s+offer\s+([\p{L}\p{N}_]*)$/u.exec(line);
  const asked = /\bofferAvailable\(\s*"([\p{L}\p{N}_]*)$/u.exec(line);
  const prefix = choose?.[1] ?? asked?.[1];
  if (prefix === undefined) {
    return undefined;
  }
  const at = recoveryCatchAt(analysis, offset);
  // Only a Recovery Catch may choose; anywhere else is `not in recovery`.
  if (choose && !at) {
    return [];
  }
  const named = new Set<string>();
  return offerCompletions(all, analysis, offset, at)
    .filter(({ offer }) => offer.name.startsWith(prefix))
    .filter(({ offer }) => {
      // `offerAvailable` asks by Name, so each Name once.
      if (choose) {
        return true;
      }
      const fresh = !named.has(offer.name);
      named.add(offer.name);
      return fresh;
    })
    .map(({ guess, offer }, i) => ({
      label: choose ? offerSignature(offer) : offer.name,
      kind: 3,
      filterText: offer.name,
      sortText: `${guess ? 1 : 0}${String(i).padStart(4, '0')}`,
      detail: guess
        ? 'a conventional offer, not known to be made here'
        : offer.via
          ? `offer, via ${offer.via}`
          : 'offer',
      ...(choose && offer.arity > 0
        ? snippets
          ? {
              insertText: `${offer.name}(${offer.params.map((p, j) => `\${${j + 1}:${p}}`).join(', ')})`,
              insertTextFormat: 2,
            }
          : { insertText: `${offer.name}(` }
        : { insertText: offer.name }),
    }));
};
