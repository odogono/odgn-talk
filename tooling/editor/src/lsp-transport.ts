// How an `LspClient` reaches its language server: a browser worker, or the
// server in the same thread, as tests use it.
import { createLanguageServer } from '@northtalk/tooling/lsp';
import type { FromLsp, ToLsp } from './lsp-protocol';

export type LspTransport = {
  /** Stops the server; nothing is delivered after it. */
  dispose(): void;
  /** Sets the one listener for the server's messages. */
  onMessage(listener: (message: FromLsp) => void): void;
  send(message: ToLsp): void;
};

/** The LSP worker, as `new Worker('./lsp.worker.js', { type: 'module' })`. */
export const workerTransport = (worker: Worker): LspTransport => ({
  send: message => worker.postMessage(message),
  onMessage: listener => {
    worker.onmessage = ({ data }: MessageEvent<FromLsp>) => listener(data);
  },
  dispose: () => worker.terminate(),
});

/**
 * The tooling stack's language server in this thread. Messages each way
 * arrive on a later microtask, in order, as they would from a worker.
 */
export const inProcessTransport = (): LspTransport => {
  let listener: ((message: FromLsp) => void) | undefined;
  let disposed = false;
  const server = createLanguageServer(message =>
    queueMicrotask(() => {
      if (!disposed) {
        listener?.({ message });
      }
    }),
  );
  return {
    send: message =>
      queueMicrotask(() => {
        if (disposed) {
          return;
        }
        if (message.t === 'configure') {
          server.configure(message.configuration);
        } else {
          server.handle(message.message);
        }
      }),
    onMessage: next => {
      listener = next;
    },
    dispose: () => {
      disposed = true;
    },
  };
};
