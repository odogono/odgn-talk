// The Recovery Offers code can make (ADR 0060), worked out from source for
// hover, completion and Lints (#2467). A function or Handler makes the
// offers its own `try`s declare and those of every function and Handler it
// calls by name, locally, from an imported Library or from the Standard
// Library. A Function Value call can't be followed, so it leaves the set
// incomplete; a Lambda's offers are its own, made only when it is called. A
// message starts a Run of its own, with its own failure chain, so `send` and
// the Message Path add nothing. A catch-all, an ordinary catch of a bare name
// or `_` with no Guard, accepts every Error, so what its `try` protects is
// hidden from callers.
import type {
  Binding,
  SemanticElement,
  SemanticName,
  SemanticNode,
} from '@northtalk/ts';

/** An offer's signature: its Name and its parameters' Names. */
export type OfferSignature = { arity: number; name: string; params: string[] };
/** A reachable offer, with the callee it comes through, if not declared here. */
export type ReachedOffer = OfferSignature & { via?: string };
/**
 * The offers some code can make, nearest first, each Name and arity once.
 * `complete` is false when it calls something that can't be followed.
 */
export type Reach = { complete: boolean; offers: ReachedOffer[] };

/** The text `choose offer` would write for `offer`: `skip`, `useValue(value)`. */
export const offerSignature = (offer: OfferSignature) =>
  offer.arity === 0 ? offer.name : `${offer.name}(${offer.params.join(', ')})`;

/** A function or Handler, as a callee: its unit, by Library name, and Name. */
type Target = { kind: 'function' | 'handler'; library?: string; name: string };
type Item =
  | { kind: 'offer'; name: string; params: string[] }
  | { kind: 'call'; label: string; target: Target }
  | { kind: 'dynamic' };

const word = (e: SemanticElement | undefined, text: string) =>
  e?.kind === 'token' && e.text === text;
const nodes = (n: SemanticNode) =>
  n.children.filter((c): c is SemanticNode => c.kind === 'node');
const firstName = (e: SemanticElement): SemanticName | undefined => {
  let current: SemanticElement | undefined = e;
  while (current?.kind === 'node') {
    current = current.children[0];
  }
  return current?.kind === 'name' ? current : undefined;
};

/** A `try`'s parts: its protected Block, offers and catches. */
export type TryParts = {
  catches: CatchParts[];
  offers: SemanticNode[];
  protectedBlock?: SemanticNode;
};
export type CatchParts = {
  body?: SemanticNode;
  /** An ordinary catch of a bare name or `_` with no Guard. */
  catchAll: boolean;
  /** Where the catch ends: at the next catch, the `finally` or the `end try`. */
  end: number;
  /** Its `catch` token's index among the `try`'s children. */
  index: number;
  pattern?: SemanticNode;
  recovery: boolean;
};

/** Split a `try` into its protected Block, offers and catches. */
export const tryParts = (node: SemanticNode): TryParts => {
  const parts: TryParts = { offers: [], catches: [] };
  const { children } = node;
  let current: CatchParts | undefined;
  let guarded = false;
  const close = (end: number) => {
    if (current) {
      current.end = end;
      current.catchAll =
        !current.recovery && !guarded && isBarePattern(current.pattern);
      parts.catches.push(current);
    }
    current = undefined;
    guarded = false;
  };
  for (let i = 0; i < children.length; i++) {
    const c = children[i]!;
    if (word(c, 'catch')) {
      close(c.span.start);
      current = {
        catchAll: false,
        end: node.span.end,
        index: i,
        recovery: false,
      };
    } else if (word(c, 'finally')) {
      close(c.span.start);
      // The finally Block is not part of a catch.
      i++;
    } else if (word(c, 'end')) {
      // `end try` is not part of the last catch, even with an empty body.
      close(c.span.start);
    } else if (c.kind === 'token' && c.text === 'where' && current) {
      guarded = true;
    } else if (c.kind === 'node') {
      if (c.rule === 'OfferClause') {
        parts.offers.push(c);
      } else if (c.rule === 'Block' && !current && !parts.protectedBlock) {
        parts.protectedBlock = c;
      } else if (current && c.rule === 'Pattern' && !current.pattern) {
        current.pattern = c;
      } else if (current && c.rule === 'RecoveryMarker') {
        current.recovery = true;
      } else if (current && c.rule === 'Block') {
        current.body = c;
      }
    }
  }
  close(node.span.end);
  return parts;
};

// A Pattern that is one Name or `_`, which matches every Error.
const isBarePattern = (pattern: SemanticNode | undefined) => {
  if (!pattern || pattern.children.length !== 1) {
    return false;
  }
  const [primary] = pattern.children;
  if (primary?.kind !== 'node' || primary.children.length !== 1) {
    return false;
  }
  const [leaf] = primary.children;
  return leaf?.kind === 'name' || (leaf?.kind === 'token' && leaf.text === '_');
};

const offerOf = (clause: SemanticNode): Extract<Item, { kind: 'offer' }> => ({
  kind: 'offer',
  name: firstName(clause.children[1]!)?.text ?? '',
  params: nodes(clause)
    .filter(c => c.rule === 'OfferParameter')
    .map(c => firstName(c)?.text ?? ''),
});

/** The signature an `offer` clause declares. */
export const clauseOffer = (clause: SemanticNode): OfferSignature => {
  const item = offerOf(clause);
  return { name: item.name, arity: item.params.length, params: item.params };
};

const targetOf = (binding: Binding | null): Target | 'dynamic' | undefined => {
  // A Name that doesn't bind can't be followed.
  if (!binding) {
    return 'dynamic';
  }
  if (binding.kind === 'function' || binding.kind === 'handler') {
    return binding.importedFrom
      ? {
          kind: binding.kind,
          library: binding.importedFrom.library,
          name: binding.importedFrom.name,
        }
      : { kind: binding.kind, name: binding.name };
  }
  // Any other callable Name holds a Function Value.
  return binding.kind === 'builtin function' ||
    binding.kind === 'builtin constant'
    ? undefined
    : 'dynamic';
};

/**
 * What `region` declares and calls, in source order, without what its
 * Lambdas hold or what a catch-all inside `region` hides.
 */
const itemsOf = (region: SemanticNode): Item[] => {
  const items: Item[] = [];
  // Nodes to walk, and items to add once those before them are walked; a
  // stack, not recursion, since an expression may nest deeply.
  const work: (SemanticNode | Item[])[] = [region];
  while (work.length) {
    const next = work.pop()!;
    if (Array.isArray(next)) {
      items.push(...next);
      continue;
    }
    // What to walk after `next`, in source order.
    let after: (SemanticNode | Item[])[] = nodes(next);
    switch (next.rule) {
      case 'Lambda':
        after = [];
        break;
      case 'Try': {
        const parts = tryParts(next);
        after = parts.catches.some(c => c.catchAll)
          ? []
          : [
              ...(parts.protectedBlock ? [parts.protectedBlock] : []),
              parts.offers.map(offerOf),
            ];
        // Actions, catches and finally run outside this try's protection.
        after.push(
          ...nodes(next).filter(
            c => c !== parts.protectedBlock && c.rule !== 'OfferClause',
          ),
          ...parts.offers.flatMap(nodes),
        );
        break;
      }
      case 'Call': {
        const head = next.children[0];
        const target =
          head?.kind === 'name' ? targetOf(head.binding) : 'dynamic';
        if (target === 'dynamic') {
          items.push({ kind: 'dynamic' });
        } else if (target) {
          items.push({ kind: 'call', target, label: labelOf(target) });
        }
        break;
      }
      case 'SimpleStatement': {
        const [head] = next.children;
        // A Command Call to a Handler; any other goes up the Message Path.
        if (head?.kind === 'name' && head.binding?.kind === 'handler') {
          const target = targetOf(head.binding) as Target;
          items.push({ kind: 'call', target, label: labelOf(target) });
        }
        break;
      }
    }
    work.push(...after.reverse());
  }
  return items;
};

const labelOf = (target: Target) =>
  target.library ? `${target.library}.${target.name}` : target.name;

/** Each top-level function and Handler of a unit, by kind and Name. */
type Unit = Map<string, Item[]>;
const units = new WeakMap<SemanticNode, Unit>();

const unitOf = (root: SemanticNode): Unit => {
  let unit = units.get(root);
  if (unit) {
    return unit;
  }
  unit = new Map();
  // A `private` declaration is a Declaration inside one.
  const work = nodes(root);
  while (work.length) {
    const node = work.shift()!;
    if (node.rule === 'Declaration') {
      work.unshift(...nodes(node));
      continue;
    }
    const target = declaredTarget(node);
    if (target) {
      // A Handler's Clauses all answer its Name.
      const key = `${target.kind}\u0000${target.name}`;
      unit.set(key, [...(unit.get(key) ?? []), ...itemsOf(node)]);
    }
  }
  units.set(root, unit);
  return unit;
};

/** The function or Handler `node` declares, if it is one with a Name. */
export const declaredTarget = (
  node: SemanticNode,
): { kind: 'function' | 'handler'; name: string } | undefined => {
  if (node.rule !== 'Function' && node.rule !== 'Handler') {
    return undefined;
  }
  const named = nodes(node).find(
    c => c.rule === 'Name' || c.rule === 'MessageName',
  );
  const name = named && firstName(named)?.text;
  return name
    ? { kind: node.rule === 'Function' ? 'function' : 'handler', name }
    : undefined;
};

const spanned = (n: SemanticNode, at: number) =>
  n.span.start <= at && at < n.span.end;

/** A Recovery Catch's `try`, with the `try`s around it in the same body. */
export type RecoveryCatch = { around: SemanticNode[]; tryNode: SemanticNode };

/**
 * The `try` whose Recovery Catch body or Guard holds `offset`, directly, not
 * in a function or Lambda inside it, with the `try`s around it in the same
 * body, innermost first. `holding` is every node holding `offset`, outermost
 * first.
 */
export const recoveryCatchIn = (
  holding: readonly SemanticNode[],
  offset: number,
): RecoveryCatch | undefined => {
  // Choice permission is lexical, reset by a function or a Lambda.
  const body = holding
    .filter(
      n => n.rule === 'Lambda' || n.rule === 'Function' || n.rule === 'Handler',
    )
    .at(-1);
  const tries = holding.filter(
    n => n.rule === 'Try' && (!body || n.span.start > body.span.start),
  );
  // The innermost Recovery Catch holding `offset`: a choice inside an
  // ordinary `try` within one is still that catch's.
  const recoveryOf = (t: SemanticNode, at: number) =>
    tryParts(t).catches.some(
      c => c.recovery && t.children[c.index]!.span.start <= at && at < c.end,
    );
  let i = tries.length - 1;
  while (i >= 0 && !recoveryOf(tries[i]!, offset)) {
    i--;
  }
  if (i < 0) {
    return undefined;
  }
  const tryNode = tries[i]!;
  // An outer try's offers are active only while it protects this one, and
  // a Recovery Catch's own failures never see the failure it is choosing
  // for (chapter 6), so the search stops at one.
  const around: SemanticNode[] = [];
  for (const outer of tries.slice(0, i).reverse()) {
    if (recoveryOf(outer, tryNode.span.start)) {
      break;
    }
    const block = tryParts(outer).protectedBlock;
    if (block && spanned(block, tryNode.span.start)) {
      around.push(outer);
    }
  }
  return { tryNode, around };
};

/** Gives a Library's unit root by name: a workspace or Standard Library. */
export type LibraryRoots = (library: string) => SemanticNode | undefined;

/**
 * The offers reachable through the functions and Handlers of a workspace,
 * worked out once for the Libraries `libraries` gives.
 */
export class OfferIndex {
  readonly #reach = new Map<string, Reach>();
  // The callees being worked out, each with the cycles its work ran into.
  readonly #active = new Map<string, Set<string>>();

  constructor(readonly libraries: LibraryRoots) {}

  /** What the function or Handler `name` of `root` can make for its callers. */
  ofDeclaration(
    root: SemanticNode,
    kind: 'function' | 'handler',
    name: string,
  ): Reach {
    return this.#target(root, { kind, name });
  }

  /**
   * What a Recovery Catch of `tryNode` may choose: what its protected Block
   * reaches, then its own offers, then those of `around`, the `try`s around
   * it in the same body, innermost first. Callers' offers can't be known.
   */
  forCatch(
    root: SemanticNode,
    tryNode: SemanticNode,
    around: readonly SemanticNode[] = [],
  ): Reach {
    return merge([
      this.hiddenBy(root, tryNode),
      ...around.map(node =>
        this.#combine(
          root,
          tryParts(node).offers.map(c => offerOf(c)),
        ),
      ),
    ]);
  }

  /** What `tryNode` protects: its Block's offers and calls, and its own offers. */
  hiddenBy(root: SemanticNode, tryNode: SemanticNode): Reach {
    const parts = tryParts(tryNode);
    return this.#combine(root, [
      ...(parts.protectedBlock ? itemsOf(parts.protectedBlock) : []),
      ...parts.offers.map(c => offerOf(c)),
    ]);
  }

  #target(home: SemanticNode, t: Target): Reach {
    // A callee is in the Library it is imported from, or beside its caller.
    const root = t.library === undefined ? home : this.libraries(t.library);
    if (!root) {
      return { complete: false, offers: [] };
    }
    const key = `${idOf(root)}\u0000${t.kind}\u0000${t.name}`;
    const cached = this.#reach.get(key);
    if (cached) {
      return cached;
    }
    if (this.#active.has(key)) {
      // A cycle adds nothing its first visit doesn't, but whatever was on
      // the way back to it is only partly worked out until that visit ends.
      for (const [k, hits] of this.#active) {
        if (k !== key) {
          hits.add(key);
        }
      }
      return { complete: true, offers: [] };
    }
    const items = unitOf(root).get(`${t.kind}\u0000${t.name}`);
    if (!items) {
      return { complete: false, offers: [] };
    }
    const hits = new Set<string>();
    this.#active.set(key, hits);
    const reach = this.#combine(root, items);
    this.#active.delete(key);
    hits.delete(key);
    if (hits.size === 0) {
      this.#reach.set(key, reach);
    }
    return reach;
  }

  #combine(root: SemanticNode, items: readonly Item[]): Reach {
    const reaches: Reach[] = [];
    let complete = true;
    // A callee that calls back here reaches these offers too; they are ours.
    const own = new Set(
      items.flatMap(i =>
        i.kind === 'offer' ? [`${i.name}/${i.params.length}`] : [],
      ),
    );
    for (const item of items) {
      if (item.kind === 'offer') {
        reaches.push({
          complete: true,
          offers: [
            { name: item.name, arity: item.params.length, params: item.params },
          ],
        });
      } else if (item.kind === 'dynamic') {
        complete = false;
      } else {
        const callee = this.#target(root, item.target);
        reaches.push({
          complete: callee.complete,
          offers: callee.offers
            .filter(o => !own.has(`${o.name}/${o.arity}`))
            .map(o => ({ ...o, via: item.label })),
        });
      }
    }
    const merged = merge(reaches);
    return { complete: complete && merged.complete, offers: merged.offers };
  }
}

const ids = new WeakMap<SemanticNode, number>();
let nextId = 0;
const idOf = (root: SemanticNode) => {
  let id = ids.get(root);
  if (id === undefined) {
    id = nextId++;
    ids.set(root, id);
  }
  return id;
};

/** Reaches joined in order, each Name and arity kept at its first place. */
const merge = (reaches: Reach[]): Reach => {
  const seen = new Set<string>();
  const offers: ReachedOffer[] = [];
  let complete = true;
  for (const r of reaches) {
    complete &&= r.complete;
    for (const o of r.offers) {
      const key = `${o.name}/${o.arity}`;
      if (!seen.has(key)) {
        seen.add(key);
        offers.push(o);
      }
    }
  }
  return { complete, offers };
};
