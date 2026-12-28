/** Transport-agnostic LSP 3.17 server. Send and workspace data are supplied by
 * a stdio Host or a browser worker; this module has no file/process imports. */
import {
  createWorkspace,
  WorkspaceSnapshot,
  type Document,
  type WorkspaceSource,
} from './lsp/workspace';
import { exampleDiagnostics, type ExampleCache } from './lsp/examples';
import { readManifest, type HostManifest } from './lsp/manifest';
import {
  implementors,
  incomingCalls,
  outgoingCalls,
  prepareCallHierarchy,
  selectorAt,
  senders,
} from './lsp/messages';
import {
  codeActions,
  completion,
  definition,
  formatting,
  hover,
  type FuelSettings,
  nameAt,
  references,
  rename,
  signatureHelp,
  suspensionHints,
  type ClientFeatures,
} from './lsp/features';
import {
  compactCodeActions,
  compactCompletion,
  compactDefinition,
  compactFormatting,
  compactHover,
  compactPrepareRename,
  compactReferences,
  compactRename,
} from './lsp/compact';
import { defaultFuelCaps, minimumSizeCap, type FuelCaps } from './fuel';
import { dictionaryOf, dictionaryText } from './dictionary';
import {
  offsetAt,
  range,
  rangeAt,
  record,
  string,
  position,
  RpcError,
  type RpcMessage,
} from './lsp/protocol';
export type {
  RpcMessage,
  Position,
  Range,
  Location,
  TextEdit,
  LspDiagnostic,
} from './lsp/protocol';
export { libraryUri, type WorkspaceSource } from './lsp/workspace';
export { operationAt } from './lsp/features';
export { readManifest, type HostManifest } from './lsp/manifest';
export type WorkspaceConfiguration = {
  /** Caps for the hover's Fuel Bound; any left out keep their defaults. */
  fuelCaps?: Partial<FuelCaps>;
  /** The Fuel a Host's Pump spends each frame, for the Fuel Bound's note. */
  fuelFrame?: number | null;
  manifest?: unknown;
  manifestError?: string | null;
  sources?: readonly WorkspaceSource[];
};
// Optional client capabilities are read leniently: anything malformed is off.
const clientFeatures = (capabilities: unknown): ClientFeatures => {
  const text = (capabilities as { textDocument?: Record<string, unknown> })
    ?.textDocument;
  const hover = text?.hover as { contentFormat?: unknown } | undefined;
  const item = (
    text?.completion as { completionItem?: Record<string, unknown> } | undefined
  )?.completionItem;
  return {
    markdown:
      Array.isArray(hover?.contentFormat) &&
      hover.contentFormat.includes('markdown'),
    snippets: item?.snippetSupport === true,
  };
};
// The default caps with each one given replaced; a cap is a whole number.
const fuelCaps = (value: unknown): FuelCaps => {
  const given = value && typeof value === 'object' ? record(value) : null;
  const caps = { ...defaultFuelCaps };
  for (const key of Object.keys(caps) as (keyof FuelCaps)[]) {
    const cap = given?.[key];
    if (cap === undefined) {
      continue;
    }
    if (!Number.isSafeInteger(cap) || (cap as number) < 0) {
      throw new RpcError(
        -32_602,
        `northtalk.fuelCaps.${key} must be a whole number`,
      );
    }
    if (
      (key === 'valueSize' || key === 'failureDataSize') &&
      (cap as number) < minimumSizeCap
    ) {
      throw new RpcError(
        -32_602,
        `northtalk.fuelCaps.${key} must be at least ${minimumSizeCap} logical bytes`,
      );
    }
    caps[key] = cap as number;
  }
  if (!given) {
    throw new RpcError(-32_602, 'northtalk.fuelCaps must be an object');
  }
  return caps;
};
export const createLanguageServer = (send: (message: RpcMessage) => void) => {
  let initialized = false;
  let shutdown = false;
  let exitCode: number | undefined;
  let manifest: HostManifest | null = null;
  let manifestError: string | null = null;
  let fuel: FuelSettings = { caps: defaultFuelCaps };
  let sources: readonly WorkspaceSource[] = [];
  let client: ClientFeatures = { markdown: false, snippets: false };
  const open = new Map<string, Document>();
  const workspace = createWorkspace();
  let analyses = new WorkspaceSnapshot([], null, {});
  let examples: ExampleCache = new Map();
  const refresh = () => {
    const documents = new Map(sources.map(source => [source.uri, source]));
    for (const [uri, doc] of open) {
      documents.set(uri, { ...documents.get(uri), ...doc });
    }
    analyses = workspace.analyze([...documents.values()], manifest);
    const replayed: ExampleCache = new Map();
    for (const [uri, doc] of open) {
      const diagnostics = [
        ...(analyses.get(uri)?.diagnostics ?? []),
        ...exampleDiagnostics(analyses, uri, examples, replayed),
      ];
      if (manifestError) {
        diagnostics.push({
          range: rangeAt(doc.text, 0, 0),
          code: 'host manifest',
          source: 'northtalk',
          severity: 2,
          message: manifestError,
        });
      }
      send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri, version: doc.version, diagnostics },
      });
    }
    examples = replayed;
  };
  const configure = (configuration: WorkspaceConfiguration) => {
    if ('manifest' in configuration) {
      manifestError = null;
      try {
        manifest =
          configuration.manifest == null
            ? null
            : readManifest(configuration.manifest);
      } catch (error) {
        manifest = null;
        manifestError = `Invalid Host Manifest: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    if (configuration.sources) {
      sources = configuration.sources;
    }
    if ('manifestError' in configuration) {
      manifestError = configuration.manifestError ?? null;
    }
    if (configuration.fuelCaps) {
      fuel = { ...fuel, caps: fuelCaps(configuration.fuelCaps) };
    }
    if ('fuelFrame' in configuration) {
      fuel = {
        caps: fuel.caps,
        ...(configuration.fuelFrame ? { frame: configuration.fuelFrame } : {}),
      };
    }
    if (open.size) {
      refresh();
    }
  };
  const settings = (value: unknown) => {
    if (!value || typeof value !== 'object') {
      return;
    }
    const data = record(value);
    const config = data.northtalk ? record(data.northtalk) : data;
    if (config.fuelCaps !== undefined) {
      fuel = { ...fuel, caps: fuelCaps(config.fuelCaps) };
    }
  };
  const dispatch = (method: string, raw: unknown): unknown => {
    const params = raw == null ? {} : record(raw);
    if (method === 'exit') {
      exitCode = shutdown ? 0 : 1;
      return null;
    }
    if (method === 'initialize') {
      if (initialized) {
        throw new RpcError(-32_600, 'Already initialized');
      }
      settings(params.initializationOptions);
      client = clientFeatures(params.capabilities);
      initialized = true;
      return {
        capabilities: {
          positionEncoding: 'utf-16',
          textDocumentSync: {
            openClose: true,
            change: 2,
            save: { includeText: true },
          },
          completionProvider: { triggerCharacters: [' ', '.', '/'] },
          hoverProvider: true,
          signatureHelpProvider: { triggerCharacters: [' ', ','] },
          definitionProvider: true,
          referencesProvider: true,
          implementationProvider: true,
          callHierarchyProvider: true,
          renameProvider: { prepareProvider: true },
          inlayHintProvider: true,
          documentFormattingProvider: true,
          codeActionProvider: { codeActionKinds: ['quickfix'] },
        },
        serverInfo: { name: 'northtalk', version: '0.1.0' },
      };
    }
    if (!initialized) {
      throw new RpcError(-32_002, 'Server not initialized');
    }
    if (method === 'shutdown') {
      shutdown = true;
      return null;
    }
    if (shutdown) {
      throw new RpcError(-32_600, 'Server has shut down');
    }
    if (
      method === 'initialized' ||
      method === '$/cancelRequest' ||
      method === '$/setTrace'
    ) {
      return null;
    }
    if (method === 'workspace/didChangeConfiguration') {
      settings(params.settings);
      refresh();
      return null;
    }
    if (method === 'northtalk/dictionary') {
      return dictionaryText(
        manifest ? dictionaryOf(manifest) : [],
        params.format === 'plaintext' ? 'plaintext' : 'markdown',
      );
    }
    if (method === 'northtalk/librarySource') {
      if (!analyses.size) {
        refresh();
      }
      return analyses.get(string(params.uri))?.document.text ?? null;
    }
    if (method === 'textDocument/didOpen') {
      const doc = record(params.textDocument);
      if (!Number.isInteger(doc.version)) {
        throw new RpcError(-32_602, 'Expected an integer document version');
      }
      open.set(string(doc.uri), {
        uri: string(doc.uri),
        text: string(doc.text),
        version: Number(doc.version),
      });
      refresh();
      return null;
    }
    if (method === 'textDocument/didChange') {
      const doc = record(params.textDocument);
      const current = open.get(string(doc.uri));
      if (!current || !Number.isInteger(doc.version)) {
        throw new RpcError(
          -32_602,
          'Expected an open document and integer version',
        );
      }
      if (Number(doc.version) <= current.version!) {
        return null;
      }
      if (!Array.isArray(params.contentChanges)) {
        throw new RpcError(-32_602, 'Expected contentChanges');
      }
      let text = current.text;
      for (const value of params.contentChanges) {
        const change = record(value);
        if (change.range) {
          const r = range(change.range);
          const start = offsetAt(text, r.start);
          const end = offsetAt(text, r.end);
          if (end < start) {
            throw new RpcError(-32_602, 'Reversed edit range');
          }
          text = text.slice(0, start) + string(change.text) + text.slice(end);
        } else {
          text = string(change.text);
        }
      }
      open.set(current.uri, { ...current, text, version: Number(doc.version) });
      refresh();
      return null;
    }
    if (method === 'textDocument/didClose') {
      const uri = string(record(params.textDocument).uri);
      open.delete(uri);
      send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri, diagnostics: [] },
      });
      refresh();
      return null;
    }
    if (method === 'textDocument/didSave') {
      return null;
    }
    if (
      method === 'callHierarchy/incomingCalls' ||
      method === 'callHierarchy/outgoingCalls'
    ) {
      const data = record(record(params.item).data);
      const item = {
        selector: data.selector == null ? null : string(data.selector),
        start: Number(data.start),
        uri: string(data.uri),
      };
      return method === 'callHierarchy/incomingCalls'
        ? incomingCalls(analyses, item)
        : outgoingCalls(analyses, item);
    }
    const supported = [
      'textDocument/completion',
      'textDocument/hover',
      'textDocument/signatureHelp',
      'textDocument/definition',
      'textDocument/references',
      'textDocument/implementation',
      'textDocument/prepareCallHierarchy',
      'textDocument/rename',
      'textDocument/prepareRename',
      'textDocument/inlayHint',
      'textDocument/formatting',
      'textDocument/codeAction',
    ];
    if (!supported.includes(method)) {
      throw new RpcError(-32_601, `Unsupported method: ${method}`);
    }
    const uri = string(record(params.textDocument).uri);
    const analysis = analyses.get(uri);
    if (!analysis) {
      throw new RpcError(-32_602, `Unknown document: ${uri}`);
    }
    if (method === 'textDocument/formatting') {
      return analysis.compact
        ? compactFormatting(analysis)
        : formatting(analysis);
    }
    if (method === 'textDocument/codeAction') {
      return analysis.compact
        ? compactCodeActions(analyses, analysis, range(params.range))
        : codeActions(analyses, analysis, range(params.range), manifest);
    }
    if (method === 'textDocument/inlayHint') {
      return analysis.compact
        ? []
        : suspensionHints(analysis, range(params.range));
    }
    const offset = offsetAt(analysis.document.text, position(params.position));
    if (analysis.compact) {
      switch (method) {
        case 'textDocument/completion':
          return compactCompletion(analysis, offset, manifest, analyses);
        case 'textDocument/hover':
          return compactHover(analyses, analysis, offset, manifest, client);
        case 'textDocument/signatureHelp':
          return null;
        case 'textDocument/definition':
          return compactDefinition(analyses, analysis, offset);
        case 'textDocument/references':
          return compactReferences(
            analyses,
            analysis,
            offset,
            record(params.context).includeDeclaration === true,
          );
        case 'textDocument/implementation':
          return null;
        case 'textDocument/prepareCallHierarchy':
          return null;
        case 'textDocument/rename':
          return compactRename(
            analyses,
            analysis,
            offset,
            string(params.newName),
          );
        case 'textDocument/prepareRename':
          return compactPrepareRename(analysis, offset);
      }
      return null;
    }
    switch (method) {
      case 'textDocument/completion':
        return completion(analysis, offset, manifest, analyses, client);
      case 'textDocument/hover':
        return hover(analyses, analysis, offset, manifest, client, fuel);
      case 'textDocument/signatureHelp':
        return signatureHelp(analysis, offset, manifest);
      case 'textDocument/definition':
        return definition(analyses, analysis, offset);
      case 'textDocument/references': {
        // A message name's references are its senders, whatever the receiver.
        const selector = selectorAt(analysis, offset);
        if (selector) {
          return senders(
            analyses,
            selector,
            record(params.context).includeDeclaration === true,
          );
        }
        return references(
          analyses,
          analysis,
          offset,
          record(params.context).includeDeclaration === true,
        );
      }
      case 'textDocument/implementation': {
        const selector = selectorAt(analysis, offset);
        return selector ? implementors(analyses, selector) : null;
      }
      case 'textDocument/prepareCallHierarchy':
        return prepareCallHierarchy(analyses, analysis, offset);
      case 'textDocument/rename':
        return rename(analyses, analysis, offset, string(params.newName));
      case 'textDocument/prepareRename': {
        const name = nameAt(analysis, offset);
        return name &&
          name.role !== 'library' &&
          definition(analyses, analysis, offset)
          ? {
              range: rangeAt(
                analysis.document.text,
                name.span.start,
                name.span.end,
              ),
              placeholder: name.text,
            }
          : null;
      }
    }
    return null;
  };
  return {
    configure,
    documentSource: (uri: string): string | undefined =>
      analyses.get(uri)?.document.text,
    get exitCode() {
      return exitCode;
    },
    handle(message: RpcMessage): void {
      // Responses to optional client requests are not incoming server requests.
      if (!message.method) {
        return;
      }
      try {
        const result = dispatch(message.method, message.params);
        if (message.id !== undefined) {
          send({ jsonrpc: '2.0', id: message.id, result });
        }
      } catch (error) {
        if (message.id !== undefined) {
          send({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: error instanceof RpcError ? error.code : -32_603,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        } else {
          send({
            jsonrpc: '2.0',
            method: 'window/logMessage',
            params: {
              type: 1,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        }
      }
    },
  };
};

export { offsetAt, rangeAt } from './lsp/protocol';
