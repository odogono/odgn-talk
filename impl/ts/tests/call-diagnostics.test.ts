// A call's mode is a rule of its own: a call that breaks it is still checked
// for its arguments, in the Script and at a `use` line (#2395; chapter 4,
// Capabilities; chapter 7, Libraries; chapter 2, Error order).
import { describe, expect, test } from 'bun:test';
import {
  compileLibrary,
  defineCapability,
  LoadError,
  newGroup,
  shape,
  type Grant,
} from '../src/index';
import type { GrantDecls } from '../src/effects';

const feed = defineCapability('feed', {
  post: {
    mode: 'fire-and-forget',
    args: [shape.text],
    cost: { fuel: 1 },
    fire: () => {},
  },
});
const grants = (): Record<string, Grant<unknown>> => ({
  feed: feed.grant('all', undefined),
});

const diagnosticsOf = (load: () => unknown) => {
  try {
    load();
    return [];
  } catch (error) {
    return (error as LoadError).diagnostics.map(
      d => `${d.code} ${d.line}:${d.col}`,
    );
  }
};
const loadCodes = (source: string) =>
  diagnosticsOf(() =>
    newGroup({ name: 'g' }).load({ name: 's', source, grants: grants() }),
  );

describe('a call that breaks its mode', () => {
  test.each([
    ['ask feed for post', ['wrong mode 2:3', 'wrong argument count 2:16']],
    ['ask feed to post 1', ['wrong mode 2:3', 'wrong argument 2:20']],
    [
      'ask feed to post "a", "b"',
      ['wrong mode 2:3', 'wrong argument count 2:15'],
    ],
    // Two codes at one token come in the catalogue's order.
    [
      'tell feed\n    post and wait\n  end tell',
      ['wrong argument count 3:5', 'wrong mode 3:5'],
    ],
  ])('%s', (line, diagnostics) => {
    expect(loadCodes(`on go\n  ${line}\nend go`)).toEqual(diagnostics);
  });
});

describe('a `use` line', () => {
  // Compiled against a `post` it asks for with no argument.
  const declarations: GrantDecls = {
    feed: { post: { mode: 'immediate', ask: 'for', args: [] } },
  };

  test('reports every diagnostic the call would get in the Script', () => {
    const g = newGroup({ name: 'g' });
    g.addLibrary(
      compileLibrary(
        {
          name: 'news',
          version: '1',
          source: 'on share\n  ask feed for post\nend share',
        },
        [],
        declarations,
      ),
    );
    try {
      g.load({ name: 's', source: '\nuse share from news', grants: grants() });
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
        [
          'wrong argument count',
          2,
          1,
          'wrong argument count: feed.post at news:2:3',
        ],
        ['wrong mode', 2, 1, 'wrong mode: feed.post at news:2:3'],
      ]);
    }
  });
});
