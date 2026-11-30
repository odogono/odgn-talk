// The Ask Word: an Operation named for what it gives is asked `for`
// (ADR 0185; chapter 4, Capabilities; chapter 7, Libraries; chapter 9, The
// Ask Word; chapter 10, the save format).
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  compileLibrary,
  defineCapability,
  exportManifest,
  HostError,
  LoadError,
  newGroup,
  parseSource,
  restore,
  shape,
  text,
  type Grant,
  type Operation,
} from '../src/index';
import type { GrantDecls } from '../src/effects';
import { localeCapability } from '../src/locale-capability';
import { peerCapability } from '../src/peer-capability';
import { openSave } from '../src/save-file';
import {
  readSave,
  SaveReader,
  SaveWriter,
  TextTable,
  writeSave,
} from '../src/save-format';
import { RecordReader, RecordWriter, type ValueIO } from '../src/save-records';
import {
  calendarCapability,
  clockCapability,
} from '../src/standard-capabilities';
import { storeCapability } from '../src/store-capability';

const feed = (ask?: 'for') =>
  defineCapability('feed', {
    latest: {
      mode: 'immediate',
      ...(ask ? { ask } : {}),
      args: [shape.optional(shape.text), shape.optional(shape.text)],
      labels: ['since'],
      result: shape.text,
      cost: { fuel: 1 },
      do: () => text('item'),
    },
    fetch: {
      mode: 'suspending',
      args: [shape.text],
      result: shape.text,
      cost: { fuel: 1 },
      start: call => call.answer(text('fetched')),
    },
    post: {
      mode: 'fire-and-forget',
      args: [shape.text],
      cost: { fuel: 1 },
      fire: () => {},
    },
  });
const all = () => ({ feed: feed('for').grant('all', undefined) });

const loadCodes = (
  source: string,
  grants: Record<string, Grant<unknown>> = all(),
) => {
  try {
    newGroup({ name: 'g' }).load({ name: 's', source, grants });
    return [];
  } catch (error) {
    return (error as LoadError).diagnostics.map(
      d => `${d.code} ${d.line}:${d.col}`,
    );
  }
};

const manifest = (ask?: 'for') =>
  exportManifest({
    kind: 'k',
    version: '1',
    grants: { feed: feed(ask).grant('all', undefined) },
  });
const group = (ask?: 'for') => {
  const g = newGroup({ name: 'g' });
  g.load({
    name: 's',
    source: 'on go\nend go',
    grants: { feed: feed(ask).grant('all', undefined) },
  });
  return g;
};
const restoring = (ask?: 'for') => ({
  name: 'resumed',
  libraries: [],
  grants: () => feed(ask).grant('all', undefined),
  resolve: () => undefined,
  onMismatch: 'reject' as const,
});
const newsDeclarations = (ask?: 'for'): GrantDecls => ({
  feed: {
    latest: {
      mode: 'immediate',
      ...(ask ? { ask } : {}),
      args: [shape.optional(shape.text), shape.optional(shape.text)],
    },
  },
});
const answerText = () => text('');

const fire: Operation<void> = {
  mode: 'fire-and-forget',
  args: [shape.text],
  cost: { fuel: 0 },
  fire: () => {},
};

describe('declaring', () => {
  test('takes `ask: "for"` on immediate and suspending Operations', () => {
    expect(() => feed('for')).not.toThrow();
    expect(() =>
      defineCapability('x', {
        op: {
          mode: 'suspending',
          ask: 'for',
          cost: { fuel: 0 },
          start: () => {},
        },
      }),
    ).not.toThrow();
  });

  test.each([
    ['another word', 'to'],
    ['a non-text value', true],
    ['an empty text', ''],
  ])('refuses %s as `invalid value`', (_name, ask) => {
    expect(() =>
      defineCapability('x', {
        op: {
          mode: 'immediate',
          ask: ask as 'for',
          cost: { fuel: 0 },
          do: () => text('x'),
        },
      }),
    ).toThrow(expect.objectContaining({ code: 'invalid value' }));
  });

  test('refuses the field on a fire-and-forget Operation', () => {
    let thrown: unknown;
    try {
      defineCapability('x', {
        op: { ...fire, ask: 'for' } as unknown as Operation<void>,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HostError);
    expect((thrown as HostError).code).toBe('invalid value');
  });
});

describe('the Manifest, the Fingerprint and saves', () => {
  test('the Manifest carries `ask` after `mode`, only as "for"', () => {
    expect(manifest('for')).toContain(
      '{"name":"latest","mode":"immediate","ask":"for","args":',
    );
    expect(manifest()).not.toContain('"ask"');
  });

  test('a Fingerprint differs when only the Ask Word does', () => {
    expect(group('for').fingerprint()).not.toEqual(group().fingerprint());
    expect(group('for').fingerprint()).toEqual(group('for').fingerprint());
  });

  test("a save records each Operation's `ask for`", () => {
    const ops = openSave(group('for').save()).scripts[0]!.grants[0]!.operations;
    expect(ops.map(op => [op.name, op.askFor])).toEqual([
      ['fetch', false],
      ['latest', true],
      ['post', false],
    ]);
  });

  test('restore treats a changed Ask Word as a declaration mismatch', () => {
    const saved = group('for').save();
    expect(() => restore(saved, restoring())).toThrow('save mismatch');
    expect(() => restore(saved, restoring('for'))).not.toThrow();
  });

  test('a save is version 3, and re-frames at version 3', () => {
    const saved = group().save();
    expect(saved[4]).toBe(3);
    const read = readSave(saved);
    expect(read.version).toBe(3);
    expect(writeSave(read, read.sections)[4]).toBe(3);
  });

  test('records before version 3 have no `ask for` and read it as false', () => {
    // Values pass through untouched: none is written or read.
    const io: ValueIO<undefined> = { read: () => undefined, write: () => {} };
    const scripts = openSave(group('for').save()).scripts;
    const ops = scripts[0]!.grants[0]!.operations;
    const write = (asked: number) => {
      const texts = new TextTable();
      const w = new SaveWriter(texts);
      new RecordWriter(w, io).scripts(
        scripts.map(sc => ({
          ...sc,
          grants: sc.grants.map(g => ({
            ...g,
            operations: g.operations.map((op, i) => ({
              ...op,
              askFor: i === asked,
            })),
          })),
        })),
      );
      return { bytes: w.finish(), texts: texts.texts };
    };
    // Each Operation's `ask for` is the one byte that changes with it.
    const none = write(-1);
    const at = ops.map((_, i) =>
      write(i).bytes.findIndex((b, j) => b !== none.bytes[j]),
    );
    const v2 = none.bytes.filter((_, j) => !at.includes(j));
    const reader = (bytes: Uint8Array, version: number) =>
      new RecordReader(new SaveReader(bytes, none.texts), io, tables, version);
    const tables = { calls: 0, libraries: 0, objects: 0, runs: 0 };
    const r = reader(v2, 2);
    const read = r.scripts();
    r.r.end();
    expect(read[0]!.grants[0]!.operations.map(op => op.askFor)).toEqual([
      false,
      false,
      false,
    ]);
    expect(() => {
      const v3 = reader(v2, 3);
      v3.scripts();
      v3.r.end();
    }).toThrow('invalid save');
  });
});

describe('parsing', () => {
  test('`ask` takes `to` or `for`; `tell` takes only `to`', () => {
    expect(parseSource('on t\n  ask feed for latest\nend t').error).toBeNull();
    expect(parseSource('on t\n  ask feed to latest\nend t').error).toBeNull();
    const { error } = parseSource('on t\n  tell feed for post "x"\nend t');
    expect([error!.tok.line, error!.tok.col]).toEqual([2, 13]);
  });
});

describe('load checks', () => {
  test.each([
    ['ask feed for latest', []],
    ['ask feed to fetch "a" and wait', []],
    ['tell feed to post "a"', []],
    ['ask feed to latest', ['wrong ask word 2:12']],
    ['ask feed for fetch "a" and wait', ['wrong ask word 2:12']],
    // On a labelled call, alongside `wrong labels`.
    ['ask feed to latest "a" since "b"', ['wrong ask word 2:12']],
    [
      'ask feed to latest "a" by "b"',
      ['wrong ask word 2:12', 'wrong labels 2:26'],
    ],
    // Alongside `wrong mode` and `wrong argument count`.
    ['ask feed to latest and wait', ['wrong mode 2:3', 'wrong ask word 2:12']],
    [
      'ask feed to latest "a", "b", "c"',
      ['wrong ask word 2:12', 'wrong argument count 2:15'],
    ],
    // A fire-and-forget Operation has no Ask Word: only `wrong mode`.
    ['ask feed for post "a"', ['wrong mode 2:3']],
    ['ask feed to post "a"', ['wrong mode 2:3']],
    // Skipped on `unknown operation`.
    ['ask feed for nothing', ['unknown operation 2:16']],
    ['ask nobody for latest', ['unknown operation 2:7']],
    // In a Join, members are spelled as outside one.
    [
      'wait for all\n    ask feed to fetch "a" and wait\n    ask feed for fetch "b" and wait\n  end wait',
      ['wrong ask word 4:14'],
    ],
  ])('%s', (line, diagnostics) => {
    expect(loadCodes(`on go\n  ${line}\nend go`)).toEqual(diagnostics);
  });

  test('a `tell` block line and a Host Command write no Ask Word', () => {
    expect(
      loadCodes('on go\n  tell feed\n    latest\n  end tell\nend go'),
    ).toEqual([]);
  });
});

describe('Libraries', () => {
  const source = 'on newest\n  ask feed for latest\n  return it\nend newest';

  test('a call is checked against the compilation declarations', () => {
    expect(() =>
      compileLibrary(
        { name: 'news', version: '1', source },
        [],
        newsDeclarations(),
      ),
    ).toThrow(LoadError);
    expect(() =>
      compileLibrary(
        { name: 'news', version: '1', source },
        [],
        newsDeclarations('for'),
      ),
    ).not.toThrow();
  });

  test("an importer's Grants are rechecked at its `use` line", () => {
    const g = newGroup({ name: 'g' });
    g.addLibrary(
      compileLibrary(
        { name: 'news', version: '1', source },
        [],
        newsDeclarations('for'),
      ),
    );
    expect(() =>
      g.load({ name: 's', source: 'use newest from news', grants: all() }),
    ).not.toThrow();
    try {
      g.load({
        name: 't',
        source: '\nuse newest from news',
        grants: { feed: feed().grant('all', undefined) },
      });
      throw new Error('loaded');
    } catch (error) {
      expect(
        (error as LoadError).diagnostics.map(d => [
          d.code,
          d.line,
          d.col,
          d.message,
        ]),
      ).toEqual([
        ['wrong ask word', 2, 1, 'wrong ask word: feed.latest at news:2:3'],
      ]);
    }
  });
});

describe('Standard Capabilities', () => {
  test('declare the Ask Words stdlib.toml gives', () => {
    const data = Bun.TOML.parse(
      readFileSync(
        resolve(import.meta.dir, '../../../spec/data/stdlib.toml'),
        'utf8',
      ),
    ) as { operation: { ask?: string; capability: string; name: string }[] };
    const impl = new Proxy({}, { get: () => answerText }) as never;
    // Every Operation name costs 1 Fuel.
    const costs = Object.fromEntries(
      data.operation.map(op => [op.name, { fuel: 1 }]),
    ) as never;
    const capabilities = [
      clockCapability(costs),
      calendarCapability(impl, costs),
      localeCapability(impl, costs),
      storeCapability(impl, costs),
      peerCapability(impl, costs),
    ];
    const declared = new Map<string, string | undefined>();
    for (const c of capabilities) {
      for (const [name, op] of c.operations) {
        declared.set(`${c.name}.${name}`, 'ask' in op ? op.ask : undefined);
      }
    }
    const listed = data.operation.filter(op =>
      declared.has(`${op.capability}.${op.name}`),
    );
    expect(listed.length).toBeGreaterThan(20);
    for (const op of listed) {
      const key = `${op.capability}.${op.name}`;
      expect([key, declared.get(key)]).toEqual([key, op.ask]);
    }
  });
});
