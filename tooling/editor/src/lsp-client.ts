// A small LSP client over an `LspTransport`: requests, open documents and
// their versions, the workspace configuration, and diagnostics by document.
import type {
  LspDiagnostic,
  RpcMessage,
  WorkspaceConfiguration,
} from '@northtalk/tooling/lsp';
import type { ToLsp } from './lsp-protocol';
import type { LspTransport } from './lsp-transport';

/** The name of a request's rejection when its client was disposed. */
export const disposedName = 'LspClientDisposed';
const disposedError = () =>
  Object.assign(new Error('LSP client disposed'), { name: disposedName });

type DiagnosticsListener = (diagnostics: LspDiagnostic[]) => void;

export class LspClient {
  private next = 1;
  private disposed = false;
  private configured: string | undefined;
  private readonly pending = new Map<
    number,
    { reject(error: Error): void; resolve(value: unknown): void }
  >();
  private readonly versions = new Map<string, number>();
  private readonly listeners = new Map<string, Set<DiagnosticsListener>>();

  constructor(private readonly transport: LspTransport) {
    transport.onMessage(({ message }) => this.receive(message));
    void this.request('initialize', {
      processId: null,
      rootUri: null,
      // Hover stays plaintext: the editor shows it as text, not markdown.
      capabilities: {
        textDocument: {
          completion: { completionItem: { snippetSupport: true } },
        },
      },
    })
      .then(() => this.notify('initialized', {}))
      .catch(() => {});
  }

  private post(message: ToLsp) {
    if (!this.disposed) {
      this.transport.send(message);
    }
  }

  private receive(message: RpcMessage) {
    if (this.disposed) {
      return;
    }
    if (message.method === 'textDocument/publishDiagnostics') {
      const params = message.params as {
        diagnostics: LspDiagnostic[];
        uri: string;
      };
      for (const listener of this.listeners.get(params.uri) ?? []) {
        listener(params.diagnostics);
      }
      return;
    }
    if (typeof message.id === 'number' && !message.method) {
      const waiting = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) {
        waiting?.reject(new Error(message.error.message));
      } else {
        waiting?.resolve(message.result);
      }
    }
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.disposed) {
      return Promise.reject(disposedError());
    }
    const id = this.next++;
    const reply = new Promise<T>((resolve, reject) =>
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
      }),
    );
    this.post({ t: 'rpc', message: { jsonrpc: '2.0', id, method, params } });
    return reply;
  }

  notify(method: string, params: unknown) {
    this.post({ t: 'rpc', message: { jsonrpc: '2.0', method, params } });
  }

  /** Sends the workspace configuration, unless it is the one last sent. */
  configure(configuration: WorkspaceConfiguration) {
    const key = JSON.stringify(configuration);
    if (key !== this.configured) {
      this.configured = key;
      this.post({ t: 'configure', configuration });
    }
  }

  /** Calls `listener` with each diagnostics for `uri`; returns its removal. */
  diagnostics(uri: string, listener: DiagnosticsListener): () => void {
    const set = this.listeners.get(uri) ?? new Set();
    set.add(listener);
    this.listeners.set(uri, set);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(uri) === set) {
        this.listeners.delete(uri);
      }
    };
  }

  open(uri: string, text: string) {
    this.versions.set(uri, 1);
    this.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'northtalk', version: 1, text },
    });
  }

  change(uri: string, text: string) {
    const version = (this.versions.get(uri) ?? 0) + 1;
    this.versions.set(uri, version);
    this.notify('textDocument/didChange', {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
  }

  close(uri: string) {
    this.versions.delete(uri);
    this.notify('textDocument/didClose', { textDocument: { uri } });
  }

  /**
   * Stops the server. Waiting requests reject, listeners are dropped, and
   * later requests reject while notifications do nothing.
   */
  dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const error = disposedError();
    for (const waiting of this.pending.values()) {
      waiting.reject(error);
    }
    this.pending.clear();
    this.listeners.clear();
    this.transport.dispose();
  }
}
