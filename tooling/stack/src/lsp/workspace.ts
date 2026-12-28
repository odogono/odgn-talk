import {
  checkSyntax,
  loadScript,
  lowerTree,
  parseSourceRecovering,
  stdlibSources,
  syntaxSelector,
  type SyntaxElement,
  type Token,
  UnitLoadError,
  type Binding,
  type SemanticElement,
  type SemanticName,
  type SemanticNode,
  type SemanticResult,
  type SyntaxNode,
  type CompiledScript,
} from '@northtalk/ts';
import { settleLibraryExports, type LibraryExports } from '../library-exports';
import { lintSyntax, type Lint } from '../lint';
import type { LibraryRoots } from '../offers';
import { addSendLints } from './interface';
import { addLibraryLints } from './offers';
import { grantDeclarations, type HostManifest } from './manifest';
import {
  analyzeCompactSource,
  compactDiagnosticsToLsp,
  isCompactDocument,
  mapGeneratedToLspRange,
  type CompactAnalysis,
} from './compact';
import { rangeAt, type LspDiagnostic } from './protocol';

/**
 * A load error's message with the error it carries: its code, its `path` in
 * Path Literal form (ADR 0184) and its message.
 */
export const loadErrorMessage = (error: UnitLoadError): string => {
  const value = error.error;
  if (value?.kind !== 'map') {
    return error.message;
  }
  const code = value.get('code');
  const path = value.get('path');
  const message = value.get('message');
  return [
    `${error.code}: `,
    code.kind === 'text' ? code.asText() : String(code),
    path.kind === 'path' ? ` at ${path}` : '',
    message.kind === 'text' ? `: ${message.asText()}` : '',
  ].join('');
};

export type WorkspaceSource = {
  library?: string;
  syntax?: 'compact' | 'talk';
  text: string;
  uri: string;
};
export type Document = WorkspaceSource & { version?: number };
export type Analysis = {
  checked: SemanticResult;
  compact?: CompactAnalysis;
  diagnostics: LspDiagnostic[];
  document: Document;
  lints: Lint[];
  loaded?: CompiledScript;
  names: SemanticName[];
  nodes: SemanticNode[];
  syntax: SyntaxNode;
};
export const elements = <T extends { children?: readonly T[]; kind: string }>(
  root: T,
): T[] => {
  const out: T[] = [];
  const work = [root];
  while (work.length) {
    const node = work.pop()!;
    out.push(node);
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        work.push(node.children[i]!);
      }
    }
  }
  return out;
};
export const semanticElements = (root: SemanticNode) =>
  elements<SemanticElement>(root);
export const libraryUri = (name: string) =>
  `northtalk-library:///${encodeURIComponent(name)}.talk`;

// ------------------------------------------------------- shared AST queries

/** The innermost node of one of `rules` that holds `start`. */
export const innermost = (analysis: Analysis, start: number, rules: string[]) =>
  analysis.nodes
    .filter(
      n =>
        rules.includes(n.rule) && n.span.start <= start && start < n.span.end,
    )
    .at(-1);

// Where an `ask` or `tell`'s word after its receiver is: `to`, or the Ask
// Word `for` (ADR 0185). The first such token among the call's own children,
// since an argument's words are in nodes of their own.
export const askWordIndex = (children: readonly SyntaxElement[]): number =>
  children.findIndex(
    e => e.kind === 'token' && (e.v === 'to' || e.v === 'for'),
  );

/**
 * The receiver an `ask`, a one-line `tell`, a `tell` block or a `tell`
 * block's line calls an Operation of, in the syntax tree `syntax`.
 */
export const callReceiver = (
  syntax: readonly SyntaxElement[],
  node: SyntaxNode,
): SyntaxElement | undefined => {
  if (node.rule === 'AskTell') {
    return node.children[askWordIndex(node.children) - 1];
  }
  if (node.rule === 'TellBlock') {
    return node.children[1];
  }
  // A `tell` block's line calls an Operation of the block's receiver.
  const block = syntax.find(
    (e): e is SyntaxNode =>
      e.kind === 'node' && e.rule === 'TellBlock' && e.children.includes(node),
  );
  return block?.children[1];
};

// The Operation an `ask`, a one-line `tell` or a `tell` block's line calls,
// by its Grant's and Operation's name tokens, in the syntax tree of `source`.
export const operationCall = (
  syntax: readonly SyntaxElement[],
  node: SyntaxNode,
  source: string,
): { grant: string; op: Token } | undefined => {
  if (node.rule === 'TellBlock') {
    return undefined;
  }
  const receiver = callReceiver(syntax, node);
  const op =
    node.rule === 'AskTell'
      ? node.children[askWordIndex(node.children) + 1]
      : node.children[0];
  const grant =
    receiver?.kind === 'node'
      ? source.slice(receiver.start, receiver.end).trim()
      : '';
  return op?.kind === 'token' &&
    op.t === 'word' &&
    /^[\p{L}\p{N}_]+$/u.test(grant)
    ? { grant, op }
    : undefined;
};

/** The declaration of a Shape, unwrapped from `private`. */
const shapeDeclaration = (node: SemanticNode): SemanticNode | null => {
  const [first, second] = node.children;
  if (first?.kind === 'token' && first.text === 'private') {
    return second?.kind === 'node' ? shapeDeclaration(second) : null;
  }
  return first?.kind === 'token' && first.text === 'shape' ? node : null;
};

/**
 * The Declaration of the Shape `name` that `root` declares, its index among
 * the Declarations (for its documentation), the Shape declaration inside it
 * and its Shape Expression. Of two with one name, the first: the checker
 * binds it and reports the second as a name clash.
 */
const namedDeclaration = (root: SemanticNode, name: string) => {
  const declarations = root.children.filter(
    (c): c is SemanticNode => c.kind === 'node' && c.rule === 'Declaration',
  );
  for (const [index, declaration] of declarations.entries()) {
    const shape = shapeDeclaration(declaration);
    if (
      shape &&
      semanticElements(shape).some(
        e => e.kind === 'name' && e.role === 'declaration' && e.text === name,
      )
    ) {
      const expression = shape.children.find(
        (c): c is SemanticNode => c.kind === 'node' && c.rule === 'ShapeExpr',
      );
      return { declaration, index, shape, expression };
    }
  }
  return undefined;
};

// ------------------------------------------------------- workspace snapshot

/** A checked unit whose names a lookup uses, and its source text. */
export type ShapeHome = { result: SemanticResult; text: string };
export const homeOf = (analysis: Analysis): ShapeHome => ({
  result: analysis.checked,
  text: analysis.document.text,
});
/** A Named Shape found from where it is used, in the unit that declares it. */
export type ResolvedShape = NonNullable<ReturnType<typeof namedDeclaration>> & {
  binding: Binding;
  home: ShapeHome;
};

/**
 * One analysis of the workspace: each document's Analysis by URI, with the
 * Host Manifest and Library export summaries it was checked against, and
 * the queries features share over them.
 */
export class WorkspaceSnapshot extends Map<string, Analysis> {
  readonly #libraries = new Map<string, Analysis>();
  readonly #memo = new Map<unknown, WeakMap<Analysis, unknown>>();
  #sealed = false;

  constructor(
    documents: Iterable<[string, Analysis]>,
    readonly manifest: HostManifest | null,
    /** Each Library's export summary, by Library name. */
    readonly libraryExports: LibraryExports,
  ) {
    super();
    for (const [uri, analysis] of documents) {
      super.set(uri, analysis);
      if (analysis.document.library) {
        this.#libraries.set(analysis.document.library, analysis);
      }
    }
    this.#sealed = true;
  }

  // The documents are fixed at analysis time, as its export summaries are.
  override set(uri: string, analysis: Analysis): this {
    if (this.#sealed) {
      throw new TypeError('A WorkspaceSnapshot is read-only');
    }
    return super.set(uri, analysis);
  }
  override delete(): boolean {
    throw new TypeError('A WorkspaceSnapshot is read-only');
  }
  override clear(): void {
    throw new TypeError('A WorkspaceSnapshot is read-only');
  }

  /** The Analysis of the Library `name`. */
  library(name: string): Analysis | undefined {
    return this.#libraries.get(name);
  }

  /** The checked root of the Library `name`. */
  readonly libraryRoot: LibraryRoots = name =>
    this.library(name)?.checked.tree.root;

  /**
   * An edited copy of a document, for completion probes that repair the text
   * being typed: its recovering parse, and a check of it as the document
   * itself was checked, run on first use.
   */
  checkProbe(analysis: Analysis, text: string) {
    const { tree } = parseSourceRecovering(text);
    const libraries = this.libraryExports;
    const manifest = this.manifest;
    let checked: SemanticResult | undefined;
    return {
      tree,
      check: (): SemanticResult =>
        (checked ??= checkSyntax(
          tree,
          analysis.document.library
            ? { unit: 'library', libraries }
            : {
                libraries,
                ...(manifest
                  ? {
                      grants: grantDeclarations(manifest),
                      objects: manifest.objects,
                    }
                  : {}),
              },
        )),
    };
  }

  /**
   * The Named Shape `name` names in `home` (ADR 0168): declared there, or
   * imported from a workspace Library, where it is looked up.
   */
  resolveShape(home: ShapeHome, name: string): ResolvedShape | undefined {
    const binding = home.result.tree.scopes[0]?.bindings.find(
      b => b.shape && b.name === name,
    );
    if (!binding) {
      return undefined;
    }
    const from = binding.importedFrom;
    const library = from && this.library(from.library);
    const declaring = from ? library && homeOf(library) : home;
    const found =
      declaring &&
      namedDeclaration(declaring.result.tree.root, from?.name ?? name);
    return found && declaring
      ? { ...found, binding, home: declaring }
      : undefined;
  }

  /** `compute` of one Analysis, worked out once per snapshot. */
  memo<T>(
    analysis: Analysis,
    compute: (all: WorkspaceSnapshot, analysis: Analysis) => T,
  ): T {
    let byAnalysis = this.#memo.get(compute);
    if (!byAnalysis) {
      byAnalysis = new WeakMap();
      this.#memo.set(compute, byAnalysis);
    }
    if (!byAnalysis.has(analysis)) {
      byAnalysis.set(analysis, compute(this, analysis));
    }
    return byAnalysis.get(analysis) as T;
  }
}

let standardWorkspace: WorkspaceSnapshot | undefined;

type Parsed = ReturnType<typeof parseSourceRecovering>;
/** What one document's last analysis kept, so the next can reuse it. */
type Entry = {
  analysis?: { base: Analysis; checked: SemanticResult };
  /** Each check of this text by the Libraries it imports' export summaries. */
  checks: Map<string, SemanticResult>;
  compact?: CompactAnalysis;
  contextual?: { diagnostics: SemanticResult['diagnostics']; key: string };
  load?: {
    checked: SemanticResult;
    diagnostics: LspDiagnostic[];
    links: (CompiledScript | undefined)[];
    loaded?: CompiledScript;
  };
  parsed: Parsed;
  syntax?: 'compact' | 'talk';
  text: string;
};
type Memo = Map<string, Entry>;
const importNames = new WeakMap<SemanticResult, string[]>();
/** A check's key: the export summaries of the Libraries it imports. */
const summaryKey = (imports: readonly string[], libraries: LibraryExports) =>
  JSON.stringify(imports.map(name => libraries[name] ?? null));

type AnalyzeOptions = {
  /**
   * Whether to load each unit that checks cleanly, which runs its
   * initialisers with no Fuel limit. The editor shows what they give; no Lint
   * reads it. True by default.
   */
  load?: boolean;
};
/** Rebuild bindings as one snapshot so edits in an imported Library update its consumers. */
export const analyzeWorkspace = (
  documents: readonly Document[],
  manifest: HostManifest | null,
  options?: AnalyzeOptions,
): WorkspaceSnapshot =>
  analyze(documents, manifest, new Map(), new Map(), options);

/**
 * An LSP workspace that keeps each document's analysis between calls and
 * redoes only what an edit changed. Its results match `analyzeWorkspace`.
 */
export const createWorkspace = () => {
  let memo: Memo = new Map();
  let lastManifest: HostManifest | null = null;
  return {
    analyze: (
      documents: readonly Document[],
      manifest: HostManifest | null,
    ): WorkspaceSnapshot => {
      if (lastManifest !== manifest) {
        memo = new Map();
      }
      lastManifest = manifest;
      const next: Memo = new Map();
      const out = analyze(documents, manifest, memo, next);
      memo = next;
      return out;
    },
  };
};

const analyze = (
  documents: readonly Document[],
  manifest: HostManifest | null,
  memo: Memo,
  next: Memo = new Map(),
  { load: loads = true }: AnalyzeOptions = {},
): WorkspaceSnapshot => {
  if (!standardWorkspace && (documents.length || manifest)) {
    standardWorkspace = analyzeWorkspace([], null);
  }
  const sources = new Map<string, Document>();
  for (const [name, text] of Object.entries(stdlibSources)) {
    sources.set(libraryUri(name), {
      uri: libraryUri(name),
      text,
      library: name,
    });
  }
  for (const lib of manifest?.libraries ?? []) {
    sources.set(libraryUri(lib.name), {
      uri: libraryUri(lib.name),
      text: lib.source,
      library: lib.name,
    });
  }
  for (const document of documents) {
    sources.set(document.uri, document);
  }
  // A workspace source with the same Library name overrides its manifest copy.
  const libraries = new Map<string, Document>();
  for (const doc of sources.values()) {
    if (doc.library) {
      libraries.set(doc.library, doc);
    }
  }
  for (const [uri, doc] of sources) {
    if (doc.library && libraries.get(doc.library) !== doc) {
      sources.delete(uri);
    }
  }
  const cached = (doc: Document) => {
    const existing =
      standardWorkspace?.get(doc.uri) ??
      (doc.library
        ? standardWorkspace?.get(libraryUri(doc.library))
        : undefined);
    return existing?.document.text === doc.text && doc.version === undefined
      ? { ...existing, document: doc }
      : undefined;
  };
  const entries = new Map<string, Entry>();
  for (const [uri, doc] of sources) {
    if (cached(doc)) {
      continue;
    }
    const previous = memo.get(uri);
    const compactMode = isCompactDocument(doc);
    const docSyntax = compactMode ? 'compact' : 'talk';
    let entry: Entry;
    if (previous?.text === doc.text && previous.syntax === docSyntax) {
      entry = { ...previous, checks: new Map() };
    } else if (compactMode) {
      const compact = analyzeCompactSource(
        doc.text,
        uri,
        manifest ?? undefined,
      );
      entry = {
        text: doc.text,
        syntax: 'compact',
        compact,
        parsed: parseSourceRecovering(compact.generatedSource ?? ''),
        checks: new Map(),
      };
    } else {
      entry = {
        text: doc.text,
        syntax: 'talk',
        parsed: parseSourceRecovering(doc.text),
        checks: new Map(),
      };
    }
    entries.set(uri, entry);
    next.set(uri, entry);
  }
  const parsed = new Map(
    [...sources].map(([uri, doc]) => [
      uri,
      cached(doc)
        ? { tree: cached(doc)!.syntax, diagnostics: [] }
        : entries.get(uri)!.parsed,
    ]),
  );
  // A check reads only the export summaries of the Libraries it imports, and
  // the manifest, which clears the memo when it changes.
  const importsOf = (result: SemanticResult) => {
    let imports = importNames.get(result);
    if (!imports) {
      imports = semanticElements(result.tree.root)
        .filter(
          (e): e is SemanticName => e.kind === 'name' && e.role === 'library',
        )
        .map(e => e.text);
      importNames.set(result, imports);
    }
    return imports;
  };
  const memoCheck = (
    uri: string,
    libraries: LibraryExports,
    check: () => SemanticResult,
  ): SemanticResult => {
    const entry = entries.get(uri)!;
    const previous = memo.get(uri);
    if (previous?.text === entry.text) {
      for (const [key, result] of previous.checks) {
        if (summaryKey(importsOf(result), libraries) === key) {
          entry.checks.set(key, result);
          return result;
        }
      }
    }
    for (const [key, result] of entry.checks) {
      if (summaryKey(importsOf(result), libraries) === key) {
        return result;
      }
    }
    const result = check();
    entry.checks.set(summaryKey(importsOf(result), libraries), result);
    return result;
  };
  const checked = new Map<string, SemanticResult>();
  const exports = settleLibraryExports([...libraries.keys()], (name, libs) => {
    const doc = libraries.get(name)!;
    const result =
      cached(doc)?.checked ??
      memoCheck(doc.uri, libs, () =>
        checkSyntax(parsed.get(doc.uri)!.tree, {
          unit: 'library',
          libraries: libs,
        }),
      );
    checked.set(doc.uri, result);
    return result.tree;
  });
  const out = new Map<string, Analysis>();
  for (const document of sources.values()) {
    const existing = cached(document);
    if (existing) {
      out.set(document.uri, existing);
      continue;
    }
    const p = parsed.get(document.uri)!;
    const result = document.library
      ? checked.get(document.uri)!
      : memoCheck(document.uri, exports, () =>
          checkSyntax(p.tree, {
            libraries: exports,
            ...(manifest
              ? {
                  grants: grantDeclarations(manifest),
                  objects: manifest.objects,
                }
              : {}),
          }),
        );
    const entry = entries.get(document.uri)!;
    if (entry.analysis?.checked === result) {
      const base = entry.analysis.base;
      out.set(document.uri, {
        ...base,
        document,
        diagnostics: [...base.diagnostics],
      });
      continue;
    }
    const all = semanticElements(result.tree.root);
    const diagnostics: LspDiagnostic[] = [];
    const compact = entry.compact;
    let lints: Lint[] = [];
    if (compact) {
      diagnostics.push(
        ...compactDiagnosticsToLsp(document.text, compact.diagnostics),
      );
      if (compact.map) {
        if (manifest) {
          diagnostics.push(
            ...result.diagnostics.map(d => ({
              range: mapGeneratedToLspRange(
                document.text,
                compact.map!,
                d.span.line,
                d.span.col,
              ),
              severity: 1,
              code: d.code,
              source: 'northtalk',
              message: d.message,
            })),
          );
        }
      }
    } else {
      const syntaxError = p.diagnostics[0]?.error;
      if (syntaxError) {
        diagnostics.push({
          range: rangeAt(
            document.text,
            syntaxError.tok.pos,
            syntaxError.tok.end,
          ),
          severity: 1,
          code: syntaxError.code,
          source: 'northtalk syntax',
          message: syntaxError.message,
        });
      }
      // ADR 0055's accidental-label traps fail only after the likely word. Keep
      // the Core error, and offer advice only when that Selector has no Handler.
      if (syntaxError && ['nl', 'eof'].includes(syntaxError.tok.t)) {
        const syntax = elements<SyntaxElement>(p.tree);
        const label = syntax
          .filter(
            (e): e is SyntaxNode => e.kind === 'node' && e.rule === 'Label',
          )
          .map(e => e.children[0] as Token)
          .find(
            t =>
              t.line === syntaxError.tok.line &&
              document.text.slice(t.end, syntaxError.tok.pos).trim() === '',
          );
        const command =
          label &&
          syntax.find(
            (e): e is SyntaxNode =>
              e.kind === 'node' &&
              e.rule === 'SimpleStatement' &&
              e.start <= label.pos &&
              label.end <= e.end,
          );
        const head = command?.children[0];
        if (label && command && head?.kind === 'token') {
          const selector = syntaxSelector(command, head.v);
          const known =
            result.tree.scopes[0]?.bindings.some(
              b => b.kind === 'handler' && b.name === selector,
            ) || manifest?.messages.includes(selector);
          if (!known) {
            diagnostics.push({
              range: rangeAt(document.text, label.pos, label.end),
              severity: 4,
              code: 'likely-argument-label',
              source: 'northtalk advice',
              message: `“${label.raw}” is read as an Argument Label and needs an argument. No known Handler has this Selector; check this word or separate positional arguments with a comma.`,
            });
          }
        }
      }
      // Without a manifest we deliberately offer grammar-only diagnostics.
      if (manifest) {
        diagnostics.push(
          ...result.diagnostics.map(d => ({
            range: rangeAt(document.text, d.span.start, d.span.end),
            severity: 1,
            code: d.code,
            source: 'northtalk',
            // `bad position` names the whole Path Literal (ADR 0184), not
            // its first segment.
            message:
              d.code === 'bad position'
                ? `bad position: ${document.text.slice(d.span.start, d.span.end)}`
                : d.message,
          })),
        );
      }
      lints = lintSyntax(p.tree, {
        manifest,
        bindings: result.tree,
        checkOptions: { unit: document.library ? 'library' : 'script' },
        // Added to the snapshot instead.
        acrossLibraries: false,
      });
      diagnostics.push(
        ...lints.map(l => ({
          range: rangeAt(document.text, l.span.start, l.span.end),
          severity: l.level === 'warning' ? 2 : 4,
          code: l.id,
          source: 'northtalk lint',
          message: l.message,
        })),
      );
    }
    const base: Analysis = {
      document,
      ...(compact ? { compact } : {}),
      syntax: p.tree,
      checked: result,
      names: all.filter((e): e is SemanticName => e.kind === 'name'),
      nodes: all.filter((e): e is SemanticNode => e.kind === 'node'),
      diagnostics,
      lints,
    };
    entry.analysis = { checked: result, base };
    out.set(document.uri, { ...base, diagnostics: [...diagnostics] });
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const load = (analysis: Analysis): CompiledScript | undefined => {
    const { document, checked } = analysis;
    if (cached(document)) {
      return analysis.loaded;
    }
    if (visited.has(document.uri)) {
      return analysis.loaded;
    }
    if (visiting.has(document.uri)) {
      return undefined;
    }
    visiting.add(document.uri);
    const links = new Map<string, CompiledScript>();
    let importsReady = true;
    for (const use of analysis.names.filter(n => n.role === 'library')) {
      const lib = libraries.get(use.text);
      if (lib && visiting.has(lib.uri)) {
        if (manifest) {
          analysis.diagnostics.push({
            range: rangeAt(document.text, use.span.start, use.span.end),
            severity: 1,
            code: 'import cycle',
            source: 'northtalk',
            message: `import cycle: ${use.text}`,
          });
        }
        importsReady = false;
        continue;
      }
      const loaded = lib && load(out.get(lib.uri)!);
      if (loaded) {
        links.set(use.text, loaded);
      } else {
        importsReady = false;
      }
    }
    const entry = entries.get(document.uri)!;
    const previous = entry.load;
    const linked = [...links.values()];
    if (
      importsReady &&
      previous?.checked === checked &&
      previous.links.length === linked.length &&
      previous.links.every((l, i) => l === linked[i])
    ) {
      analysis.loaded = previous.loaded;
      analysis.diagnostics.push(...previous.diagnostics);
    } else if (
      checked.ok &&
      !parsed.get(document.uri)!.diagnostics.length &&
      (!analysis.compact || analysis.compact.map) &&
      importsReady
    ) {
      const before = analysis.diagnostics.length;
      try {
        analysis.loaded = loadScript(
          lowerTree(checked.tree, {
            name: document.library ?? document.uri,
            unit: document.library ? 'library' : 'script',
          }),
          {},
          links,
        );
      } catch (error) {
        // The Core's initializer and literal-pattern load diagnostics also
        // belong in the editor; unsupported lowering doesn't erase bindings.
        if (manifest && error instanceof UnitLoadError) {
          const loadRange = analysis.compact?.map
            ? mapGeneratedToLspRange(
                document.text,
                analysis.compact.map,
                error.line,
                error.col,
              )
            : (() => {
                // A failed initialiser is marked at the token its error was
                // raised at (chapter 2, Syntax errors): that token's UTF-16 span,
                // or an empty range at the document start when no token starts
                // there.
                const token = checked.tree
                  ? semanticElements(checked.tree.root).find(
                      e =>
                        e.kind !== 'node' &&
                        e.span.end > e.span.start &&
                        e.span.line === error.line &&
                        e.span.col === error.col,
                    )
                  : undefined;
                return rangeAt(
                  document.text,
                  token?.span.start ?? 0,
                  token?.span.end ?? 0,
                );
              })();
          analysis.diagnostics.push({
            range: loadRange,
            severity: 1,
            code: error.code,
            source: 'northtalk',
            message: loadErrorMessage(error),
          });
        }
      }
      entry.load = {
        checked,
        links: linked,
        loaded: analysis.loaded,
        diagnostics: analysis.diagnostics.slice(before),
      };
    }
    visiting.delete(document.uri);
    visited.add(document.uri);
    return analysis.loaded;
  };
  if (loads) {
    for (const analysis of out.values()) {
      load(analysis);
    }
  }
  // A Library checked with the manifest's Grants, for its importers' advice.
  const contextualOf = (
    doc: Document,
    grants: ReturnType<typeof grantDeclarations>,
  ) => {
    const entry = entries.get(doc.uri)!;
    const key = summaryKey(importsOf(checked.get(doc.uri)!), exports);
    if (entry.contextual?.key !== key) {
      entry.contextual = {
        key,
        diagnostics: checkSyntax(parsed.get(doc.uri)!.tree, {
          unit: 'library',
          libraries: exports,
          grants,
        }).diagnostics,
      };
    }
    return entry.contextual.diagnostics;
  };
  if (manifest) {
    const grants = grantDeclarations(manifest);
    const contextual = new Map(
      [...libraries].map(([name, doc]) => [
        name,
        cached(doc)?.checked.diagnostics ?? contextualOf(doc, grants),
      ]),
    );
    for (const analysis of out.values()) {
      if (analysis.document.library) {
        continue;
      }
      for (const use of analysis.names.filter(n => n.role === 'library')) {
        const work = [use.text];
        const visited = new Set<string>();
        while (work.length) {
          const name = work.pop()!;
          if (visited.has(name)) {
            continue;
          }
          visited.add(name);
          const doc = libraries.get(name);
          if (!doc) {
            continue;
          }
          const library = out.get(doc.uri)!;
          const diagnostics = [
            ...library.diagnostics.filter(d => d.severity === 1),
            ...(contextual.get(name) ?? []),
          ];
          for (const diagnostic of diagnostics) {
            const code =
              diagnostic.code === 'unknown operation'
                ? 'missing grant'
                : diagnostic.code;
            const message = `${name}: ${diagnostic.message}`;
            if (
              !analysis.diagnostics.some(
                d =>
                  d.code === code &&
                  d.message === message &&
                  d.range.start.line === use.span.line - 1,
              )
            ) {
              analysis.diagnostics.push({
                range: rangeAt(
                  analysis.document.text,
                  use.span.start,
                  use.span.end,
                ),
                severity: 1,
                code,
                source: 'northtalk',
                message,
              });
            }
          }
          work.push(
            ...library.names.filter(n => n.role === 'library').map(n => n.text),
          );
        }
      }
    }
  }
  const snapshot = new WorkspaceSnapshot(out, manifest, exports);
  addSendLints(snapshot, manifest);
  addLibraryLints(snapshot);
  return snapshot;
};
export const bindingKey = (analysis: Analysis, binding: Binding): string => {
  if (binding.importedFrom) {
    return `library:${binding.importedFrom.library}:${binding.importedFrom.name}`;
  }
  if (analysis.document.library && binding.scope === 0) {
    return `library:${analysis.document.library}:${binding.name}`;
  }
  return `${analysis.document.uri}:${binding.id}`;
};
