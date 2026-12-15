// Saved state migration, the Workshop service worker and its file list
// (#2533). tests/offline.browser.ts runs the same in a real browser.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createStore,
  draftsText,
  migrate,
  type StorageLike,
} from '../src/workshop/storage';
import {
  cacheNameFor,
  installServiceWorker,
  SKIP_WAITING,
  type CacheLike,
  type OfflineConfig,
} from '../src/workshop/sw';
import { collect } from '../tools/workshop-offline';

const memoryStorage = (
  entries: Record<string, string> = {},
  { full = false, blocked = false } = {},
) => {
  const map = new Map(Object.entries(entries));
  const guard = () => {
    if (blocked) {
      throw new DOMException('denied', 'SecurityError');
    }
  };
  const storage: StorageLike & { map: Map<string, string> } = {
    map,
    get length() {
      guard();
      return map.size;
    },
    key: index => (guard(), [...map.keys()][index] ?? null),
    getItem: key => (guard(), map.get(key) ?? null),
    removeItem: key => (guard(), void map.delete(key)),
    setItem: (key, value) => {
      guard();
      if (full && !map.has(key)) {
        throw new DOMException('full', 'QuotaExceededError');
      }
      map.set(key, value);
    },
  };
  return storage;
};

const prototype = {
  'workshop-prototype:flash': 'on click\n  show beam\nend click',
  'workshop-prototype:ship:boat': 'on start\nend start',
  'workshop-prototype:theme': 'dark',
  'workshop-prototype:last': 'ship',
  'workshop-prototype:map:beacon': String.raw`{"current":"on click\nend click"}`,
};

describe('saved state', () => {
  test('moves prototype drafts under the versioned names', () => {
    const storage = memoryStorage(prototype);
    expect(migrate(storage)).toBe('ready');
    expect(Object.fromEntries(storage.map)).toEqual({
      'workshop:draft:flash': prototype['workshop-prototype:flash'],
      'workshop:draft:ship:boat': prototype['workshop-prototype:ship:boat'],
      'workshop:theme': 'dark',
      'workshop:last': 'ship',
      'workshop:map:beacon': prototype['workshop-prototype:map:beacon'],
      'workshop:version': '1',
    });
    expect(migrate(storage)).toBe('ready');
  });

  test('keeps a prototype draft that differs from a newer one', () => {
    const storage = memoryStorage({
      'workshop-prototype:flash': 'old',
      'workshop:draft:flash': 'new',
    });
    expect(migrate(storage)).toBe('ready');
    const store = createStore(storage);
    expect(store.read('draft:flash')).toBe('new');
    expect(store.drafts()).toEqual([
      { name: 'draft:flash', source: 'new' },
      { name: 'draft:flash', source: 'old', earlier: true },
    ]);
  });

  test('leaves drafts in place when storage is full, then retries', () => {
    const storage = memoryStorage(prototype, { full: true });
    const store = createStore(storage);
    expect(store.status).toBe('partial');
    expect(storage.getItem('workshop:version')).toBeNull();
    expect(store.read('draft:flash')).toBe(
      prototype['workshop-prototype:flash'],
    );
    expect(store.write('draft:flash', 'edited')).toBe(true);
    expect(storage.getItem('workshop-prototype:flash')).toBe('edited');
    expect(store.key('map:beacon')).toBe('workshop-prototype:map:beacon');
    expect(store.drafts().map(draft => draft.name)).toEqual([
      'draft:flash',
      'draft:ship:boat',
    ]);
    // A new draft cannot be saved either, so it stays in the page.
    expect(store.write('draft:count', 'on click\nend click')).toBe(false);
    expect(store.read('draft:count')).toBe('on click\nend click');

    const freed = memoryStorage(Object.fromEntries(storage.map));
    expect(migrate(freed)).toBe('ready');
    expect(freed.getItem('workshop:draft:flash')).toBe('edited');
  });

  test('keeps drafts in the page when storage is blocked', () => {
    const store = createStore(memoryStorage(prototype, { blocked: true }));
    expect(store.status).toBe('unavailable');
    expect(store.read('draft:flash')).toBeNull();
    expect(store.write('draft:flash', 'mine')).toBe(false);
    expect(store.read('draft:flash')).toBe('mine');
    expect(store.key('map:beacon')).toBeUndefined();
    expect(store.drafts()).toEqual([{ name: 'draft:flash', source: 'mine' }]);
    expect(createStore(undefined).status).toBe('unavailable');
  });

  test('reads but never overwrites state from a newer Workshop', () => {
    const storage = memoryStorage({
      'workshop:version': '2',
      'workshop:draft:flash': 'newer',
    });
    const store = createStore(storage);
    expect(store.status).toBe('newer');
    expect(store.read('draft:flash')).toBe('newer');
    expect(store.write('draft:flash', 'older')).toBe(false);
    expect(storage.getItem('workshop:draft:flash')).toBe('newer');
    expect(store.read('draft:flash')).toBe('older');
  });

  test('downloads drafts under their lesson titles', () => {
    expect(
      draftsText(
        [
          { name: 'draft:ship:boat', source: 'on start\nend start' },
          { name: 'draft:flash', source: 'old\n\n', earlier: true },
        ],
        id => (id === 'ship' ? 'A ship approaches' : undefined),
      ),
    ).toBe(
      '-- A ship approaches · boat (ship)\non start\nend start\n\n' +
        '-- flash · earlier version (flash)\nold\n',
    );
  });
});

// A fake service-worker global with Cache Storage and a network.
const fakeScope = (network: Map<string, string>) => {
  const listeners = new Map<string, (event: never) => void>();
  const stores = new Map<string, Map<string, Response>>();
  const fetched: string[] = [];
  let skipped = false;
  const open = async (name: string): Promise<CacheLike> => {
    const entries = stores.get(name) ?? new Map<string, Response>();
    stores.set(name, entries);
    return {
      match: async url => entries.get(url)?.clone(),
      put: async (url, response) => void entries.set(url, response),
    };
  };
  return {
    fetched,
    listeners,
    stores,
    skipped: () => skipped,
    scope: {
      addEventListener: (type: string, listener: (event: never) => void) =>
        listeners.set(type, listener),
      caches: {
        delete: async (name: string) => stores.delete(name),
        keys: async () => [...stores.keys()],
        open,
      },
      clients: { claim: async () => {} },
      fetch: async (url: string) => {
        fetched.push(url);
        const body = network.get(url);
        if (body === undefined) {
          throw new TypeError('offline');
        }
        return new Response(body);
      },
      location: { origin: 'https://site.test' },
      skipWaiting: () => {
        skipped = true;
      },
    },
  };
};

const config: OfflineConfig = {
  page: '/learn/',
  references: ['/_astro/page.js'],
  files: ['/_astro/page.js', '/learn/', '/workshop/runtime.worker-a.js'],
  version: 'a',
};
const site = (page = '<script src="/_astro/page.js"></script>') =>
  new Map([
    ['https://site.test/learn/', page],
    ['https://site.test/_astro/page.js', 'page script'],
    ['https://site.test/workshop/runtime.worker-a.js', 'worker a'],
    ['https://site.test/learn/tour/', 'tour'],
  ]);

const run = async (
  fake: ReturnType<typeof fakeScope>,
  type: string,
  event: object = {},
) => {
  let pending: Promise<unknown> | undefined;
  fake.listeners.get(type)!({
    waitUntil: (promise: Promise<unknown>) => (pending = promise),
    ...event,
  } as never);
  await pending;
};
const request = async (
  fake: ReturnType<typeof fakeScope>,
  url: string,
  mode = 'no-cors',
) => {
  let response: Promise<Response> | undefined;
  fake.listeners.get('fetch')!({
    request: { method: 'GET', mode, url },
    respondWith: (pending: Promise<Response>) => (response = pending),
  } as never);
  return response && (await (await response).text());
};

describe('service worker', () => {
  test('keeps one build and answers only the Workshop offline', async () => {
    const network = site();
    const fake = fakeScope(network);
    installServiceWorker(fake.scope, config);
    fake.stores.set('workshop-old', new Map());
    fake.stores.set('folio-123', new Map());
    await run(fake, 'install');
    await run(fake, 'activate');
    expect([...fake.stores.keys()].sort()).toEqual([
      'folio-123',
      cacheNameFor('a'),
    ]);

    network.clear();
    expect(
      await request(
        fake,
        'https://site.test/learn/?from=tour#flash',
        'navigate',
      ),
    ).toContain('page.js');
    expect(
      await request(fake, 'https://site.test/workshop/runtime.worker-a.js'),
    ).toBe('worker a');
    // The tour and files from other builds go to the network untouched.
    expect(
      await request(fake, 'https://site.test/learn/tour/', 'navigate'),
    ).toBeUndefined();
    expect(
      await request(fake, 'https://site.test/workshop/runtime.worker-b.js'),
    ).toBeUndefined();
  });

  test('refuses a page from another build and keeps nothing', async () => {
    const fake = fakeScope(site('<script src="/_astro/other.js"></script>'));
    installServiceWorker(fake.scope, config);
    await expect(run(fake, 'install')).rejects.toThrow('another build');
    expect(fake.stores.size).toBe(0);
  });

  test('keeps nothing when a file is missing', async () => {
    const network = site();
    network.delete('https://site.test/workshop/runtime.worker-a.js');
    const fake = fakeScope(network);
    installServiceWorker(fake.scope, config);
    await expect(run(fake, 'install')).rejects.toThrow('offline');
    expect(fake.stores.size).toBe(0);
  });

  test('waits until the page asks it to take over', async () => {
    const fake = fakeScope(site());
    installServiceWorker(fake.scope, config);
    await run(fake, 'message', { data: { type: 'other' } });
    expect(fake.skipped()).toBe(false);
    await run(fake, 'message', { data: { type: SKIP_WAITING } });
    expect(fake.skipped()).toBe(true);
  });
});

describe('offline file list', () => {
  test('follows the page, its scripts and the runtime worker', () => {
    const dist = mkdtempSync(join(tmpdir(), 'workshop-'));
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(dist, path)), { recursive: true });
      writeFileSync(join(dist, path), text);
    };
    write(
      'learn/index.html',
      '<link rel="icon" href="/favicon.svg"><body data-worker="/workshop/runtime.worker-a.js">' +
        '<a href="/learn/tour/">Tour</a><script type="module" src="/_astro/entry.js"></script>',
    );
    write('favicon.svg', '<svg/>');
    write('workshop/runtime.worker-a.js', 'worker');
    write('_astro/entry.js', 'import"./chunk.js";');
    write('_astro/chunk.js', 'new Image().src="/workshop/scene.webp"');
    write('workshop/scene.webp', 'image');
    expect(collect(dist)).toEqual({
      files: [
        '/_astro/chunk.js',
        '/_astro/entry.js',
        '/favicon.svg',
        '/learn/',
        '/workshop/runtime.worker-a.js',
        '/workshop/scene.webp',
      ],
      references: [
        '/_astro/entry.js',
        '/favicon.svg',
        '/workshop/runtime.worker-a.js',
      ],
    });
    write('_astro/chunk.js', 'fetch("/workshop/missing.json")');
    expect(() => collect(dist)).toThrow('/workshop/missing.json');
  });
});
