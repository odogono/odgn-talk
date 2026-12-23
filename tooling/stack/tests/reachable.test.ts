import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { coreVersions, operationUses, type SemanticNode } from '@northtalk/ts';
import { hover } from '../src/lsp/features';
import { readManifest } from '../src/lsp/manifest';
import { analyzeWorkspace } from '../src/lsp/workspace';
import { reachableFrom, type ReachUnit } from '../src/reachable';

const uri = 'file:///workspace/main.talk';
const manifest = readManifest({
  kind: 'test',
  version: '1',
  language: coreVersions.language,
  grants: [
    {
      name: 'store',
      capability: 'store',
      operations: [
        {
          name: 'load',
          mode: 'suspending',
          args: ['any'],
          result: 'any',
          errors: [{ code: 'not found' }, { code: 'too busy' }],
        },
        { name: 'peek', mode: 'immediate', args: ['any'], result: 'any' },
        {
          name: 'save',
          mode: 'fire-and-forget',
          args: ['any'],
          command: true,
        },
      ],
    },
    {
      name: 'console',
      capability: 'console',
      operations: [{ name: 'write', mode: 'fire-and-forget', args: ['any'] }],
    },
  ],
  libraries: [],
  messages: [],
  objects: [],
});

type Options = {
  broken?: boolean;
  libraries?: Record<string, string>;
  manifest?: typeof manifest | null;
};
/** The hover on `at`'s first occurrence, from the summary's first line on. */
const summary = (text: string, at: string, options: Options = {}) => {
  const given = options.manifest === undefined ? manifest : options.manifest;
  const all = analyzeWorkspace(
    [
      { uri, text },
      ...Object.entries(options.libraries ?? {}).map(([library, text]) => ({
        uri: `file:///workspace/${library}.talk`,
        library,
        text,
      })),
    ],
    given,
  );
  if (!options.broken) {
    for (const analysis of all.values()) {
      expect(
        analysis.diagnostics.filter(d => d.severity === 1).map(d => d.message),
      ).toEqual([]);
    }
  }
  const offset = text.indexOf(at);
  expect(offset).toBeGreaterThanOrEqual(0);
  const value = hover(all, all.get(uri)!, offset, given)?.contents.value ?? '';
  const lines = value.split('\n');
  const start = lines.findIndex(l =>
    /^(Operations|May suspend|Sends, not followed|May call more)\b/.test(l),
  );
  const end = lines.findIndex((l, i) => i > start && l === '');
  return start < 0
    ? undefined
    : lines.slice(start, end < 0 ? undefined : end).join('\n');
};
const lines = (...all: string[]) => all.join('\n');

describe('Reachable Operations in hover (#2634)', () => {
  test('direct calls in every spelling, once each, with declared errors', () => {
    const source = lines(
      'on go x',
      '  say x',
      '  ask store to load x and wait',
      '  ask store to load x and wait',
      '  ask store to peek x into y',
      '  tell store',
      '    save y',
      '  end tell',
      '  save x',
      'end go',
    );
    expect(summary(source, 'go')).toBe(
      lines(
        'Operations:',
        '  console.write',
        '  store.load (errors: not found, too busy)',
        '  store.peek',
        '  store.save',
        'May suspend:',
        '  store.load (lines 3, 4)',
      ),
    );
  });

  test('through calls by Name, by the shortest path', () => {
    const source = lines(
      'use saveReport from events',
      'on go x',
      '  first x',
      '  saveReport x and wait',
      '  second x',
      'end go',
      'on first x',
      '  second x',
      'end first',
      'on second x',
      '  put peeked(x) into y',
      'end second',
      'function peeked x',
      '  ask store to peek x',
      '  return it',
      'end peeked',
    );
    const libraries = {
      events: lines(
        'on saveReport r',
        '  writeAll r and wait',
        'end saveReport',
        'on writeAll r',
        '  ask store to load r and wait',
        'end writeAll',
      ),
    };
    const expected = lines(
      'Operations:',
      '  store.load, via events.saveReport → writeAll (errors: not found, too busy)',
      '  store.peek, via second → peeked',
      'May suspend:',
      '  store.load, via events.saveReport → writeAll',
    );
    expect(summary(source, 'go', { libraries })).toBe(expected);
    // A call and an import show the declaration's own summary.
    expect(summary(source, 'saveReport', { libraries })).toBe(
      lines(
        'Operations:',
        '  store.load, via writeAll (errors: not found, too busy)',
        'May suspend:',
        '  store.load, via writeAll',
      ),
    );
    expect(summary(source, 'peeked', { libraries })).toBe(
      'Operations:\n  store.peek',
    );
  });

  test("a Library's Host Command is an Operation when a manifest names it", () => {
    const source = 'use keep from events\non go x\n  keep x\nend go\n';
    const libraries = { events: 'on keep x\n  save x\nend keep\n' };
    expect(summary(source, 'go', { libraries })).toBe(
      'Operations:\n  store.save, via events.keep',
    );
    expect(summary(source, 'go', { libraries, manifest: null })).toBe(
      'Operations: none\nSends, not followed:\n  save, up the Message Path, or a Host Command, via events.keep',
    );
  });

  test("a Library's Host Commands keep their place among its Operations", () => {
    const source = 'use keep from events\non go x\n  keep x\nend go\n';
    const libraries = {
      events: 'on keep x\n  save x\n  say x\nend keep\n',
    };
    expect(summary(source, 'go', { libraries })).toBe(
      'Operations:\n  store.save, via events.keep\n  console.write, via events.keep',
    );
  });

  test('recursion ends, and a catch-all hides nothing', () => {
    const source = lines(
      'on ping x',
      '  pong x',
      'end ping',
      'on pong x',
      '  try',
      '    say x',
      '    ping x',
      '  catch e',
      '    save x',
      '  end try',
      'end pong',
    );
    expect(summary(source, 'ping')).toBe(
      'Operations:\n  console.write, via pong\n  store.save, via pong',
    );
    expect(summary(source, 'pong')).toBe(
      'Operations:\n  console.write\n  store.save',
    );
  });

  test('says none for a Handler, and nothing for a function', () => {
    const source =
      'on go x\n  put double(x) into y\nend go\nfunction double x\n  return x * 2\nend double\n';
    expect(summary(source, 'go')).toBe('Operations: none');
    expect(summary(source, 'double')).toBeUndefined();
  });

  test('every Clause of a Handler counts, and so does a Fallback Handler', () => {
    const source = lines(
      'on handle {type: "a"}',
      '  say "a"',
      'end handle',
      'on handle {type: "b"}',
      '  wait 1 s',
      'end handle',
      'on any message m',
      '  save m',
      '  wait 2 s -- a while',
      'end any message',
    );
    expect(summary(source, 'handle')).toBe(
      'Operations:\n  console.write\nMay suspend:\n  wait 1 s (line 5)',
    );
    const fallback =
      'Operations:\n  store.save\nMay suspend:\n  wait 2 s (line 9)';
    expect(summary(source, 'any message')).toBe(fallback);
    expect(summary(source, 'message m')).toBe(fallback);
  });
});

/** `go` hands `argument` down to `map` through two functions. */
const handsOn = (argument: string) =>
  lines(
    'use map from list',
    'on go x',
    `  put outer(x, ${argument}) into y`,
    'end go',
    'function outer xs, f',
    '  return inner(xs, f)',
    'end outer',
    'function inner xs, f',
    '  return map(xs, f)',
    'end inner',
  );
/** `go` makes this call of a Library's `apply`, which calls its `cb`. */
const applied = (call: string, head: string) =>
  summary(`use apply from lib\non go x\n  put ${call} into y\nend go\n`, 'go', {
    libraries: {
      lib: `function apply ${head}\n  return cb(x)\nend apply\n`,
    },
  });
/** `go` gives `work`, with this head and body, a Lambda. */
const givesWork = (head: string, body: string) =>
  `on go x\n  work ${head.startsWith('[') ? '[given: 1]' : 'given: 1'}\nend go\non work ${head}\n  ${body}\nend work\n`;

describe('Function Values', () => {
  test('a Lambda or a named function made into a value is marked', () => {
    const source = lines(
      'on go x',
      '  put given',
      '    say x',
      '    wait 1 s',
      '  end given into later',
      '  put loud into other',
      'end go',
      'function loud',
      '  ask store to peek 1',
      '  return it',
      'end loud',
    );
    // The Lambda's Suspension Point isn't the Handler's.
    expect(summary(source, 'go')).toBe(
      lines(
        'Operations:',
        '  console.write, in a Function Value',
        '  store.peek, in a Function Value, via loud',
      ),
    );
  });

  test('a call is shown before the same Operation in a Function Value', () => {
    const source = lines(
      'on go x',
      '  put given: loud() into later',
      '  put (given: 1) into other',
      '  put quiet() into y',
      'end go',
      'function quiet',
      '  return loud()',
      'end quiet',
      'function loud',
      '  ask store to peek 1',
      '  return it',
      'end loud',
    );
    expect(summary(source, 'go')).toBe(
      'Operations:\n  store.peek, via quiet → loud',
    );
  });

  test('a Library that calls what it is given is followed', () => {
    const use = 'use map from list\n';
    const go = (body: string, params = 'x') =>
      `${use}on go ${params}\n  ${body}\nend go\nfunction twice n\n  return n * 2\nend twice\n`;
    expect(summary(go('put map(x, given n: n * 2) into y'), 'go')).toBe(
      'Operations: none',
    );
    expect(summary(go('put map(x, twice) into y'), 'go')).toBe(
      'Operations: none',
    );
    expect(summary(go('put map(x, f) into y', 'x, f'), 'go')).toBe(
      'Operations: none found\nMay call more: passes f to list.map, which calls it (line 3)',
    );
    expect(summary(go('put twice into f\n  put map(x, f) into y'), 'go')).toBe(
      'Operations: none found\nMay call more: passes f to list.map, which calls it (line 4)',
    );
  });

  test('a parameter handed on is asked about one level up', () => {
    expect(summary(handsOn('given n: n'), 'go')).toBe('Operations: none');
    expect(summary(handsOn('the f of x'), 'go')).toBe(
      'Operations: none found\nMay call more: passes the f of x to outer, which calls it (line 3)',
    );
    expect(summary(handsOn('given n: n'), 'outer')).toBe(
      'May call more: passes f to inner, which calls it (line 6)',
    );
  });

  test('a parameter that is written, or destructured, is unknown', () => {
    expect(summary(givesWork('f', 'put f() into y'), 'go')).toBe(
      'Operations: none',
    );
    expect(
      summary(givesWork('f', 'put f() into y\n  put 1 into f'), 'go'),
    ).toContain('calls the Function Value f (line 5), via work');
    expect(summary(givesWork('[f]', 'put f() into y'), 'go')).toContain(
      'calls the Function Value f (line 5), via work',
    );
  });

  test("a default is the callee's, in its own source", () => {
    const left = 'Operations: none found\nMay call more: ';
    expect(applied('apply(x)', 'x, cb = [1]')).toBe(
      `${left}calls the default of cb, [1] (lib.talk line 1), via lib.apply`,
    );
    expect(applied('apply(x, given n: n)', 'x, cb = [1]')).toBe(
      'Operations: none',
    );
    expect(applied('apply(x)', 'x, cb = given n: n')).toBe('Operations: none');
  });

  test('a named function called from elsewhere has unknown arguments', () => {
    const source = lines(
      'use map from list',
      'on go x',
      '  put map(x, apply) into y',
      'end go',
      'function apply f',
      '  return f()',
      'end apply',
    );
    expect(summary(source, 'go')).toBe(
      'Operations: none found\nMay call more: calls the Function Value f (line 6), in a Function Value, via apply',
    );
  });

  test('a chained call and a waiting call through a value', () => {
    const source =
      'on go f, m\n  f(1) and wait\n  put (the k of m)(2) into y\nend go\n';
    expect(summary(source, 'go')).toBe(
      lines(
        'Operations: none found',
        'May suspend:',
        '  f(1) (line 2)',
        'May call more:',
        '  calls the Function Value f (line 2)',
        '  calls a Function Value, (the k of m) (line 3)',
      ),
    );
  });
});

describe('Sends, suspension and what is missing', () => {
  test('sends are listed, with their receivers, and never followed', () => {
    const source = lines(
      'on go x',
      '  send work with x to me',
      '  send work with x to me',
      '  send to board: move x to 3',
      '  send (x) with 1 to me and wait',
      '  shout x',
      '  relay x',
      'end go',
      'on relay x',
      '  send done to archive',
      'end relay',
      'on work x',
      '  say x',
      'end work',
    );
    const expected = (climb: string) =>
      lines(
        'Operations: none',
        'May suspend:',
        '  send (x) to me (line 5)',
        'Sends, not followed:',
        '  work to me',
        '  move … to … to board',
        '  (x) to me',
        `  shout, ${climb}`,
        '  done to archive, via relay',
      );
    expect(summary(source, 'go')).toBe(expected('up the Message Path'));
    expect(summary(source, 'go', { manifest: null })).toBe(
      expected('up the Message Path, or a Host Command'),
    );
  });

  test('a guard keeps a string that looks like a comment', () => {
    const source =
      'on go x\n  wait for ready where x = "a--b  c" -- not this\nend go\n';
    expect(summary(source, 'go')).toContain(
      'May suspend:\n  wait for ready where x = "a--b  c" (line 2)',
    );
  });

  test("a Join waits at its end, not at its members' calls", () => {
    const source = lines(
      'on go x',
      '  wait for all',
      '    ask store to load 1 and wait',
      '    ask store to load 2 and wait',
      '  end wait',
      '  wait for ready',
      'end go',
    );
    expect(summary(source, 'go')).toContain(
      'May suspend:\n  wait for all (line 2)\n  wait for ready (line 6)',
    );
  });

  test('an unreadable Library, an unknown Name and broken source are said', () => {
    const missing = lines(
      'use fetchIt, total from gone',
      'on go x',
      '  fetchIt x',
      '  put total(x) into y',
      '  put lost(x) into z',
      'end go',
    );
    expect(summary(missing, 'go x', { broken: true })).toBe(
      lines(
        'Operations: none found',
        'May call more:',
        "  calls fetchIt from gone, whose source can't be read (line 3)",
        "  calls total from gone, whose source can't be read (line 4)",
        "  calls lost, which doesn't resolve (line 5)",
      ),
    );
    // One used as a value may be called too, wherever it goes.
    const value = lines(
      'use loud from gone',
      'use map from list',
      'on go x',
      '  put loud into later',
      '  put map(x, loud) into y',
      'end go',
    );
    expect(summary(value, 'go x', { broken: true })).toBe(
      "Operations: none found\nMay call more: uses loud from gone, whose source can't be read (line 4)",
    );
    const source =
      'use saveIt from events\non go x\n  say x\n  saveIt x\nend go\n';
    const libraries = {
      events: 'on saveIt x\n  put x into into y\n  save x\nend saveIt\n',
    };
    expect(summary(source, 'go', { broken: true, libraries })).toBe(
      lines(
        'Operations:',
        '  console.write',
        '  store.save, via events.saveIt',
        'May call more: events.talk has syntax errors',
      ),
    );
  });

  test('agrees with the checker and the loader over the repository', () => {
    const root = resolve(import.meta.dir, '../../..');
    const files = ['corpus', 'impl/ts/examples', 'spec', 'docs', 'tooling']
      .flatMap(dir => [
        ...new Bun.Glob(`${dir}/**/*.talk`).scanSync({ cwd: root }),
      ])
      .filter(file => !file.includes('node_modules'));
    let handlers = 0;
    const wrong: string[] = [];
    for (const file of files) {
      const all = analyzeWorkspace(
        [{ uri, text: readFileSync(resolve(root, file), 'utf8') }],
        null,
        { load: false },
      );
      const { checked, diagnostics, document } = all.get(uri)!;
      if (!checked.ok || diagnostics.some(d => d.severity === 1)) {
        continue;
      }
      const unit = (
        root: SemanticNode,
        text: string,
        maySuspend: readonly string[] = [],
      ): ReachUnit => ({ broken: false, label: file, maySuspend, root, text });
      const home = unit(
        checked.tree.root,
        document.text,
        checked.tree.maySuspend,
      );
      const own = new Set<string>();
      for (const binding of checked.tree.scopes[0]!.bindings) {
        const { importedFrom, kind, name } = binding;
        if ((kind !== 'handler' && kind !== 'function') || importedFrom) {
          continue;
        }
        const found = reachableFrom(home, kind, name, {
          command: () => undefined,
          library: library => {
            const analysis = all.library(library);
            return (
              analysis &&
              unit(analysis.checked.tree.root, analysis.document.text)
            );
          },
        })!;
        for (const o of found.operations) {
          own.add(`${o.grant}.${o.operation}`);
        }
        if (kind === 'handler') {
          handlers++;
          if (found.points.length > 0 !== home.maySuspend.includes(name)) {
            wrong.push(`${file}: ${name} suspends`);
          }
        }
      }
      const fallback = reachableFrom(home, 'handler', 'any message', {
        command: () => undefined,
        library: () => undefined,
      });
      for (const o of fallback?.operations ?? []) {
        own.add(`${o.grant}.${o.operation}`);
      }
      // The loader's list, which every declaration's together must cover.
      for (const use of operationUses(checked.tree.root)) {
        if (!own.has(`${use.capability}.${use.operation}`)) {
          wrong.push(`${file}: ${use.capability}.${use.operation}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(handlers).toBeGreaterThan(1000);
  }, 20_000);
});
