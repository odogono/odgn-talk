// The Workshop's saved state in local storage (#2533). Every entry sits
// under `workshop:` beside a schema version. Loading moves the prototype's
// `workshop-prototype:` entries across first. An entry that cannot move
// stays where it is and keeps working, and Download drafts can still
// export it. When storage is blocked or full, drafts stay in this page.

/** The part of `Storage` the Workshop uses. */
export type StorageLike = {
  getItem: (key: string) => string | null;
  key: (index: number) => string | null;
  readonly length: number;
  removeItem: (key: string) => void;
  setItem: (key: string, value: string) => void;
};

export const PREFIX = 'workshop:';
export const LEGACY_PREFIX = 'workshop-prototype:';
export const VERSION_KEY = PREFIX + 'version';
export const VERSION = 1;

/**
 * - `ready`: entries live under the current schema.
 * - `partial`: some prototype entries could not move. They are read and
 *   written in place, and the next load tries again.
 * - `newer`: a later Workshop saved this state. The page reads it but
 *   saves nothing until it reloads.
 * - `unavailable`: storage is blocked, so drafts last until the page closes.
 */
export type StorageStatus = 'ready' | 'partial' | 'newer' | 'unavailable';

/** A draft's entry name: `draft:<lesson>` or `draft:<lesson>:boat`. */
export const draftName = (lesson: string, boat = false) =>
  `draft:${lesson}${boat ? ':boat' : ''}`;

// The prototype kept drafts directly under its prefix. Lesson IDs cannot
// be `theme`, `last` or `map`, so the other names never clash.
const legacyFor = (name: string) =>
  LEGACY_PREFIX + (name.startsWith('draft:') ? name.slice(6) : name);
const nameFor = (legacy: string) => {
  const rest = legacy.slice(LEGACY_PREFIX.length);
  return rest === 'theme' || rest === 'last' || rest.startsWith('map:')
    ? rest
    : 'draft:' + rest;
};

const keys = (storage: StorageLike, prefix: string) => {
  const found: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) {
      found.push(key);
    }
  }
  return found;
};

/**
 * Moves prototype entries under the current schema and records its
 * version. An entry whose target already holds a different value stays
 * behind as a backup, since the target was written by this schema.
 */
export const migrate = (storage: StorageLike): StorageStatus => {
  try {
    const version = storage.getItem(VERSION_KEY);
    if (version !== null) {
      return version === String(VERSION) ? 'ready' : 'newer';
    }
    let complete = true;
    for (const legacy of keys(storage, LEGACY_PREFIX)) {
      const value = storage.getItem(legacy);
      const target = PREFIX + nameFor(legacy);
      if (value === null) {
        continue;
      }
      if (storage.getItem(target) === null) {
        try {
          storage.setItem(target, value);
        } catch {
          complete = false;
          continue;
        }
      }
      if (storage.getItem(target) === value) {
        storage.removeItem(legacy);
      }
    }
    if (!complete) {
      return 'partial';
    }
    storage.setItem(VERSION_KEY, String(VERSION));
    return 'ready';
  } catch {
    return 'unavailable';
  }
};

/** One draft for Download drafts. */
export type Draft = { earlier?: boolean; name: string; source: string };

export const createStore = (storage: StorageLike | undefined) => {
  const status: StorageStatus = storage ? migrate(storage) : 'unavailable';
  // Edits made while storage refuses them, kept for the life of the page.
  const memory = new Map<string, string>();
  const keyFor = (name: string) => {
    if (status === 'partial') {
      try {
        if (storage!.getItem(legacyFor(name)) !== null) {
          return legacyFor(name);
        }
      } catch {
        // Fall through to the current name.
      }
    }
    return PREFIX + name;
  };
  return {
    get status() {
      return status;
    },
    read(name: string): string | null {
      if (memory.has(name)) {
        return memory.get(name)!;
      }
      if (status === 'unavailable') {
        return null;
      }
      try {
        return storage!.getItem(keyFor(name));
      } catch {
        return null;
      }
    },
    /** Saves the entry, or keeps it in the page and returns false. */
    write(name: string, value: string): boolean {
      if (status !== 'newer' && status !== 'unavailable') {
        try {
          storage!.setItem(keyFor(name), value);
          memory.delete(name);
          return true;
        } catch {
          // Full or blocked since loading: keep the entry in the page.
        }
      }
      memory.set(name, value);
      return false;
    },
    /** The storage key a component may manage itself, if saving works. */
    key(name: string): string | undefined {
      return status === 'ready' || status === 'partial'
        ? keyFor(name)
        : undefined;
    },
    /** Every draft this browser holds, including ones left behind. */
    drafts(): Draft[] {
      const found = new Map<string, Draft>();
      const earlier: Draft[] = [];
      if (storage && status !== 'unavailable') {
        try {
          for (const key of keys(storage, PREFIX + 'draft:')) {
            found.set(key.slice(PREFIX.length), {
              name: key.slice(PREFIX.length),
              source: storage.getItem(key) ?? '',
            });
          }
          for (const key of keys(storage, LEGACY_PREFIX)) {
            const name = nameFor(key);
            const source = storage.getItem(key) ?? '';
            if (!name.startsWith('draft:')) {
              continue;
            }
            if (status === 'partial' && !found.has(name)) {
              found.set(name, { name, source });
            } else if (found.get(name)?.source !== source) {
              earlier.push({ name, source, earlier: true });
            }
          }
        } catch {
          // Storage stopped answering: list the drafts held in the page.
        }
      }
      for (const [name, source] of memory) {
        if (name.startsWith('draft:')) {
          found.set(name, { name, source });
        }
      }
      return [...found.values(), ...earlier];
    },
  };
};

export type Store = ReturnType<typeof createStore>;

/** The text Download drafts saves: each draft under a comment heading. */
export const draftsText = (
  drafts: readonly Draft[],
  title: (lesson: string) => string | undefined,
) =>
  drafts
    .map(({ name, source, earlier }) => {
      const [, lesson = '', boat] = name.split(':');
      const label =
        (title(lesson) ?? lesson) +
        (boat ? ' · boat' : '') +
        (earlier ? ' · earlier version' : '');
      return `-- ${label} (${lesson})\n${source.replace(/\n*$/, '\n')}`;
    })
    .join('\n');
