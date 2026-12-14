import { checkConstructs } from './constructs';
import { checkShapes } from './shapes';
import { checkDecisions } from './decisions';
import { declarationDocs } from './documentation';
import { checkControl, importClashMessage } from './control';
import { checkEffects, resolveHostCommands, type GrantDecls } from './effects';
import { checkSuspension } from './suspension';
import { builtins, diagnosticCodes, libraryExports } from './generated/syntax';
import { RESERVED, type Token } from './lexer';
import {
  parseSource,
  parseSourceForLoad,
  type ParseError,
  type ParseResult,
} from './parser';
import type {
  Binding,
  BindingKind,
  ExportKind,
  FunctionContract,
  LibraryExport,
  NameRole,
  SemanticElement,
  SemanticName,
  SemanticNode,
  SemanticScope,
  SemanticToken,
  SemanticTree,
  SourceSpan,
} from './semantic';
import { syntaxSelector, type SyntaxElement, type SyntaxNode } from './syntax';

export type DiagnosticCode = (typeof diagnosticCodes)[number];
export type Diagnostic = {
  code: DiagnosticCode;
  message: string;
  span: SourceSpan;
};
export type ExistingName = Pick<
  Binding,
  'kind' | 'contract' | 'importedFrom' | 'shape'
> & { handler?: ExistingName; maySuspend?: boolean };
export type CheckOptions = {
  /** Names in older code units when checking a Script extension. */
  existing?: Readonly<Record<string, ExistingName>>;
  /** Refuse every possible Suspension Point, for a Script loaded with `forbidSuspension` (ADR 0178). */
  forbidSuspension?: boolean;
  /** A Script's Grants, to check its Capability calls against; none checks none. */
  grants?: GrantDecls;
  /** Exports supplied by the Library loader; kind-only entries defer call-count checks. */
  libraries?: Readonly<Record<string, Readonly<Record<string, LibraryExport>>>>;
  /** Literal property names mapped to setter availability, by bound Object name. */
  objectProperties?: Readonly<
    Record<string, Readonly<Record<string, boolean>>>
  >;
  /** Well-known Host Object names bound at load. */
  objects?: readonly string[];
  /** Setter availability for an Owning Script's me. */
  ownerProperties?: Readonly<Record<string, boolean>>;
  /** The stdlib Libraries a `use` may name; absent means all seven. */
  stdlib?: ReadonlySet<string>;
  /** Whether the source is a Script (the default) or a Library. */
  unit?: 'script' | 'library';
};
export type SemanticResult = {
  diagnostics: readonly Diagnostic[];
  ok: boolean;
  tree: SemanticTree;
};
export type CheckResult =
  | (SemanticResult & { error: null })
  | {
      diagnostics: readonly Diagnostic[];
      error: ParseError;
      ok: false;
      tree: null;
    };

type Scope = {
  bindings: Map<string, Binding>;
  captures: Set<Binding>;
  id: number;
  kind: SemanticScope['kind'];
  parent: Scope | null;
};
type Site = {
  binary: SyntaxNode | null;
  binds: boolean;
  group: SyntaxNode | null;
  name: SemanticName;
  parameter: boolean;
  scope: Scope;
  token: Token;
};
const span = (token: Token): SourceSpan => ({
  start: token.pos,
  end: token.end,
  line: token.line,
  col: token.col,
});
const nodes = (node: SyntaxNode) =>
  node.children.filter((child): child is SyntaxNode => child.kind === 'node');
const tokens = (node: SyntaxNode) =>
  node.children.filter((child): child is Token => child.kind === 'token');
const isName = (token: Token) =>
  token.t === 'word' && token.v !== '_' && !RESERVED.has(token.v);
const isWordToken = (element: SyntaxElement | undefined, word: string) =>
  element?.kind === 'token' && element.t === 'word' && element.v === word;
/**
 * An Object Element Reference or Element Count (#1143): `element s of x`,
 * `the first element of x` or `the number of elements of x`.
 */
const isElementRead = (node: SyntaxNode): boolean => {
  const [first, second, third, fourth] = node.children;
  if (node.rule === 'Chunk') {
    return isWordToken(first, 'element') || isWordToken(first, 'elements');
  }
  return (
    node.rule === 'The' &&
    ((second?.kind === 'token' && isWordToken(third, 'element')) ||
      (second?.kind === 'node' &&
        second.rule === 'Key' &&
        tokens(second)
          .map(t => t.v)
          .join(' ') === 'number' &&
        isWordToken(fourth, 'elements')))
  );
};
/** `the elements of x` or `every element of x` (#1627). */
const isCollectionWalk = (node: SyntaxNode): boolean => {
  const [, second] = node.children;
  return (
    (node.rule === 'EveryHead' && isWordToken(second, 'element')) ||
    (node.rule === 'The' &&
      second?.kind === 'node' &&
      second.rule === 'Key' &&
      tokens(second)
        .map(t => t.v)
        .join(' ') === 'elements')
  );
};
/** The expression a Container is, past its wrappers and parentheses. */
const containerExpression = (container: SyntaxNode): SyntaxNode => {
  let node = container;
  for (;;) {
    const inner = nodes(node);
    if (
      node.rule === 'Chunk' ||
      node.rule === 'The' ||
      inner.length !== 1 ||
      tokens(node).some(t => t.v !== '(' && t.v !== ')')
    ) {
      return node;
    }
    node = inner[0]!;
  }
};
const bodyRules = new Set(['Handler', 'Function', 'Lambda']);
// Only these productions introduce or classify name sites.
const siteRules = new Set<SyntaxNode['rule']>([
  'Declaration',
  'Handler',
  'Function',
  'Use',
  'Name',
  'PatternPrimary',
  'Field',
  'Atom',
  'Primary',
  'Call',
  'FieldType',
  'SimpleStatement',
  'Send',
  'Wait',
  'AskTell',
  'TellBlock',
]);

// Error regions are opaque to semantic passes. A malformed operand makes its
// enclosing construct unusable, but a block retains its other statements.
const parsedSyntax = (root: SyntaxNode): SyntaxNode => {
  const ordered: SyntaxNode[] = [];
  const work = [root];
  let recovered = false;
  while (work.length) {
    const node = work.pop()!;
    ordered.push(node);
    if (node.rule !== 'Error') {
      for (const child of node.children) {
        if (child.kind === 'node') {
          work.push(child);
        }
      }
    } else {
      recovered = true;
    }
  }
  if (!recovered) {
    return root;
  }
  const parsed = new Map<SyntaxNode, SyntaxNode | null>();
  for (const node of ordered.reverse()) {
    if (node.rule === 'Error') {
      parsed.set(node, null);
      continue;
    }
    const children: SyntaxElement[] = [];
    let malformed = false;
    let changed = false;
    for (const child of node.children) {
      const result = child.kind === 'node' ? parsed.get(child)! : child;
      changed ||= result !== child;
      if (result) {
        children.push(result);
      } else {
        malformed = true;
      }
    }
    const container = ['Source', 'Block', 'Body'].includes(node.rule);
    parsed.set(
      node,
      malformed && !container ? null : changed ? { ...node, children } : node,
    );
  }
  return parsed.get(root) ?? { ...root, children: [] };
};

/**
 * Resolve bindings and check writes, named calls, constants and control flow.
 * On recovered syntax, omit malformed constructs and check retained code.
 */
export const checkSyntax = (
  syntax: SyntaxNode,
  options: CheckOptions = {},
): SemanticResult => checkParsed(parsedSyntax(syntax), options);

// `syntax` holds no Error node: a non-recovering parse never builds one.
const checkParsed = (
  syntax: SyntaxNode,
  options: CheckOptions,
): SemanticResult => {
  const scopes: Scope[] = [];
  const newScope = (kind: Scope['kind'], parent: Scope | null): Scope => {
    const scope: Scope = {
      id: scopes.length,
      kind,
      parent,
      bindings: new Map(),
      captures: new Set(),
    };
    scopes.push(scope);
    return scope;
  };
  const unit = newScope('unit', null);
  // One record per element carries traversal context, token bounds and the
  // semantic result. Keep it local: the same syntax can be checked again with
  // different imports, Grants or existing bindings.
  type Context = {
    binary: SyntaxNode | null;
    converted: SemanticElement | null;
    element: SyntaxElement;
    first: Token | undefined;
    group: SyntaxNode | null;
    last: Token | undefined;
    /** The next record whose element starts at the same position. */
    next: Context | undefined;
    parameter: boolean;
    parent: SyntaxNode | null;
    pattern: boolean;
    scope: Scope;
  };
  // Records are found by their element's start offset: a node shares it only
  // with the few elements it begins with, so a short chain beats a Map.
  const at = new Array<Context | undefined>(syntax.end + 1).fill(undefined);
  const startOf = (element: SyntaxElement) =>
    element.kind === 'node' ? element.start : element.pos;
  const context = {
    get(element: SyntaxElement | undefined): Context | undefined {
      if (!element) {
        return undefined;
      }
      let info = at[startOf(element)];
      while (info && info.element !== element) {
        info = info.next;
      }
      return info;
    },
  };
  const ordered: Context[] = [];
  const work: Context[] = [
    {
      element: syntax,
      scope: unit,
      group: null,
      binary: null,
      pattern: false,
      parameter: false,
      parent: null,
      first: undefined,
      last: undefined,
      converted: null,
      next: undefined,
    },
  ];
  while (work.length) {
    const current = work.pop()!;
    const { element } = current;
    let { scope, group, binary, pattern, parameter } = current;
    const parent = current.parent;
    if (element.kind === 'node') {
      if (bodyRules.has(element.rule)) {
        scope = newScope(
          element.rule === 'Handler'
            ? 'handler'
            : element.rule === 'Function'
              ? 'function'
              : 'lambda',
          scope,
        );
        group = null;
        binary = null;
        pattern = parameter = false;
      }
      if (element.rule === 'Pattern') {
        parameter =
          parent?.rule === 'Handler' || parent?.rule === 'Lambda' || parameter;
        group ??= parameter ? parent! : element;
        pattern = true;
      }
      if (element.rule === 'OfferParameter') {
        group = parent!;
      }
      if (element.rule === 'Parameter') {
        group = parent!;
        parameter = true;
      }
      if (element.rule === 'TextPattern') {
        group ??= element;
      }
      if (element.rule === 'BinaryPattern') {
        binary = element;
      }
      // Expressions in splices/defaults are values, not further pattern bindings.
      if (element.rule === 'Expression') {
        pattern = parameter = false;
        group = null;
      }
      for (let i = element.children.length - 1; i >= 0; i--) {
        work.push({
          element: element.children[i]!,
          scope,
          group,
          binary,
          pattern,
          parameter,
          parent: element,
          first: undefined,
          last: undefined,
          converted: null,
          next: undefined,
        });
      }
    }
    ordered.push(current);
    current.scope = scope;
    current.group = group;
    current.binary = binary;
    current.pattern = pattern;
    current.parameter = parameter;
    const start = startOf(element);
    current.next = at[start];
    at[start] = current;
  }
  // Walking the preorder backwards reaches a node just after its children,
  // which are then on top of `done`, the first child uppermost.
  const done: Context[] = [];
  // Cache token bounds bottom-up; no recursive walk or repeated subtree scans.
  // Build the semantic nodes in the same walk. A token's slot is filled once
  // every site is marked, since a site turns it into a Name.
  const slots: SemanticElement[][] = [];
  const slotTokens: Token[] = [];
  const slotIndexes: number[] = [];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const info = ordered[i]!;
    const { element } = info;
    if (element.kind === 'token') {
      if (element.t !== 'nl' && element.t !== 'eof') {
        info.first = info.last = element;
      }
    } else {
      const children: SemanticElement[] = [];
      for (let n = element.children.length; n > 0; n--) {
        const child = done.pop()!;
        info.first ??= child.first;
        if (child.last) {
          info.last = child.last;
        }
        const converted = child.element;
        if (converted.kind === 'token') {
          if (converted.t !== 'error' && child.first) {
            slots.push(children);
            slotTokens.push(converted);
            slotIndexes.push(children.length);
            children.push(null!);
          }
        } else if (child.converted) {
          children.push(child.converted);
        }
      }
      const { first: start, last: end } = info;
      if (start || element === syntax) {
        info.converted = {
          kind: 'node',
          rule: element.rule,
          scope: info.scope.id,
          children,
          span: start
            ? {
                start: start.pos,
                end: end!.end,
                line: start.line,
                col: start.col,
              }
            : { start: element.start, end: element.end, line: 1, col: 1 },
        };
      }
    }
    done.push(info);
  }
  const sites = new Map<Token, Site>();
  // A `wait from`'s or `when from`'s bare sender Names, which a Library may not use (ADR 0113, ADR 0190).
  const eventScripts = new Set<Token>();
  const bareScriptName = (
    node: SyntaxElement | undefined,
  ): Token | undefined => {
    let base = node;
    while (
      base?.kind === 'node' &&
      nodes(base).length === 1 &&
      tokens(base).length === 0
    ) {
      base = nodes(base)[0]!;
    }
    const name = base?.kind === 'node' ? context.get(base)?.first : undefined;
    return base?.kind === 'node' &&
      base.rule === 'Primary' &&
      name &&
      isName(name) &&
      !nodes(base).length
      ? name
      : undefined;
  };
  const mark = (
    token: Token,
    role: NameRole,
    binds = false,
    at: SyntaxElement = token,
  ): Site => {
    const info = context.get(at)!;
    const site: Site = {
      name: {
        kind: 'name',
        text: token.v,
        role,
        span: span(token),
        binding: null,
      },
      token,
      scope: info.scope,
      group: info.group,
      binary: info.binary,
      parameter: info.parameter,
      binds,
    };
    sites.set(token, site);
    return site;
  };
  const diagnostics: Diagnostic[] = [];
  const reported = new Set<string>();
  const report = (
    code: DiagnosticCode,
    token: Token,
    message = `${code}: ${token.v}`,
  ) => {
    const key = `${code}:${token.pos}`;
    if (!reported.has(key)) {
      reported.add(key);
      diagnostics.push({ code, span: span(token), message });
    }
  };
  let nextBinding = 0;
  const makeBinding = (
    name: string,
    kind: BindingKind,
    scope: Scope,
    token: Token | null,
  ): Binding => ({
    id: nextBinding++,
    name,
    kind,
    scope: scope.id,
    span: token ? span(token) : null,
    initial:
      kind === 'local'
        ? 'nothing'
        : kind === 'parameter'
          ? 'parameter'
          : 'declaration',
  });
  const native = new Map<string, Binding>();
  for (const builtin of builtins) {
    const binding = makeBinding(
      builtin.name,
      builtin.kind === 'function' ? 'builtin function' : 'builtin constant',
      unit,
      null,
    );
    if ('contract' in builtin) {
      binding.contract = builtin.contract;
    }
    native.set(builtin.name, binding);
  }
  // Message names and value names have separate lookup paths (chapter 4).
  const handlers = new Map<string, Binding>();
  for (const [name, previous] of Object.entries(options.existing ?? {})) {
    unit.bindings.set(name, {
      ...makeBinding(name, previous.kind, unit, null),
      contract: previous.contract,
      importedFrom: previous.importedFrom,
      ...(previous.shape ? { shape: true } : {}),
    });
    const handler = previous.kind === 'handler' ? previous : previous.handler;
    if (handler) {
      handlers.set(
        name,
        previous.kind === 'handler'
          ? unit.bindings.get(name)!
          : {
              ...makeBinding(name, 'handler', unit, null),
              contract: handler.contract,
              importedFrom: handler.importedFrom,
            },
      );
    }
  }
  for (const name of options.objects ?? []) {
    unit.bindings.set(name, makeBinding(name, 'object', unit, null));
  }
  for (const scope of scopes.slice(1)) {
    scope.bindings.set('it', makeBinding('it', 'local', scope, null));
  }

  const declarationSites: {
    contract?: FunctionContract;
    importedFrom?: Binding['importedFrom'];
    kind: BindingKind;
    shape?: boolean;
    site: Site;
  }[] = [];
  const declaration = (
    token: Token,
    kind: BindingKind,
    importedFrom?: Binding['importedFrom'],
    contract?: FunctionContract,
    shape?: boolean,
  ) => {
    const site = mark(token, importedFrom ? 'import' : 'declaration');
    site.scope = unit;
    declarationSites.push({ site, kind, importedFrom, contract, shape });
  };
  const importInfo = (
    library: string,
    name: string,
  ):
    | { contract?: FunctionContract; kind: ExportKind; shape?: boolean }
    | undefined => {
    const supplied =
      options.libraries && Object.hasOwn(options.libraries, library)
        ? options.libraries[library]
        : undefined;
    if (supplied) {
      const entry = Object.hasOwn(supplied, name) ? supplied[name] : undefined;
      return typeof entry === 'string' ? { kind: entry } : entry;
    }
    return libraryExports.find(
      entry =>
        entry.library === library &&
        entry.name === name &&
        (options.stdlib?.has(library) ?? true),
    );
  };

  for (const { element } of ordered) {
    if (element.kind !== 'node' || !siteRules.has(element.rule)) {
      continue;
    }
    let tokenList: Token[] | undefined;
    let nodeList: SyntaxNode[] | undefined;
    const ts = () => (tokenList ??= tokens(element));
    const ns = () => (nodeList ??= nodes(element));
    const head = context.get(element)?.first;
    if (!head) {
      continue;
    }
    switch (element.rule) {
      case 'Declaration': {
        if (head.v === 'constant' || head.v === 'script') {
          const name = context.get(
            ns().find(node => node.rule === 'Name')!,
          )?.first;
          if (name) {
            declaration(
              name,
              head.v === 'constant' ? 'constant' : 'script variable',
            );
          }
        } else if (head.v === 'shape') {
          // A named Shape is a Constant holding its Shape data (ADR 0168).
          const name = context.get(
            ns().find(node => node.rule === 'Name')!,
          )?.first;
          if (name) {
            declaration(name, 'constant', undefined, undefined, true);
          }
        }
        break;
      }
      case 'Handler':
      case 'Function': {
        const name = context.get(
          ns().find(
            node =>
              node.rule ===
              (element.rule === 'Handler' ? 'MessageName' : 'Name'),
          )!,
        )?.first;
        if (name) {
          const parameters = ns().filter(node => node.rule === 'Parameter');
          declaration(
            name,
            element.rule === 'Handler' ? 'handler' : 'function',
            undefined,
            element.rule === 'Function'
              ? {
                  required: parameters.filter(
                    parameter =>
                      !nodes(parameter).some(
                        node => node.rule === 'Expression',
                      ),
                  ).length,
                  total: parameters.length,
                }
              : undefined,
          );
          if (element.rule === 'Handler') {
            sites.get(name)!.name.text = syntaxSelector(element, name.v);
          }
        }
        if (element.rule === 'Handler') {
          const during = ts().findIndex(t => t.v === 'during');
          if (during >= 0 && ts()[during + 1]) {
            mark(ts()[during + 1]!, 'binding', true);
          }
        }
        break;
      }
      case 'Use': {
        const from = element.children.findIndex(
          child => child.kind === 'token' && child.v === 'from',
        );
        const items = element.children
          .slice(0, from)
          .filter(
            (child): child is SyntaxNode =>
              child.kind === 'node' && child.rule === 'UseItem',
          );
        const after = element.children
          .slice(from + 1)
          .filter((child): child is SyntaxNode => child.kind === 'node');
        const library = context.get(after[0]!)!.first!;
        mark(library, 'library');
        const knownLibrary =
          (options.libraries && Object.hasOwn(options.libraries, library.v)) ||
          (libraryExports.some(entry => entry.library === library.v) &&
            (options.stdlib?.has(library.v) ?? true));
        for (const item of items) {
          const itemNames = item.children.filter(
            (child): child is SyntaxNode => child.kind === 'node',
          );
          const name = context.get(itemNames[0]!)!.first!;
          const rename = itemNames[1]
            ? context.get(itemNames[1])?.first
            : undefined;
          if (rename) {
            mark(name, 'import');
          }
          const info = importInfo(library.v, name.v);
          if (info) {
            declaration(
              rename ?? name,
              info.kind,
              { library: library.v, name: name.v },
              info.contract,
              info.shape,
            );
          } else {
            mark(rename ?? name, 'import');
            report('unknown import', knownLibrary ? name : library);
          }
        }
        break;
      }
      case 'Name': {
        if (sites.has(head)) {
          break;
        }
        const parent = context.get(element)!.parent!;
        const prefix = parent.children.find(
          (child): child is Token => child.kind === 'token',
        );
        if (parent.rule === 'OfferClause' || parent.rule === 'ChooseOffer') {
          mark(head, 'offer');
        } else if (parent.rule === 'MessageName') {
          mark(head, 'message').name.text = syntaxSelector(
            context.get(parent)!.parent!,
            head.v,
          );
        } else if (
          parent.rule === 'Parameter' ||
          parent.rule === 'OfferParameter' ||
          parent.rule === 'Counting' ||
          parent.rule === 'Collecting'
        ) {
          mark(head, 'binding', true);
        } else if (
          parent.rule === 'Pattern' ||
          parent.rule === 'PatternPrimary'
        ) {
          mark(
            head,
            prefix?.v === '^' ? 'value' : 'binding',
            prefix?.v !== '^',
          );
        } else if (
          parent.rule === 'FieldType' ||
          parent.rule === 'Primary' ||
          // A map literal's shorthand `{name}` reads `name` (ADR 0189).
          parent.rule === 'Map'
        ) {
          mark(head, 'value');
        }
        break;
      }
      case 'PatternPrimary': {
        if (isName(head) && !ns().length) {
          mark(head, 'binding', true);
        }
        for (let index = 1; index < ts().length; index++) {
          if (ts()[index - 1]!.v === '...' && isName(ts()[index]!)) {
            mark(ts()[index]!, 'binding', true);
          }
        }
        break;
      }
      case 'Field': {
        if (ts()[1]?.v === ':' && isName(head)) {
          mark(head, 'binding', true);
        }
        if (head.v === '...') {
          const rest = ts().find(isName);
          if (rest) {
            mark(rest, 'binding', true);
          }
        }
        break;
      }
      case 'Atom': {
        if (ts()[1]?.v === ':') {
          mark(
            head,
            'capture',
            context.get(element)?.pattern ||
              context.get(element)?.parent?.rule === 'Replace',
          );
        }
        break;
      }
      case 'Primary': {
        if (
          !sites.has(head) &&
          isName(head) &&
          ts()[0] === head &&
          !ns().length
        ) {
          mark(head, context.get(element)?.binary ? 'binary size' : 'value');
        }
        if (head.t === 'word' && head.v === 'it') {
          mark(head, 'value');
        }
        break;
      }
      case 'Call':
        mark(head, 'call');
        break;
      case 'FieldType': {
        if (['byte', 'bytes', 'bit', 'bits'].includes(ts()[1]?.v ?? '')) {
          if (isName(head)) {
            mark(head, 'binary size');
          }
        }
        break;
      }
      case 'SimpleStatement': {
        if (ts()[0] === head && isName(head) && head.v !== 'next') {
          mark(head, 'command').name.text = syntaxSelector(element, head.v);
        }
        break;
      }
      case 'Send': {
        // A bare receiver may name a Script of the Group, even a later one.
        const to = element.children.findIndex(
          child => child.kind === 'token' && child.v === 'to',
        );
        const name =
          to >= 0 ? bareScriptName(element.children[to + 1]) : undefined;
        if (name) {
          mark(name, 'receiver');
        }
        break;
      }
      case 'Wait': {
        // A bare `from` sender on `wait from` or `when from` may name a Script
        // of the Group, even a later one (ADR 0113, ADR 0190).
        for (let i = 0; i < element.children.length; i++) {
          const child = element.children[i]!;
          if (child.kind !== 'token' || child.v !== 'from') {
            continue;
          }
          const name = bareScriptName(element.children[i + 1]);
          if (name) {
            mark(name, 'receiver');
            eventScripts.add(name);
          }
        }
        break;
      }
      case 'AskTell':
      case 'TellBlock': {
        // A bare Grant name is checked against Grants by the later effect pass.
        const target = ns().find(node => node.rule === 'Expression');
        if (target) {
          let base = target;
          while (nodes(base).length === 1 && tokens(base).length === 0) {
            base = nodes(base)[0]!;
          }
          const grant = context.get(base)?.first;
          if (
            base.rule === 'Primary' &&
            grant &&
            isName(grant) &&
            !nodes(base).length
          ) {
            mark(grant, 'grant');
          }
        }
        break;
      }
    }
  }
  // A Replace expression/statement binds the captures written in its first operand.
  for (const { element } of ordered) {
    if (element.kind !== 'node' || element.rule !== 'Replace') {
      continue;
    }
    const operand = nodes(element)[0];
    if (!operand) {
      continue;
    }
    const pending: SyntaxElement[] = [operand];
    while (pending.length) {
      const child = pending.pop()!;
      if (child.kind === 'node') {
        // The only expression embedded in an Atom is a pattern splice.
        if (child.rule !== 'Atom' || tokens(child)[0]?.v !== '${') {
          pending.push(...child.children);
        }
      } else {
        const site = sites.get(child);
        if (site?.name.role === 'capture') {
          site.binds = true;
        }
      }
    }
  }
  // Follow a Container to its Name; implicit set roots remain value reads.
  // `the target` has no child nodes, so the walk stops without marking a write.
  const containers: { node: SyntaxNode; root: Site }[] = [];
  for (const { element } of ordered) {
    // A Result Target writes its Name as `put it into` does (ADR 0112).
    if (element.kind === 'node' && element.rule === 'ResultTarget') {
      const name = nodes(element).find(node => node.rule === 'Name');
      const root = name && context.get(name)?.first;
      if (root) {
        containers.push({ node: element, root: mark(root, 'write', true) });
      }
      continue;
    }
    if (element.kind !== 'node' || element.rule !== 'Container') {
      continue;
    }
    let base: SyntaxNode = element;
    for (;;) {
      const children = nodes(base);
      if (base.rule === 'Primary' && !children.length) {
        const root = context.get(base)!.first!;
        if (root.v === 'me' || root.v === 'it') {
          break;
        }
        containers.push({ node: element, root: mark(root, 'write', true) });
        break;
      }
      const next =
        base.rule === 'The' || base.rule === 'Chunk'
          ? children.at(-1)
          : children[0];
      if (!next) {
        break;
      }
      base = next;
    }
  }
  const clash = (
    site: Site,
    binding: Binding,
    importedFrom?: { library: string; name: string },
  ) => {
    // Imports always report their local name in the use line, regardless of order.
    const imported =
      site.name.role === 'import'
        ? site
        : binding.importedFrom && binding.span
          ? sites.get(firstTokenAt.get(binding.span.start)!)
          : undefined;
    const ref =
      site.name.role === 'import' ? importedFrom : binding.importedFrom;
    const previous = binding.span;
    const target =
      imported?.token ??
      (previous && previous.start > site.token.pos
        ? firstTokenAt.get(previous.start)!
        : site.token);
    report(
      'name clash',
      target,
      imported && ref ? importClashMessage(target.v, ref) : undefined,
    );
  };
  // Only a name clash needs it, so build it on first use.
  let firstTokens: Map<number, Token> | undefined;
  const firstTokenAt = {
    get: (pos: number) =>
      (firstTokens ??= new Map(
        ordered
          .map(info => info.element)
          .filter((element): element is Token => element.kind === 'token')
          .map(token => [token.pos, token]),
      )).get(pos),
  };
  for (const {
    site,
    kind,
    importedFrom,
    contract,
    shape,
  } of declarationSites) {
    const old = unit.bindings.get(site.name.text);
    const handler = handlers.get(site.name.text);
    const canShare = (previous: Binding) =>
      !previous.importedFrom &&
      !importedFrom &&
      ((kind === 'handler' &&
        ['handler', 'script variable', 'constant'].includes(previous.kind)) ||
        (previous.kind === 'handler' &&
          ['script variable', 'constant'].includes(kind)));
    const conflict = [old, handler].find(
      previous => previous && !canShare(previous),
    );
    if (conflict) {
      clash(site, conflict, importedFrom);
    }
    const previous = kind === 'handler' ? handler : old;
    const binding =
      (previous?.kind === kind ? previous : undefined) ??
      makeBinding(site.name.text, kind, unit, site.token);
    if (importedFrom && !previous) {
      binding.importedFrom = importedFrom;
    }
    if (contract && !previous) {
      binding.contract = contract;
    }
    if (shape && !previous) {
      binding.shape = true;
    }
    if (kind === 'handler') {
      handlers.set(site.name.text, binding);
    }
    if (kind !== 'handler' || !old || old.kind === 'handler') {
      unit.bindings.set(site.name.text, binding);
    }
    site.name.binding = binding;
  }
  const duplicates = new Map<SyntaxNode, Set<string>>();
  const bindingSites = [...sites.values()]
    .filter(site => site.binds || site.name.role === 'capture')
    .sort((a, b) => a.token.pos - b.token.pos);
  for (const site of bindingSites) {
    if (site.group) {
      const seen = duplicates.get(site.group) ?? new Set<string>();
      if (seen.has(site.name.text)) {
        report('duplicate name', site.token);
      }
      seen.add(site.name.text);
      duplicates.set(site.group, seen);
    }
  }
  // Explicit bindings introduce Lambda locals. Collect them before write roots,
  // and finish each enclosing scope before deciding what a Lambda captures.
  const localSites = bindingSites
    .filter(site => site.binds)
    .sort(
      (a, b) =>
        a.scope.id - b.scope.id ||
        Number(a.name.role === 'write') - Number(b.name.role === 'write') ||
        a.token.pos - b.token.pos,
    );
  for (const site of localSites) {
    const global = unit.bindings.get(site.name.text);
    if (
      global &&
      (global.kind !== 'handler' || global.importedFrom) &&
      (site.name.role !== 'write' ||
        global.kind === 'function' ||
        (global.importedFrom && global.kind !== 'constant'))
    ) {
      clash(site, global);
    }
    if (
      site.name.role === 'write' &&
      global &&
      global.kind !== 'function' &&
      global.kind !== 'handler' &&
      (!global.importedFrom || global.kind === 'constant')
    ) {
      site.name.binding = global;
      continue;
    }
    let binding = site.scope.bindings.get(site.name.text);
    if (
      !binding &&
      site.name.role === 'write' &&
      site.scope.kind === 'lambda'
    ) {
      for (
        let scope = site.scope.parent;
        scope && scope !== unit;
        scope = scope.parent
      ) {
        binding = scope.bindings.get(site.name.text);
        if (binding) {
          break;
        }
      }
    }
    if (!binding) {
      binding = makeBinding(
        site.name.text,
        site.parameter ? 'parameter' : 'local',
        site.scope,
        site.token,
      );
      site.scope.bindings.set(site.name.text, binding);
    }
    if (
      binding.kind === 'local' &&
      binding.scope === site.scope.id &&
      binding.span &&
      site.token.pos < binding.span.start
    ) {
      binding.span = span(site.token);
    }
    site.name.binding = binding;
  }
  // Counting and collecting own writes to their targets within their body.
  // Compare resolved bindings so a Lambda's own local with the same spelling
  // may shadow them.
  const loopBodies = new Map<SyntaxNode, Site[]>();
  const loopPatterns = new Map<SyntaxNode, Site[]>();
  for (const { element } of ordered) {
    if (element.kind !== 'node' || element.rule !== 'Repeat') {
      continue;
    }
    const targetOf = (rule: 'Counting' | 'Collecting') => {
      const clause = nodes(element).find(node => node.rule === rule);
      const targetNode =
        clause && nodes(clause).find(node => node.rule === 'Name');
      return targetNode && sites.get(context.get(targetNode)!.first!);
    };
    const countTarget = targetOf('Counting');
    const collectTarget = targetOf('Collecting');
    if (
      countTarget &&
      collectTarget &&
      countTarget.name.text === collectTarget.name.text
    ) {
      report('name clash', collectTarget.token);
    }
    const targets = [countTarget, collectTarget].filter((t): t is Site => !!t);
    if (!targets.length) {
      continue;
    }
    const body = nodes(element).find(node => node.rule === 'Block');
    const pattern = nodes(element).find(node => node.rule === 'Pattern');
    if (body) {
      loopBodies.set(body, targets);
    }
    if (pattern) {
      loopPatterns.set(pattern, targets);
    }
  }
  if (loopBodies.size || loopPatterns.size) {
    for (const site of bindingSites) {
      if (!site.binds) {
        continue;
      }
      for (
        let parent = context.get(site.token)?.parent;
        parent;
        parent = context.get(parent)?.parent
      ) {
        const patternTargets = loopPatterns.get(parent);
        if (patternTargets) {
          for (const target of patternTargets) {
            if (site.name.text === target.name.text) {
              report('name clash', target.token);
            }
          }
        }
        const bodyTargets = loopBodies.get(parent);
        if (bodyTargets) {
          for (const target of bodyTargets) {
            if (site.name.binding === target.name.binding) {
              report("can't write", site.token);
            }
          }
        }
      }
    }
  }
  // Only a Whose Clause condition's first token is a Whose Key, so a later
  // unknown name there is probably a key spelt without `it's` (ADR 0074).
  const inWhoseCondition = (token: Token) => {
    for (
      let node = context.get(token)?.parent;
      node;
      node = context.get(node)?.parent
    ) {
      if (
        node.rule === 'Expression' &&
        context.get(node)?.parent?.rule === 'Whose'
      ) {
        return true;
      }
    }
    return false;
  };
  const lookup = (site: Site): Binding | undefined => {
    // Defaults are visited in the function scope for parameter checks, but
    // the body's implicit `it` does not exist there. A Lambda has its own `it`.
    if (site.name.text === 'it' && site.scope.kind === 'function') {
      for (
        let node = context.get(site.token)?.parent;
        node && node.rule !== 'Function';
        node = context.get(node)?.parent
      ) {
        if (node.rule === 'Parameter') {
          return undefined;
        }
      }
    }
    for (let scope: Scope | null = site.scope; scope; scope = scope.parent) {
      const binding = scope.bindings.get(site.name.text);
      if (binding) {
        return binding;
      }
    }
    return native.get(site.name.text);
  };
  const binaryBindings = new Map<SyntaxNode, Map<string, Site[]>>();
  for (const site of bindingSites) {
    if (!site.binds || !site.binary) {
      continue;
    }
    const fields = binaryBindings.get(site.binary) ?? new Map<string, Site[]>();
    const matches = fields.get(site.name.text) ?? [];
    matches.push(site);
    fields.set(site.name.text, matches);
    binaryBindings.set(site.binary, fields);
  }
  const receivers = new Map<string, Binding>();
  for (const site of sites.values()) {
    if (
      site.name.binding ||
      !['value', 'call', 'binary size', 'command', 'receiver'].includes(
        site.name.role,
      )
    ) {
      continue;
    }
    if (site.name.role === 'receiver') {
      // Otherwise unbound, it names a Script, looked up when sent (chapter 5).
      const bound = lookup(site);
      if (
        !bound &&
        options.unit === 'library' &&
        eventScripts.has(site.token)
      ) {
        report('not in a library', site.token);
      }
      site.name.binding =
        bound ??
        receivers.get(site.name.text) ??
        receivers
          .set(
            site.name.text,
            makeBinding(site.name.text, 'object', unit, null),
          )
          .get(site.name.text)!;
      continue;
    }
    if (site.name.role === 'command') {
      const binding = handlers.get(site.name.text);
      if (binding?.kind === 'handler') {
        site.name.binding = binding;
      }
      // Without a Handler it may be a Host Command (resolveHostCommands),
      // or else it continues up the Message Path at run time.
      continue;
    }
    const binding = lookup(site);
    if (site.name.role === 'binary size') {
      // A bare size can only name a field already bound in this Binary Pattern.
      const earlier = (
        site.binary
          ? binaryBindings.get(site.binary)?.get(site.name.text)
          : undefined
      )?.find(
        candidate =>
          (context.get(candidate.token)?.parent?.end ?? candidate.token.end) <=
          site.token.pos,
      );
      site.name.binding = earlier?.name.binding ?? null;
      if (!site.name.binding) {
        report('unknown name', site.token);
      }
    } else if (!binding) {
      report(
        'unknown name',
        site.token,
        inWhoseCondition(site.token)
          ? `unknown name: ${site.token.v}; only a Whose condition's first name is a key, so write \`it's ${site.token.v}\``
          : undefined,
      );
    } else {
      site.name.binding = binding;
      if (
        site.name.role === 'value' &&
        (binding.kind === 'handler' || binding.kind === 'builtin function')
      ) {
        report('not a value', site.token);
      }
    }
  }
  const firstCapture = new Map<Scope, Token>();
  for (const site of [...sites.values()].sort(
    (a, b) => a.token.pos - b.token.pos,
  )) {
    const binding = site.name.binding;
    if (binding?.kind !== 'local' && binding?.kind !== 'parameter') {
      continue;
    }
    for (
      let scope: Scope | null = site.scope;
      scope && scope.id !== binding.scope;
      scope = scope.parent
    ) {
      if (scope.kind === 'lambda') {
        scope.captures.add(binding);
        if (!firstCapture.has(scope)) {
          firstCapture.set(scope, site.token);
        }
      }
    }
  }

  for (const { element } of ordered) {
    if (
      element.kind === 'node' &&
      element.rule === 'Container' &&
      context.get(context.get(element)!.parent!)?.first?.v === 'set' &&
      isElementRead(containerExpression(element))
    ) {
      report(
        'not a property',
        context.get(context.get(element)!.parent!)!.first!,
      );
    }
  }
  for (const { node, root } of containers) {
    const binding = root.name.binding;
    if (
      binding?.kind === 'constant' ||
      (binding && root.scope.captures.has(binding))
    ) {
      report("can't write", root.token);
    }
    const statement = context.get(node)?.parent;
    const head = statement && context.get(statement)?.first;
    if (
      head?.v === 'set' &&
      context.get(node)?.first === root.token &&
      context.get(node)?.last === root.token
    ) {
      report('not a property', head);
    }
  }

  const inKind = (token: SyntaxElement) => {
    for (let n = context.get(token)?.parent; n; n = context.get(n)?.parent) {
      if (n.rule === 'Kind') {
        return true;
      }
      if (n.rule === 'Expression') {
        return false;
      }
    }
    return false;
  };

  const checkConstant = (expression: SyntaxNode, before: number) => {
    const pending: SyntaxElement[] = [expression];
    while (pending.length) {
      const element = pending.pop()!;
      if (element.kind === 'node') {
        // Creation reads captures now; the Lambda body only runs when called.
        if (element.rule === 'Lambda') {
          const capture = firstCapture.get(context.get(element)!.scope!);
          if (capture) {
            report('not constant', capture);
            return;
          }
          continue;
        }
        if (isElementRead(element) || isCollectionWalk(element)) {
          report('not constant', context.get(element)!.first!);
          return;
        }
        if (element.rule === 'The' && !nodes(element).length) {
          report('not constant', context.get(element)!.first!);
          return;
        }
        if (element.rule === 'CallArgs') {
          report('not constant', context.get(element)!.first!);
          return;
        }
        pending.push(...[...element.children].reverse());
        continue;
      }
      const site = sites.get(element);
      if (
        context.get(element)?.parent?.rule === 'Primary' &&
        element.t === 'word' &&
        (element.v === 'me' || element.v === 'it')
      ) {
        report('not constant', element);
        return;
      }
      // `is a S` reads the named Shape S, so S is a Constant used here and
      // must be declared above, as `conforms(x, S)` requires (ADR 0203).
      if (element.t === 'word' && inKind(element)) {
        const named = unit.bindings.get(element.v);
        if (
          named?.shape &&
          !named.importedFrom &&
          named.span &&
          named.span.start >= before
        ) {
          report('not constant', element);
          return;
        }
      }
      if (!site || !['value', 'call', 'binary size'].includes(site.name.role)) {
        continue;
      }
      const binding = site.name.binding;
      const allowed =
        site.name.role === 'call'
          ? // `random` draws from the Group, so it has an effect.
            binding?.kind === 'builtin function' && binding.name !== 'random'
          : binding?.kind === 'builtin constant' ||
            (binding?.kind === 'constant' &&
              (binding.span === null
                ? Object.hasOwn(options.existing ?? {}, binding.name)
                : binding.span.start < before));
      if (!allowed) {
        report('not constant', element);
        return;
      }
    }
  };
  for (const { element } of ordered) {
    if (
      element.kind !== 'node' ||
      (element.rule !== 'Call' &&
        element.rule !== 'Function' &&
        element.rule !== 'Declaration')
    ) {
      continue;
    }
    const head = context.get(element)?.first;
    if (!head) {
      continue;
    }
    const children = nodes(element);
    if (element.rule === 'Call') {
      const binding = sites.get(head)?.name.binding;
      const contract =
        binding?.kind === 'function' || binding?.kind === 'builtin function'
          ? binding.contract
          : undefined;
      const args = children.find(child => child.rule === 'ExpressionList');
      const count = args ? nodes(args).length : 0;
      if (
        contract &&
        (count < contract.required ||
          (count > contract.total && !contract.variadic))
      ) {
        report('wrong argument count', head);
      }
    } else if (element.rule === 'Function') {
      let defaultSeen = false;
      for (const parameter of children.filter(
        child => child.rule === 'Parameter',
      )) {
        const expression = nodes(parameter).find(
          child => child.rule === 'Expression',
        );
        if (expression) {
          defaultSeen = true;
          checkConstant(expression, head.pos);
        } else if (defaultSeen) {
          report('default order', context.get(parameter)!.first!);
        }
      }
    } else if (
      element.rule === 'Declaration' &&
      (head.v === 'constant' || head.v === 'script')
    ) {
      const expression = children.find(child => child.rule === 'Expression');
      if (expression) {
        checkConstant(expression, head.pos);
      }
    }
  }
  for (let i = 0; i < slots.length; i++) {
    const children = slots[i]!;
    const token = slotTokens[i]!;
    children[slotIndexes[i]!] = sites.get(token)?.name ?? {
      kind: 'token',
      type: token.t as SemanticToken['type'],
      text: token.v,
      raw: token.raw,
      span: span(token),
    };
  }
  const root = ordered[0]!.converted as SemanticNode;
  const reportAt = (
    code: DiagnosticCode,
    at: SemanticName | SemanticToken,
    message?: string,
  ) =>
    diagnostics.push({
      code,
      span: at.span,
      message: message ?? `${code}: ${at.text}`,
    });
  checkControl(
    root,
    options.unit ?? 'script',
    reportAt,
    options.objectProperties,
    options.ownerProperties,
  );
  const unitBinding = (name: string) => unit.bindings.get(name);
  checkConstructs(root, reportAt, name => unitBinding(name)?.shape === true);
  checkShapes(root, unitBinding, reportAt);
  const commands = options.grants
    ? resolveHostCommands(root, options.grants, reportAt)
    : [];
  if (options.grants) {
    checkEffects(root, options.grants, reportAt);
  }
  const importedSuspension = (binding: Binding) => {
    const from = binding.importedFrom!;
    const exp = options.libraries?.[from.library]?.[from.name];
    const existing = options.existing?.[binding.name];
    return (
      (binding.kind === 'handler' && existing?.handler
        ? existing.handler
        : existing
      )?.maySuspend === true ||
      (typeof exp === 'object' && exp.maySuspend === true)
    );
  };
  const may = checkSuspension(
    root,
    importedSuspension,
    reportAt,
    options.forbidSuspension === true,
  );
  checkDecisions(
    root,
    binding =>
      binding.importedFrom
        ? importedSuspension(binding)
        : (may.get(binding.name) ?? false),
    reportAt,
  );
  diagnostics.sort(
    (a, b) =>
      a.span.start - b.span.start ||
      diagnosticCodes.indexOf(a.code) - diagnosticCodes.indexOf(b.code),
  );
  return {
    ok: diagnostics.length === 0,
    diagnostics,
    tree: {
      ...(commands.length ? { commands } : {}),
      docs: [...declarationDocs(syntax).values()],
      maySuspend: [...may].filter(([, m]) => m).map(([name]) => name),
      root,
      scopes: scopes.map(scope => ({
        id: scope.id,
        kind: scope.kind,
        parent: scope.parent?.id ?? null,
        bindings: [
          ...new Set([
            ...scope.bindings.values(),
            ...(scope === unit ? handlers.values() : []),
          ]),
        ].sort((a, b) => (a.span?.start ?? -1) - (b.span?.start ?? -1)),
        captures: [...scope.captures],
      })),
    },
  };
};

const checkParsedSource = (
  parsed: ParseResult,
  options: CheckOptions,
): CheckResult =>
  parsed.error
    ? { error: parsed.error, tree: null, ok: false, diagnostics: [] }
    : { error: null, ...checkParsed(parsed.tree, options) };

export const checkSource = (
  source: string,
  options: CheckOptions = {},
): CheckResult => checkParsedSource(parseSource(source), options);

/** Internal compilation path; public semantic trees retain all productions. */
export const checkSourceForLoad = (
  source: string,
  options: CheckOptions = {},
): CheckResult => checkParsedSource(parseSourceForLoad(source), options);
