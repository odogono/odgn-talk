// The Workshop's service worker (#2533). Registered at /learn/sw.js, its
// scope is /learn/, which also covers the language tour and other docs
// pages. It answers only the Workshop page and the files that page loads,
// so other navigations and requests go to the network untouched. Folio's
// worker keeps its own scope and caches (tooling/creative/src/sw.ts).
//
// Each build keeps one cache of the page, its scripts and styles, the
// runtime worker and the artwork. The runtime worker lives under /learn/,
// since a worker's script is matched to a scope by its own URL. The page and worker therefore always
// come from the same build. A new build installs in the background and
// waits. The page offers a reload, then sends SKIP_WAITING (offline.ts).
//
// tools/workshop-offline.ts replaces the declarations below. The listener
// logic takes its scope as an argument so tests can drive it with fakes
// (tests/offline.test.ts).
declare const __WORKSHOP_OFFLINE__: OfflineConfig;

export const SKIP_WAITING = 'SKIP_WAITING';

const CACHE_PREFIX = 'workshop-';

export const cacheNameFor = (version: string) => CACHE_PREFIX + version;

/** What one build keeps, as same-origin paths such as `/learn/`. */
export type OfflineConfig = {
  /** Every path to keep, including the page. */
  files: readonly string[];
  /** The Workshop page. */
  page: string;
  /**
   * Paths the page itself must name. A page that names other ones comes
   * from another build, so installing stops and retries on a later visit.
   */
  references: readonly string[];
  version: string;
};

export type CacheLike = {
  match: (url: string) => Promise<Response | undefined>;
  put: (url: string, response: Response) => Promise<void>;
};

export type ServiceWorkerScopeLike = {
  addEventListener: (type: string, listener: (event: never) => void) => void;
  caches: {
    delete: (name: string) => Promise<boolean>;
    keys: () => Promise<string[]>;
    open: (name: string) => Promise<CacheLike>;
  };
  clients: { claim: () => Promise<void> };
  fetch: (url: string, init?: { cache?: 'reload' }) => Promise<Response>;
  location: { origin: string };
  skipWaiting: () => Promise<void> | void;
};

type ExtendableEventLike = { waitUntil: (pending: Promise<unknown>) => void };
type FetchEventLike = {
  request: { method: string; mode: string; url: string };
  respondWith: (pending: Promise<Response>) => void;
};
type MessageEventLike = { data?: { type?: unknown } };

export const installServiceWorker = (
  scope: ServiceWorkerScopeLike,
  { files, page, references, version }: OfflineConfig,
) => {
  const origin = scope.location.origin;
  const absolute = (path: string) => new URL(path, origin).href;
  const kept = new Set(files.map(absolute));
  const pageUrl = absolute(page);
  const cacheName = cacheNameFor(version);

  scope.addEventListener('install', (event: ExtendableEventLike) => {
    event.waitUntil(
      (async () => {
        // Fetch everything before keeping anything, bypassing the HTTP
        // cache, so a failed or mixed download leaves no partial cache.
        const responses = await Promise.all(
          files.map(async path => {
            const response = await scope.fetch(absolute(path), {
              cache: 'reload',
            });
            if (!response.ok) {
              throw new Error(`${path}: ${response.status}`);
            }
            return [path, response] as const;
          }),
        );
        const html = await responses
          .find(([path]) => path === page)![1]
          .clone()
          .text();
        const missing = references.filter(path => !html.includes(path));
        if (missing.length) {
          throw new Error(`The page is from another build: ${missing[0]}`);
        }
        const cache = await scope.caches.open(cacheName);
        for (const [path, response] of responses) {
          await cache.put(absolute(path), response);
        }
      })(),
    );
  });

  scope.addEventListener('activate', (event: ExtendableEventLike) => {
    event.waitUntil(
      (async () => {
        for (const name of await scope.caches.keys()) {
          if (name.startsWith(CACHE_PREFIX) && name !== cacheName) {
            await scope.caches.delete(name);
          }
        }
        await scope.clients.claim();
      })(),
    );
  });

  scope.addEventListener('message', (event: MessageEventLike) => {
    if (event.data?.type === SKIP_WAITING) {
      void scope.skipWaiting();
    }
  });

  const respond = async (url: string) => {
    const cached = await (await scope.caches.open(cacheName)).match(url);
    return cached ?? scope.fetch(url);
  };

  scope.addEventListener('fetch', (event: FetchEventLike) => {
    const { method, mode, url } = event.request;
    if (method !== 'GET') {
      return;
    }
    const target = new URL(url);
    target.hash = '';
    if (mode === 'navigate') {
      // `/learn/?variant=B` is still the Workshop. Other pages under
      // /learn/, such as the tour, are not.
      target.search = '';
      if (target.href === pageUrl) {
        event.respondWith(respond(pageUrl));
      }
      return;
    }
    if (kept.has(target.href)) {
      event.respondWith(respond(target.href));
    }
  });
};

// In the built worker `self` is the service-worker global. Under test the
// module is imported for its functions and this guard keeps it inert.
const candidate = globalThis as unknown as Partial<ServiceWorkerScopeLike> & {
  registration?: unknown;
};
if (
  typeof candidate.skipWaiting === 'function' &&
  candidate.clients !== undefined &&
  candidate.registration !== undefined
) {
  installServiceWorker(
    candidate as ServiceWorkerScopeLike,
    __WORKSHOP_OFFLINE__,
  );
}
