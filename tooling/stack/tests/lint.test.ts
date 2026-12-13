import { describe, expect, test } from 'bun:test';
import {
  checkSource,
  coreVersions,
  list,
  newGroup,
  num,
  parseInstant,
  parseSourceRecovering,
  text,
  type Value,
} from '@northtalk/ts';
import { formatSource } from '../src/format';
import { createWorkspace } from '../src/lsp/workspace';
import {
  lint,
  lintSyntax,
  lintCatalogue,
  readManifest,
  idiomEdit,
  type HostManifest,
  type LintOptions,
} from '../src/lint';
import {
  commandManifest,
  fixtureManifest,
  fixtures,
  labelledCommandManifest,
} from './fixtures';

for (const { id, positive, negative, options } of fixtures) {
  describe(`${id}: ${positive.split('\n')[1] ?? positive}`, () => {
    test('flags the positive fixture', () => {
      expect(parseSourceRecovering(positive).diagnostics).toEqual([]);
      expect(
        lint(positive, { ...options, profile: 'beginner' }).lints.some(
          item => item.id === id,
        ),
      ).toBe(true);
    });
    test('leaves the negative fixture alone', () => {
      expect(parseSourceRecovering(negative).diagnostics).toEqual([]);
      expect(
        lint(negative, { ...options, profile: 'beginner' }).lints.some(
          item => item.id === id,
        ),
      ).toBe(false);
    });
  });
}

test('ships forty-five implemented catalogue entries', () => {
  expect(lintCatalogue).toHaveLength(45);
  expect(lintCatalogue.every(item => item.status === 'implemented')).toBe(true);
  expect(new Set(lintCatalogue.map(item => item.id)).size).toBe(45);
});

test('the Host or user selects the profile; default is standard', () => {
  const source = 'on demo\nend';
  expect(lint(source).lints).toEqual([]);
  expect(lint(source, { profile: 'standard' }).lints).toEqual([]);
  expect(lint(source, { profile: 'beginner' }).lints).toMatchObject([
    {
      id: 'prefer-explicit-end',
      level: 'warning',
      span: { start: 8, end: 11, line: 2, col: 1 },
    },
  ]);
});

test('a standalone comment suppresses only its id on the next physical line', () => {
  const source =
    'on demo\nwait for all\n-- lint: ignore plain-send-in-join\nsend ping to me\nsend ping to me\nend wait\nend demo';
  expect(
    lint(source)
      .lints.filter(item => item.id === 'plain-send-in-join')
      .map(item => item.span.line),
  ).toEqual([5]);
  expect(
    lint(source.replace('-- lint:', 'say 1 -- lint:')).lints.filter(
      item => item.id === 'plain-send-in-join',
    ),
  ).toHaveLength(2);
  expect(
    lint(
      source.replace('send ping to me\nsend', '\nsend ping to me\nsend'),
    ).lints.filter(item => item.id === 'plain-send-in-join'),
  ).toHaveLength(2);
  expect(
    lint(
      source.replace('plain-send-in-join\nsend', 'advanced-construct\nsend'),
    ).lints.filter(item => item.id === 'plain-send-in-join'),
  ).toHaveLength(2);
});

test('continues linting after errors without advice on malformed expressions', () => {
  const source =
    'on demo\nput "bad" + as instant into x\nput {length: 1} into x\nend demo';
  const result = lint(source);
  expect(result.diagnostics.length).toBeGreaterThan(0);
  expect(result.lints.map(item => item.id)).toEqual(['key-shadows-property']);
  expect(lintSyntax(parseSourceRecovering(source).tree)).toEqual(result.lints);
});

test('Join context stops at Lambda bodies and conditional context starts inside the Join', () => {
  const source =
    'on demo\nwait for all\nput given\nsend ping to me\nend given into fn\nif true then\nwait for all\nsend ping to me and wait\nend wait\nend if\nend wait\nend demo';
  expect(lint(source).lints).toEqual([]);
});

test('bare endings suggest the matching names and keywords', () => {
  const source =
    'on demo\nput given x\nreturn x\nend into fn\nwait for all\nend\nend';
  expect(
    lint(source, { profile: 'beginner' }).lints.map(item => item.message),
  ).toEqual([
    'Write end given to show which block ends here.',
    'Write end wait to show which block ends here.',
    'Write end demo to show which block ends here.',
  ]);
});

test('lints do not alter Core acceptance', () => {
  const source =
    'on demo\nput {length: 1} into x\nput "bad" as instant into x\nend demo';
  const before = checkSource(source);
  expect(before.ok).toBe(true);
  expect(lint(source).lints).toHaveLength(2);
  expect(checkSource(source)).toEqual(before);
  const trace: string[] = [];
  const group = newGroup({
    name: 'lint-test',
    trace: line => trace.push(line),
  });
  expect(() => group.load({ name: 'demo', source })).not.toThrow();
  const loadedTrace = [...trace];
  lint(source);
  expect(trace).toEqual(loadedTrace);
});

test('case advice requires a literal operand and does not apply to emptiness or kind tests', () => {
  const source =
    'on demo\nif length("Ann") = 3 then say 1\nif "Ann" is empty then say 1\nif "Ann" is a text then say 1\nend demo';
  expect(lint(source, { profile: 'beginner' }).lints).toEqual([]);
});

test('case advice covers ordering', () => {
  expect(
    lint('on demo\nif name < "Ann" then say 1\nend demo', {
      profile: 'beginner',
    }).lints.map(item => item.id),
  ).toEqual(['suggest-ignoring-case']);
});

test('case advice covers the English comparison words, except `does not match`', () => {
  const source = [
    'on demo',
    'if name does not contain "Ann" then say 1',
    'if name comes before "Ann" then say 1',
    'if name is at least "Ann" then say 1',
    'if name does not match "Ann" then say 1',
    'end demo',
  ].join('\n');
  expect(
    lint(source, { profile: 'beginner' }).lints.map(
      item => `${item.id} ${item.span.start}`,
    ),
  ).toEqual([
    `suggest-ignoring-case ${source.indexOf('does')}`,
    `suggest-ignoring-case ${source.indexOf('comes')}`,
    `suggest-ignoring-case ${source.indexOf('is at')}`,
  ]);
});

test('binary exponentiation is not a pin, and Binary builds are Beginner Surface', () => {
  const source =
    'on demo <<data: (2 ^ 3) bytes>>\nput <<n as uint16>> into x\nend demo';
  expect(lint(source, { profile: 'beginner' }).lints).toEqual([]);
});

test('profile levels, rendered wording and spans match the catalogue for every emitted Lint', () => {
  for (const { positive } of fixtures) {
    for (const profile of ['beginner', 'standard'] as const) {
      for (const item of lint(positive, { profile }).lints) {
        const entry = lintCatalogue.find(entry => entry.id === item.id)!;
        expect(entry[profile]).toBe(item.level);
        expect(item.message).not.toMatch(/{[a-z]+}/);
        expect(
          positive.slice(item.span.start, item.span.end).length,
        ).toBeGreaterThan(0);
      }
    }
  }
});

test('suppression works with CRLF, indentation and the last line of a file', () => {
  const source = 'on demo\r\n  -- lint: ignore prefer-explicit-end\r\nend';
  expect(lint(source, { profile: 'beginner' }).lints).toEqual([]);
});

test('comments and blank lines use the physical Join line threshold', () => {
  const body = '-- comment\n\n'.repeat(11);
  expect(
    lint(`on demo\nwait for all\n${body}end wait\nend demo`).lints,
  ).toMatchObject([
    {
      id: 'long-join-body',
      message:
        'This Join body spans 22 source lines. Consider keeping it within 20 lines.',
    },
  ]);
});

test('every grammar Advanced tag is exercised and supplies its beginner wording', async () => {
  const { advancedTags } = await import('../src/generated/lints');
  const advice = fixtures.flatMap(
    ({ positive }) => lint(positive, { profile: 'beginner' }).lints,
  );
  for (const tag of advancedTags) {
    expect(
      advice.some(
        item =>
          item.id === 'advanced-construct' &&
          item.message.includes(tag.construct) &&
          item.message.includes(tag.beginner),
      ),
    ).toBe(true);
  }
});

test("a tell block's bare ending is advised, and its waiting line in a conditional Join", () => {
  const block = 'on demo\ntell canvas\nfill "red"\nend\nend demo';
  expect(lint(block, { profile: 'beginner' }).lints).toMatchObject([
    { id: 'prefer-explicit-end', span: { line: 4, col: 1 } },
  ]);
  expect(
    lint(block.replace('\nend\nend demo', '\nend tell\nend demo'), {
      profile: 'beginner',
    }).lints,
  ).toEqual([]);
  expect(
    lint(
      'on demo\nwait for all\nif ready then\ntell feed\nfetch "a" and wait\nend tell\nend if\nend wait\nend demo',
    ).lints.map(item => [item.id, item.span.line]),
  ).toContainEqual(['conditional-join-member', 5]);
});

test("a Timeout Block's bare ending is advised as `end timeout`", () => {
  const block = 'on demo\nwith timeout of 1 s\nwait 1 s\nend\nend demo';
  expect(lint(block, { profile: 'beginner' }).lints).toMatchObject([
    {
      id: 'prefer-explicit-end',
      span: { line: 4, col: 1 },
      message: expect.stringContaining('end timeout'),
    },
  ]);
  expect(
    lint(block.replace('\nend\nend demo', '\nend timeout\nend demo'), {
      profile: 'beginner',
    }).lints,
  ).toEqual([]);
});

test('recovering nodes retain bare endings and advice in later blocks', () => {
  const source =
    'on demo\nif true then\nput + into x\nend\nput {length: 3} into x\nend';
  expect(
    lint(source, { profile: 'beginner' }).lints.map(item => item.id),
  ).toEqual([
    'prefer-explicit-end',
    'key-shadows-property',
    'prefer-explicit-end',
  ]);
});

test('suppression uses comments, not directive-looking text', () => {
  const source =
    'on demo\nsay "-- lint: ignore key-shadows-property"\nput {length: 3} into x\nend demo';
  expect(lint(source).lints.map(item => item.id)).toEqual([
    'key-shadows-property',
  ]);
});

test('deep edited expressions lint without a native-stack limit', () => {
  const source = `on demo\nput ${'('.repeat(1200)}"bad"${')'.repeat(1200)} as instant into x\nend demo`;
  expect(lint(source).lints.map(item => item.id)).toEqual([
    'unconvertible-literal',
  ]);
});

test('an error inside a Lambda body leaves its valid sibling statements available', () => {
  const source =
    'on demo\nput given\nput + into x\nput {length: 3} into x\nend given into fn\nend demo';
  expect(lint(source).lints.map(item => item.id)).toEqual([
    'key-shadows-property',
  ]);
});

const clause = (pattern: string) => `on demo ${pattern}\nend demo\n`;
const script = (body: string) => `on demo m\n${body}\nend demo`;
const caught = (body: string) =>
  `script variable count = 0\non demo flag\ntry\n${body}\ncatch e\nsay e\nend try\nend demo`;
const join = (receiver: string, waiting = ' and wait') =>
  `on demo\nwait for all\nsend ping to ${receiver}${waiting}\nend wait\nend demo`;
const advice = (source: string, id: string) =>
  lint(source).lints.filter(l => l.id === id);

test('clause coverage respects arity, guards and structural restrictions', () => {
  for (const [earlier, later, expected] of [
    ['_', '1', true],
    ['x', 'x, y', false],
    ['1', '2', false],
    ['1', '1', true],
    ['{key: x}', '{key: 1, other: 2}', true],
    ['{key: 1}', '{key: x}', false],
    ['[x, ...rest]', '[1, 2]', true],
    ['[x]', '[1, 2]', false],
    ['x where false', '1', false],
    ['x is a text', 'n is a number', false],
    ['{key: x} is a map', '{key: 1}', false],
    ['x', 'n is a number', true],
    ['^limit', '^limit', false],
  ] as const) {
    const source =
      'script variable limit = 1\n' + clause(earlier) + clause(later);
    expect(parseSourceRecovering(source).diagnostics).toEqual([]);
    expect(advice(source, 'unreachable-clause').length > 0).toBe(expected);
  }
});

const tryWithCatches = (...catches: string[]) =>
  `on demo\ntry\nsay 1\n${catches.map(c => `${c}\nsay 2\n`).join('')}end try\nend demo`;

test('a catch after a same-try catch-all is unreachable (#2474)', () => {
  const recovery = 'catch {code: "x"} before unwind';
  for (const [catches, expected] of [
    [['catch e', recovery], 1],
    [['catch _', recovery], 1],
    [['catch e', 'catch {code: "x"}'], 1],
    [['catch e', recovery, 'catch f'], 2],
    [['catch e where e is a map', recovery], 0],
    [[recovery, 'catch e'], 0],
    [['catch e before unwind', 'catch {code: "x"}'], 0],
    [['catch {code: "x"}', 'catch e'], 0],
  ] as const) {
    const source = tryWithCatches(...catches);
    expect(parseSourceRecovering(source).diagnostics).toEqual([]);
    expect(advice(source, 'unreachable-catch').length).toBe(expected);
  }
  const [only] = advice(
    tryWithCatches('catch _', `${recovery} where true`),
    'unreachable-catch',
  );
  expect(only!.message).toBe('An earlier catch-all _ always accepts first.');
  const source = tryWithCatches('catch e', `${recovery} where true`);
  const [found] = advice(source, 'unreachable-catch');
  expect(source.slice(found!.span.start, found!.span.end)).toBe(
    `${recovery} where true`,
  );
  // An empty last catch ends before `end try`.
  const empty = tryWithCatches('catch e').replace(
    'end try',
    'catch f\nend try',
  );
  const [bare] = advice(empty, 'unreachable-catch');
  expect(empty.slice(bare!.span.start, bare!.span.end)).toBe('catch f');
  // A catch-all in a callee is a deliberate barrier, reported in hover.
  const callee =
    'function risky\ntry\nsay 1\ncatch e\nsay 2\nend try\nend risky\n' +
    `on demo\ntry\nrisky()\n${recovery}\nsay 3\nend try\nend demo`;
  expect(advice(callee, 'unreachable-catch')).toEqual([]);
});

test('pin advice applies to destructuring bindings, not function parameters or reads', () => {
  const source =
    'script variable count = 0\nfunction f count\nreturn count\nend f\non demo\nlet [count] be [1]\nput count into x\nend demo';
  expect(advice(source, 'pin-trap').map(l => l.span.line)).toEqual([6]);
  // The Core's name-clash diagnostic remains authoritative and separate.
  expect(
    checkSource(source).diagnostics.some(d => d.code === 'name clash'),
  ).toBe(true);
  expect(lint(source).diagnostics).toEqual([]);
});

test('key emptiness advice distinguishes properties, known keys and reassignment', () => {
  for (const [body, expected] of [
    ["if m's title is empty then say 1", true],
    ['if the length of m is empty then say 1', false],
    ['if the "length" of m is empty then say 1', true],
    ['if the "title" of m is nothing then say 1', false],
    ['put {title: ""} into m\nif the "title" of m is empty then say 1', false],
    [
      'put {title: ""} into m\nput {} into m\nif the "title" of m is empty then say 1',
      true,
    ],
    [
      'put {title: ""} into m\nif true then put {} into m\nif the "title" of m is empty then say 1',
      true,
    ],
    ['if the ("title") of m is empty then say 1', true],
  ] as const) {
    const source = script(body);
    expect(parseSourceRecovering(source).diagnostics).toEqual([]);
    expect(advice(source, 'is-empty-on-missing-key').length > 0).toBe(expected);
  }
  expect(
    lint('on demo\nif the "title" of window is empty then say 1\nend demo', {
      manifest: { ...fixtureManifest, objects: ['window'] },
    }).lints,
  ).toEqual([]);
});

test('caught-error advice follows branch order and stops at exits and Lambda bodies', () => {
  for (const [body, expected] of [
    ['put 1 into count\nput 1 / 0 into x', true],
    ['put 1 into count', false],
    ['put 1 into local\nthrow {code: "oops"}', false],
    ['put 1 into count\nreturn\nthrow {code: "oops"}', false],
    [
      'if flag then\nput 1 into count\nelse\nthrow {code: "oops"}\nend if',
      false,
    ],
    ['if flag then put 1 into count\nthrow {code: "oops"}', true],
    [
      'put given\nput 1 into count\nthrow {code: "oops"}\nend given into fn',
      false,
    ],
    [
      'put 1 into count\nput given\nthrow {code: "oops"}\nend given into fn',
      false,
    ],
  ] as const) {
    const source = caught(body);
    expect(parseSourceRecovering(source).diagnostics).toEqual([]);
    expect(advice(source, 'try-write-before-fail').length > 0).toBe(expected);
  }
  expect(
    advice(
      'script variable count = 0\non demo\ntry\nput 1 into count\nthrow {code: "oops"}\nfinally\nsay count\nend try\nend demo',
      'try-write-before-fail',
    ),
  ).toEqual([]);
});

test('self-Join advice requires waiting members and every receiving clause to opt out', () => {
  for (const policy of ['queued', 'dropping', 'replacing']) {
    const clauses = `on ping, ${policy}\nend ping\n`;
    expect(advice(clauses + join('me'), 'serialised-self-join')).toHaveLength(
      1,
    );
    expect(advice(clauses + join('other'), 'serialised-self-join')).toEqual([]);
    expect(advice(clauses + join('me', ''), 'serialised-self-join')).toEqual(
      [],
    );
    expect(
      advice(
        clauses + 'on ping x\nend ping\n' + join('me'),
        'serialised-self-join',
      ),
    ).toEqual([]);
  }
  expect(advice(join('me'), 'serialised-self-join')).toEqual([]);
  // A computed name can't tell which message it sends (ADR 0057).
  expect(
    advice(
      'on ping, queued\nend ping\n' +
        'on demo\nwait for all\nsend ("ping") to me and wait\nend wait\nend demo',
      'serialised-self-join',
    ),
  ).toEqual([]);
});

test('binding advice keeps original spans, profiles, adjacency and recovery', () => {
  const source =
    'constant min = 1\r\non demo\r\nput + into x\r\n-- lint: ignore shadows-builtin\r\nput 1 into y\r\nend demo';
  const result = lint(source);
  expect(result.diagnostics.length).toBeGreaterThan(0);
  expect(result.lints).toMatchObject([
    {
      id: 'shadows-builtin',
      level: 'hint',
      span: { start: 9, end: 12, line: 1, col: 10 },
    },
  ]);
  expect(lint('-- lint: ignore shadows-builtin\n' + source).lints).toEqual([]);
  expect(lint(source, { profile: 'beginner' }).lints[0]!.level).toBe('warning');
});

test('unknown-message is manifest-only and respects suppression and Library context', () => {
  const source = 'on other\nend other';
  expect(lint(source).lints).toEqual([]);
  expect(lint(source, { manifest: fixtureManifest }).lints).toMatchObject([
    { id: 'unknown-message', level: 'hint' },
  ]);
  expect(
    lint('-- lint: ignore unknown-message\n' + source, {
      manifest: fixtureManifest,
    }).lints,
  ).toEqual([]);
  expect(
    lint(source, {
      manifest: fixtureManifest,
      checkOptions: { unit: 'library' },
    }).lints,
  ).toEqual([]);
});

test('a Fallback Handler is no message for unknown-message, and names its own end', () => {
  const source = 'on any message m\nend';
  expect(lint(source, { manifest: fixtureManifest }).lints).toEqual([]);
  expect(
    lint(source, { profile: 'beginner' }).lints.map(l => l.message),
  ).toEqual([expect.stringContaining('any message')]);
});

test('fallback-routes-known reads the head pattern and either side of `is`', () => {
  const handlers = 'on ping\nend ping\non move a to b\nend move\n';
  for (const [clause, expected] of [
    ['on any message {name: "ping"}', 1],
    ['on any message {name: "move:to:", args: a}', 1],
    ['on any message m where "ping" is the name of m', 1],
    ['on any message m\n  if the name of m is "ping" then return 1', 1],
    ['on any message {name: "pong"}', 0],
    ['on any message m where the name of n is "ping"', 0],
  ] as const) {
    expect(
      advice(`${handlers}${clause}\nend any message`, 'fallback-routes-known'),
    ).toHaveLength(expected);
  }
});

test('key presence guards and immutable map constants make emptiness tests safe', () => {
  for (const source of [
    'constant m = {title: ""}\non demo\nif the "title" of m is empty then say 1\nend demo',
    'on demo m\nif "title" is in the keys of m then\nif the "title" of m is empty then say 1\nend if\nend demo',
    'on demo m\nif "title" is in the keys of m and the "title" of m is empty then say 1\nend demo',
  ]) {
    expect(advice(source, 'is-empty-on-missing-key')).toEqual([]);
  }
  expect(
    advice(
      'on demo m\nif "title" is in the keys of m or the "title" of m is empty then say 1\nend demo',
      'is-empty-on-missing-key',
    ),
  ).toHaveLength(1);
  expect(
    advice(
      'on demo m\nif "title" is in the keys of m then\nput {} into m\nif the "title" of m is empty then say 1\nend if\nend demo',
      'is-empty-on-missing-key',
    ),
  ).toHaveLength(1);
});

test('nested caught-error analysis emits one piece of advice per original write', () => {
  const source =
    'script variable count = 0\non demo\ntry\ntry\nput 1 into count\nthrow {code: "oops"}\ncatch e\nthrow e\nend try\ncatch e\nsay e\nend try\nend demo';
  expect(advice(source, 'try-write-before-fail')).toHaveLength(1);
});

test('manifest Library imports and supplied checker bindings use the same advice', () => {
  const source = 'use smallest as min from custom\non demo\nsay min\nend demo';
  const manifest = {
    ...fixtureManifest,
    libraries: [{ name: 'custom', source: 'constant smallest = 1' }],
  };
  const parsed = parseSourceRecovering(source);
  const checked = checkSource(source, {
    libraries: { custom: { smallest: 'constant' } },
  });
  expect(checked.tree).not.toBeNull();
  const standalone = lintSyntax(parsed.tree, { manifest });
  expect(standalone.map(l => l.id)).toEqual(['shadows-builtin']);
  expect(
    lintSyntax(parsed.tree, { manifest, bindings: checked.tree! }),
  ).toEqual(standalone);
});

test('key presence proofs expire across calls in a conjunction or enclosing condition', () => {
  const head =
    'script variable m = {title: ""}\nfunction clear\nput {} into m\nreturn true\nend clear\non demo\n';
  for (const body of [
    'if "title" is in the keys of m and clear() and the "title" of m is empty then say 1',
    'if "title" is in the keys of m and clear() then\nif the "title" of m is empty then say 1\nend if',
  ]) {
    const source = head + body + '\nend demo';
    expect(checkSource(source).ok).toBe(true);
    expect(advice(source, 'is-empty-on-missing-key')).toHaveLength(1);
  }
});

test('caught-error analysis carries writes through finally and loop back edges', () => {
  for (const body of [
    'try\nput 1 into count\nfinally\nthrow {code: "oops"}\nend try',
    'try\nput 1 into count\nreturn\nfinally\nthrow {code: "oops"}\nend try',
    'repeat 2 times\nput 1 / count into x\nput 0 into count\nend repeat',
    'repeat 2 times\nput 1 into count\nexit repeat\nend repeat\nthrow {code: "oops"}',
  ]) {
    const source = caught(body).replace('count = 0', 'count = 1');
    expect(checkSource(source).ok).toBe(true);
    expect(advice(source, 'try-write-before-fail')).toHaveLength(1);
  }
  for (const body of [
    'repeat 2 times\nput 1 into count\nexit repeat\nend repeat',
    'repeat 2 times\nput 1 into count\nnext repeat\nend repeat',
    'repeat 1 times\nput 1 / count into x\nput 0 into count\nend repeat',
  ]) {
    const source = caught(body).replace('count = 0', 'count = 1');
    expect(checkSource(source).ok).toBe(true);
    expect(advice(source, 'try-write-before-fail')).toEqual([]);
  }
});

test('finally keeps returning writes separate from the live successor', () => {
  const source = caught(
    'try\nif flag then\nput 1 into count\nreturn\nend if\nfinally\nput 1 into local\nend try\nthrow {code: "oops"}',
  );
  expect(checkSource(source).ok).toBe(true);
  expect(advice(source, 'try-write-before-fail')).toEqual([]);
});

test('key presence guards outside loops expire on a mutating back edge', () => {
  const source =
    'on demo m\nif "title" is in the keys of m then\nrepeat 2 times\nif the "title" of m is empty then say 1\nput {} into m\nend repeat\nend if\nend demo';
  expect(checkSource(source).ok).toBe(true);
  expect(advice(source, 'is-empty-on-missing-key')).toHaveLength(1);
  expect(
    advice(source.replace('2 times', '1 times'), 'is-empty-on-missing-key'),
  ).toEqual([]);
  expect(
    advice(
      'on demo m\nrepeat 2 times\nif "title" is in the keys of m then\nif the "title" of m is empty then say 1\nend if\nput {} into m\nend repeat\nend demo',
      'is-empty-on-missing-key',
    ),
  ).toEqual([]);
});

test('collecting advice respects profiles, suppression, splices and shadowing', () => {
  const source =
    'on demo\nput [] into acc\nrepeat 2 times\nput 1 after acc\nend repeat\nend demo';
  expect(lint(source).lints.filter(l => l.id === 'suggest-collecting')).toEqual(
    [],
  );
  expect(
    lint(source, { profile: 'beginner' }).lints.filter(
      l => l.id === 'suggest-collecting',
    ),
  ).toMatchObject([{ level: 'hint', span: { line: 3, col: 1 } }]);
  for (const negative of [
    source.replace('repeat 2', '-- lint: ignore suggest-collecting\nrepeat 2'),
    source.replace('put 1 after', 'put ...[1] after'),
    source.replace(
      'put 1 after acc',
      'put given acc\nput 1 after acc\nend given into f',
    ),
    source.replace('repeat 2 times', 'repeat for each acc in [1]'),
    source.replace('put [] into acc', 'put [] into item 1 of acc'),
    'script variable acc = []\n' + source,
  ]) {
    expect(
      lint(negative, { profile: 'beginner' }).lints.filter(
        l => l.id === 'suggest-collecting',
      ),
    ).toEqual([]);
  }
});

const whose = (text: string, profile?: 'beginner') =>
  lint(text, profile ? { profile } : {}).lints.filter(
    l => l.id === 'suggest-whose',
  );

test('whose advice needs list filter, one plain parameter and a valid condition', () => {
  const source =
    'use filter from list\non demo orders\nput filter(orders, given o: the amount of o > 1) into big\nend demo';
  expect(whose(source)).toEqual([]);
  expect(whose(source, 'beginner')).toMatchObject([
    {
      level: 'hint',
      span: { line: 3, col: 5 },
      message:
        'Consider `every item of … whose …`, with `it` for o, in place of `filter` and a Lambda.',
    },
  ]);
  for (const negative of [
    source.replace('put filter', '-- lint: ignore suggest-whose\nput filter'),
    source.replace('given o:', 'given o, i:'),
    source.replace('given o:', 'given [o]:'),
    source.replace('> 1)', '> f(1))') + '\nfunction f x\nreturn x\nend f',
    source.replace('> 1)', '> it)'),
    source.replace('> 1)', '> 1 and [given p: p] is not empty)'),
    source.replace(
      'given o: the amount of o > 1)',
      'given o\nreturn the amount of o > 1\nend given)',
    ),
    source.replace('use filter from list', 'use filter from mine'),
  ]) {
    expect(whose(negative, 'beginner')).toEqual([]);
  }
});

const spliceAdvice = (source: string) =>
  lint(source, { profile: 'beginner' }).lints.filter(
    l => l.id === 'suggest-list-splice',
  );
const appendScript = (body: string) =>
  `on demo xs, f\nput [] into acc\n${body}\nend demo`;

test('list-splice advice recognizes literals, local aliases and collecting targets', () => {
  for (const source of [
    appendScript('put ([1, 2]) after acc'),
    appendScript('put [] after acc'),
    appendScript('if true then put [1, 2] after acc'),
    appendScript(
      'put [1] into values\nput values into copy\nput copy after acc',
    ),
    appendScript(
      'put [1] into values\nput given: values into read\nread()\nput values after acc',
    ),
    'constant values = [1]\n' + appendScript('put values after acc'),
    appendScript(
      'repeat 2 times collecting 1 into values\nend repeat\nput values after acc',
    ),
    appendScript(
      'repeat 2 times collecting 1 into values\nput values after acc\nend repeat',
    ),
    appendScript(
      'repeat 2 times\nput [1] into values\nput values after acc\nend repeat',
    ),
  ]) {
    expect(checkSource(source).ok).toBe(true);
    expect(spliceAdvice(source)).toHaveLength(1);
  }
});

test('list-splice advice uses the imported list export identity and return kind', () => {
  for (const [name, args] of [
    ['zip', 'xs, xs'],
    ['unique', 'xs'],
    ['reverse', 'xs'],
    ['flatten', 'xs'],
    ['sort', 'xs'],
    ['sortBy', 'xs, f'],
    ['sortWith', 'xs, f'],
    ['filter', 'xs, f'],
    ['map', 'xs, f'],
    ['partition', 'xs, f'],
  ]) {
    const source =
      `use ${name} as makeList from list\n` +
      appendScript(`put makeList(${args}) into values\nput values after acc`);
    expect(checkSource(source).ok).toBe(true);
    expect(spliceAdvice(source)).toHaveLength(1);
  }
  for (const [name, args] of [
    ['sum', 'xs'],
    ['average', 'xs'],
    ['reduce', 'xs, f, 0'],
    ['group', 'xs, f'],
    ['any', 'xs, f'],
    ['all', 'xs, f'],
    ['find', 'xs, f'],
    ['indexOf', 'xs, 1'],
  ]) {
    const source =
      `use ${name} from list\n` +
      appendScript(`put ${name}(${args}) after acc`);
    expect(checkSource(source).ok).toBe(true);
    expect(spliceAdvice(source)).toEqual([]);
  }
  const source =
    'use reverse from list\n' + appendScript('put reverse(xs) after acc');
  expect(spliceAdvice(source)).toHaveLength(1);
  expect(
    lint(source, {
      profile: 'beginner',
      checkOptions: { libraries: { list: { reverse: 'function' } } },
    }).lints.filter(l => l.id === 'suggest-list-splice'),
  ).toEqual([]);
  expect(
    lint(source, {
      profile: 'beginner',
      manifest: {
        ...fixtureManifest,
        libraries: [
          {
            name: 'list',
            source: 'function reverse xs\nreturn 0\nend reverse',
          },
        ],
      },
    }).lints.filter(l => l.id === 'suggest-list-splice'),
  ).toEqual([]);
  expect(
    spliceAdvice(
      'function reverse xs\nreturn 0\nend reverse\n' +
        appendScript('put reverse(xs) after acc'),
    ),
  ).toEqual([]);
});

test('list-splice advice drops uncertain values and respects control flow and Lambda scopes', () => {
  for (const source of [
    appendScript('put xs after acc'),
    appendScript('put ...[1] after acc'),
    appendScript('put 1 after acc'),
    appendScript('put "text" after acc'),
    appendScript('put [1] before acc'),
    appendScript(
      'put [1] into values\nput 0 into values\nput values after acc',
    ),
    appendScript(
      'put [1] into values\nif true then put 0 into values\nput values after acc',
    ),
    appendScript('if true then put [1] into values\nput values after acc'),
    appendScript(
      'put [1] into values\nrepeat 2 times\nput values after acc\nput 0 into values\nend repeat',
    ),
    appendScript(
      'repeat for each x in xs\nput xs after acc\nput x after acc\nend repeat',
    ),
    appendScript(
      'put [1] into values\nput given values: values into f\nput f(0) after acc',
    ),
    appendScript(
      'put [1] into values\nput given values\nput [] into localAcc\nput values after localAcc\nend given into g',
    ),
    appendScript('f(xs)\nput it after acc'),
    appendScript(
      'repeat 2 times collecting 1 into values\nend repeat\nput 0 into values\nput values after acc',
    ),
    'script variable values = [1]\n' + appendScript('put values after acc'),
  ]) {
    expect(checkSource(source).ok).toBe(true);
    expect(spliceAdvice(source)).toEqual([]);
  }
});

test('list-splice advice keeps positions, profiles, suppression and error recovery', () => {
  const source = appendScript('  put [1, 2] after acc');
  expect(
    lint(source).lints.filter(l => l.id === 'suggest-list-splice'),
  ).toEqual([]);
  expect(spliceAdvice(source)).toMatchObject([
    {
      level: 'hint',
      span: { start: source.indexOf('put [1'), line: 3, col: 3 },
    },
  ]);
  expect(
    spliceAdvice(
      source.replace(
        '  put [1',
        '-- lint: ignore suggest-list-splice\n  put [1',
      ),
    ),
  ).toEqual([]);
  expect(spliceAdvice(source.replaceAll('\n', '\r\n'))).toMatchObject([
    { span: { line: 3, col: 3 } },
  ]);
  const broken = appendScript('put [1, +] after acc\nput [2] after acc');
  expect(lint(broken).diagnostics.length).toBeGreaterThan(0);
  expect(spliceAdvice(broken)).toMatchObject([{ span: { line: 4, col: 1 } }]);
});

const race = (body: string, profile: 'beginner' | 'standard' = 'standard') =>
  lint(`on demo k, n\n${body}\nend demo`, { profile }).lints.filter(
    l => l.id === 'store-race',
  );

test('store-race follows a read through locals to a set of the same key and Grant', () => {
  expect(
    race(
      'ask s to get "best"\nput it + 1 into best\nask s to set "best", best',
    ),
  ).toMatchObject([
    {
      level: 'warning',
      message:
        'Another Script can change "best" between this get and set. Use increment or swap to update it in one call.',
      span: { line: 4, col: 10 },
    },
  ]);
  expect(
    race('ask s to get "best"\nask s to set "best", it + 1', 'beginner'),
  ).toMatchObject([{ level: 'hint' }]);
  // The same binding as the key, unchanged in between.
  expect(race('ask s to get k\nask s to set k, it')).toHaveLength(1);
  for (const safe of [
    // Another key, another Grant, or a key binding written in between.
    'ask s to get "best"\nask s to set "other", it',
    'ask s to get "best"\nask t to set "best", it',
    'ask s to get k\nput "x" into k\nask s to set k, it',
    // A value that doesn't come from the read.
    'ask s to get "best"\nask s to set "best", n',
    'ask s to get "best"\nput it into v\nput n into v\nask s to set "best", v',
    // A later `ask` replaces `it`.
    'ask s to get "best"\nask s for keys\nask s to set "best", it',
    // The atomic Operations.
    'ask s to increment "best", n',
    // A nested Lambda is its own context.
    'ask s to get "best"\nput given\nask s to set "best", it\nend given into f',
    '-- lint: ignore store-race\nask s to set "best", 1\nask s to get "best"',
  ]) {
    expect(race(safe)).toEqual([]);
  }
  expect(
    race(
      'ask s to get "best"\nput [it] into v\n-- lint: ignore store-race\nask s to set "best", v',
    ),
  ).toEqual([]);
  // Taint flows through a chunk write into its base.
  expect(
    race(
      'put [] into v\nask s to get "best"\nput it into item 1 of v\nask s to set "best", v',
    ),
  ).toHaveLength(1);
});

const sql = (
  body: string,
  options: { manifest?: HostManifest; profile?: 'beginner' | 'standard' } = {},
) =>
  lint(`constant TABLE = "users"\non demo k, n\n${body}\nend demo`, {
    profile: 'standard',
    ...options,
  }).lints.filter(l => l.id === 'interpolated-sql');
const grantOf = (capability: string) => ({
  ...fixtureManifest,
  capabilities: new Map([['db', capability]]),
});

test('interpolated-sql flags Interpolated Text and & from a non-Constant as SQL', () => {
  const source = 'ask db to query `SELECT * FROM users WHERE id = ${k}`, []';
  expect(sql(source)).toMatchObject([
    {
      level: 'warning',
      message:
        'Values joined into SQL text can change the statement. Bind them as parameters, with ? or :name placeholders.',
      span: { line: 3, col: 17 },
    },
  ]);
  expect(sql(source, { profile: 'beginner' })).toMatchObject([
    { level: 'warning' },
  ]);
  for (const flagged of [
    // A hole flags whatever it holds, a Constant included.
    'ask db to change `DELETE FROM ${TABLE}`, []',
    'ask db to query "SELECT * FROM users WHERE id = " & k, []',
    'ask db to change "DELETE FROM " & TABLE & " WHERE id = " & k, []',
    'ask db to query ("SELECT * FROM " & TABLE) & " LIMIT " & n, []',
    'ask db to query "SELECT * FROM t WHERE x = " & the upper of k, []',
    'tell db\n  query "SELECT * FROM t WHERE x = " & k, []\nend tell',
  ]) {
    expect(sql(flagged)).toHaveLength(1);
  }
  for (const safe of [
    // Plain and raw-fenced literals, Constants, and text built from them.
    'ask db to query "SELECT * FROM users WHERE id = ?", [k]',
    'ask db to query `SELECT * FROM users`, []',
    'ask db to query """\nSELECT * FROM t WHERE x = ${k}\n""", []',
    'ask db to query TABLE, []',
    'ask db to query "SELECT * FROM " & TABLE & " LIMIT " & 10, []',
    // Interpolated params are bound, not spliced.
    'ask db to query "SELECT * FROM users WHERE id = ?", [`${k}`]',
    // A local holding SQL is not followed.
    'ask db to query k, []',
    // Other Operations.
    'ask db to get "a" & k',
    '-- lint: ignore interpolated-sql\nask db to query "SELECT " & k, []',
  ]) {
    expect(sql(safe)).toEqual([]);
  }
  const built = 'ask db to query "SELECT " & k, []';
  expect(sql(built, { manifest: grantOf('sqlite') })).toHaveLength(1);
  expect(sql(built, { manifest: grantOf('search') })).toEqual([]);
});

test('property Lints read the Owner Kind and well-known objects from the manifest', () => {
  const manifest = readManifest({
    kind: 'door',
    version: '1',
    language: coreVersions.language,
    grants: [],
    libraries: [],
    messages: [{ name: 'demo', args: [], receivers: [] }],
    objectKinds: [
      {
        name: 'door',
        props: [
          { name: 'portal', shape: 'text' },
          { name: 'locked', shape: 'boolean', readOnly: true },
        ],
      },
    ],
    objects: [{ name: 'front', kind: 'door' }],
    ownerKind: 'door',
  });
  const source = [
    'on demo',
    ' set the locked of me to true',
    ' set the portal of front to the colour of me',
    ' put the number of elements of me into n',
    'end demo',
  ].join('\n');
  expect(lint(source, { manifest }).lints.map(l => [l.id, l.message])).toEqual([
    [
      'read-only-property',
      "The Host Manifest declares door's locked read-only, so this set fails.",
    ],
    ['unknown-property', "The Host Manifest's door has no property colour."],
  ]);
  expect(lint(source).lints).toEqual([]);
  expect(
    lint(source, { manifest: { ...manifest, ownerKind: undefined } }).lints,
  ).toEqual([]);
  expect(
    lint(source, { manifest, checkOptions: { unit: 'library' } }).lints,
  ).toEqual([]);
});

const suggestMatch = (text: string, profile?: 'beginner') =>
  lint(text, profile ? { profile } : {}).lints.filter(
    l => l.id === 'suggest-match',
  );

test('match advice needs three branches comparing one name with literals', () => {
  const source = [
    'on paint c',
    'if c = "red" then',
    'say 1',
    'else if "green" is c then',
    'say 2',
    'else if c = 3 then',
    'say 3',
    'else',
    'say 4',
    'end if',
    'end paint',
  ].join('\n');
  expect(suggestMatch(source)).toEqual([]);
  expect(suggestMatch(source, 'beginner')).toMatchObject([
    {
      level: 'hint',
      span: { line: 2, col: 1 },
      message:
        'Each branch compares c with a value. Consider `match c` with a `when` for each value.',
    },
  ]);
  for (const negative of [
    source.replace(
      'if c = "red"',
      '-- lint: ignore suggest-match\nif c = "red"',
    ),
    source.replace('else if c = 3 then\nsay 3\n', ''),
    source.replace('c = 3', 'd = 3'),
    source.replace('c = 3', 'c > 3'),
    source.replace('c = 3', 'c is not 3'),
    source.replace('c = 3', 'c = d'),
    source.replace('c = 3', 'c = 3 ignoring case'),
    source.replace('c = 3', 'c = 3 or c = 4'),
    source.replace('c = 3', 'the length of c = 3'),
  ]) {
    expect(suggestMatch(negative, 'beginner')).toEqual([]);
  }
});

const chain = (name: string) =>
  [
    `if ${name} = 1 then`,
    'say 1',
    `else if ${name} = 2 then`,
    'say 2',
    `else if ${name} = 3 then`,
    'say 3',
    'end if',
  ].join('\n');

const handler = (name: string, head = 'on demo') =>
  `${head}\n${chain(name)}\nend demo`;

test('match advice needs a subject the Script holds a value in', () => {
  for (const variable of [
    handler('n', 'on demo n'),
    `on demo\nput 2 into n\n${chain('n')}\nend demo`,
    `script variable n = 0\n${handler('n')}`,
  ]) {
    expect(suggestMatch(variable, 'beginner')).toHaveLength(1);
  }
  for (const constant of [
    `constant size = 2\n${handler('size')}`,
    handler('pi'),
  ]) {
    expect(suggestMatch(constant, 'beginner')).toEqual([]);
  }
});

// The source after applying the first `id` Lint's rewrite, if it has one.
const rewrite = (source: string, id: string) => {
  const advice = lint(source, { profile: 'beginner' }).lints.find(
    l => l.id === id,
  );
  const edit =
    advice &&
    idiomEdit(
      parseSourceRecovering(source).tree,
      source,
      id,
      advice.span.start,
    );
  return (
    edit && source.slice(0, edit.start) + edit.newText + source.slice(edit.end)
  );
};
const rewriteMatch = (source: string) => rewrite(source, 'suggest-match');
const answer = async (source: string, arg: Value) => {
  const group = newGroup({ name: 'g' });
  const reply = group.load({ name: 's', source }).request({
    name: 'pick',
    args: [arg],
  });
  group.pump(parseInstant('2026-10-29T09:00:00Z'));
  return (await reply.result).toString();
};

test('the match rewrite formats cleanly and answers as the if chain did', async () => {
  const source = [
    'on pick c',
    '  if c = "red" then',
    '    return "warm" -- a comment stays',
    '',
    '  else if "green" is c then',
    '    if c is "green" then return "cool"',
    '  else if c = 3 then',
    '    return "three"',
    '  else',
    '    return "other"',
    '  end if',
    'end pick',
  ].join('\n');
  const rewritten = rewriteMatch(source)!;
  expect(rewritten).toBe(
    [
      'on pick c',
      '  match c',
      '    when "red" then',
      '      return "warm" -- a comment stays',
      '',
      '    when "green" then',
      '      if c is "green" then return "cool"',
      '    when 3 then',
      '      return "three"',
      '    else',
      '      return "other"',
      '  end match',
      'end pick',
    ].join('\n'),
  );
  expect(formatSource(rewritten)).toMatchObject({ source: rewritten });
  expect(suggestMatch(rewritten, 'beginner')).toEqual([]);
  const answers = [text('red'), text('green'), num(3), text('blue')].map(
    async arg => [await answer(source, arg), await answer(rewritten, arg)],
  );
  expect(await Promise.all(answers)).toEqual([
    ['"warm"', '"warm"'],
    ['"cool"', '"cool"'],
    ['"three"', '"three"'],
    ['"other"', '"other"'],
  ]);
  // A bare ending stays bare, and only the chain's own lines move.
  expect(rewriteMatch(source.replace('end if', 'end'))).toEndWith(
    '  end\nend pick',
  );
  // A head that doesn't end its line has no safe layout to rewrite.
  expect(
    rewriteMatch(
      source.replace('else\n    return "other"', 'else return "other"'),
    ),
  ).toBeUndefined();
});

const idiomLints = (source: string, id: string) =>
  lint(source, { profile: 'beginner' }).lints.filter(l => l.id === id);
const pickHandler = (body: string) => `on pick c\n${body}\nend pick`;
// Each rewrite must answer `pick` as the original did, for every argument.
const answersMatch = async (source: string, id: string, args: Value[]) => {
  const rewritten = rewrite(source, id)!;
  expect(idiomLints(rewritten, id)).toEqual([]);
  const answers = await Promise.all(
    args.map(async arg => [
      await answer(source, arg),
      await answer(rewritten, arg),
    ]),
  );
  for (const [before, after] of answers) {
    expect(after).toBe(before!);
  }
  return rewritten;
};

test('arithmetic advice needs a variable on the left of one operator', async () => {
  const source = pickHandler('put c + 2 into c\nreturn c');
  expect(lint(source).lints.map(l => l.id)).not.toContain(
    'suggest-arithmetic-command',
  );
  expect(idiomLints(source, 'suggest-arithmetic-command')).toMatchObject([
    {
      level: 'hint',
      span: { line: 2, col: 1 },
      message: 'Consider `add … to c`, which changes c in place.',
    },
  ]);
  for (const [from, to] of [
    ['c + 2', 'add 2 to c'],
    ['c - (1 + 1)', 'subtract (1 + 1) from c'],
    ['c * 3', 'multiply c by 3'],
    ['c / 4', 'divide c by 4'],
  ] as const) {
    const each = source.replace('c + 2', from);
    expect(
      await answersMatch(each, 'suggest-arithmetic-command', [num(8)]),
    ).toBe(pickHandler(`${to}\nreturn c`));
  }
  for (const negative of [
    source.replace('c + 2', '2 + c'),
    source.replace('c + 2', 'c + 2 + 3'),
    source.replace('c + 2', 'c mod 2'),
    source.replace('into c', 'into d'),
    source.replace('into c', 'after c'),
    `constant c = 1\non pick d\nput c + 2 into c\nend pick`,
  ]) {
    expect(idiomLints(negative, 'suggest-arithmetic-command')).toEqual([]);
  }
});

test('membership advice needs three literal comparisons of one name', async () => {
  const source = pickHandler(
    'if c = "a" or "b" is c or c = 3 then return "listed"\nreturn "not"',
  );
  expect(idiomLints(source, 'suggest-is-in')).toMatchObject([
    {
      level: 'hint',
      span: { line: 2, col: 4 },
      message:
        'Consider `c is in […]`, listing the values, in place of comparing c with each one.',
    },
  ]);
  expect(
    await answersMatch(source, 'suggest-is-in', [
      text('a'),
      text('b'),
      num(3),
      text('c'),
    ]),
  ).toBe(
    pickHandler('if c is in ["a", "b", 3] then return "listed"\nreturn "not"'),
  );
  for (const negative of [
    source.replace(' or c = 3', ''),
    source.replace('c = 3', 'd = 3'),
    source.replace('c = 3', 'c = d'),
    source.replace('c = 3', 'c is not 3'),
    source.replace('or c = 3', 'and c = 3'),
    source.replace('c = 3', 'c = 3 ignoring case'),
  ]) {
    expect(idiomLints(negative, 'suggest-is-in')).toEqual([]);
  }
});

test('otherwise advice needs a Nothing test choosing what one put writes', async () => {
  const args = [text('given'), text(''), num(0)];
  const either = pickHandler(
    'put the name of {} into missing\nif c = 0 then put missing into c\nif c is nothing then\n  put "none" into label\nelse\n  put c into label\nend if\nreturn label',
  );
  expect(idiomLints(either, 'suggest-otherwise')).toMatchObject([
    {
      span: { line: 4, col: 1 },
      message:
        'Consider `put c otherwise … into label`, which uses the default only when c is Nothing.',
    },
  ]);
  expect(await answersMatch(either, 'suggest-otherwise', args)).toBe(
    pickHandler(
      'put the name of {} into missing\nif c = 0 then put missing into c\nput c otherwise "none" into label\nreturn label',
    ),
  );
  const negated = either
    .replace('c is nothing', 'c is not nothing')
    .replace(
      '"none" into label\nelse\n  put c',
      'c into label\nelse\n  put "none"',
    );
  expect(await answersMatch(negated, 'suggest-otherwise', args)).toBe(
    rewrite(either, 'suggest-otherwise')!,
  );
  const fill = pickHandler(
    'put the name of {} into missing\nif c = 0 then put missing into c\nif c = nothing then put "none" into c\nreturn c',
  );
  expect(await answersMatch(fill, 'suggest-otherwise', args)).toBe(
    pickHandler(
      'put the name of {} into missing\nif c = 0 then put missing into c\nput c otherwise "none" into c\nreturn c',
    ),
  );
  for (const negative of [
    either.replace('put c into label', 'put c into other'),
    either.replace('put c into label', 'put d into label'),
    either.replace('c is nothing', 'c is empty'),
    either.replace(
      '  put "none" into label',
      '  put "none" into label\n  say 1',
    ),
    fill.replace('put "none" into c', 'put "none" into d'),
    fill.replace('c = nothing', 'c <> nothing'),
  ]) {
    expect(idiomLints(negative, 'suggest-otherwise')).toEqual([]);
  }
  // A comment inside the `if` would be lost, so there is no rewrite.
  expect(
    rewrite(either.replace('else', 'else -- keep'), 'suggest-otherwise'),
  ).toBeUndefined();
});

const kinded = (test: string) =>
  pickHandler(`if ${test} then return "yes"\nreturn "no"`);

test('kind advice rewrites kindOf comparisons and flags names kindOf never gives', async () => {
  const args = [num(1), text('a'), text(''), num(0)];
  const source = kinded('kindOf(c) = "number"');
  expect(lint(source).lints).toMatchObject([
    {
      id: 'kindof-comparison',
      level: 'hint',
      span: { line: 2, col: 4 },
      message: 'Consider `… is a number`, which tests the kind directly.',
    },
  ]);
  for (const [from, to] of [
    ['kindOf(c) = "number"', 'c is a number'],
    ['"text" is kindOf(c)', 'c is a text'],
    ['kindOf(c & "") is not "civil date"', 'c & "" is not a civil date'],
    ['kindOf(c) <> "instant"', 'c is not an instant'],
    // An argument that binds looser than a comparison keeps its parentheses.
    ['kindOf(c = 1 or true) = "boolean"', '(c = 1 or true) is a boolean'],
  ] as const) {
    expect(await answersMatch(kinded(from), 'kindof-comparison', args)).toBe(
      kinded(to),
    );
  }
  for (const negative of [
    kinded('kindOf(c) = "Number" ignoring case'),
    kinded('kindOf(c) = kindOf(1)'),
    kinded('kindOf(c) contains "num"'),
    `function kindOf x\nreturn "number"\nend kindOf\n${source}`,
  ]) {
    expect(idiomLints(negative, 'kindof-comparison')).toEqual([]);
  }
  expect(lint(kinded('kindOf(c) = "integer"')).lints).toMatchObject([
    {
      id: 'impossible-kind',
      level: 'warning',
      span: { line: 2, col: 4 },
      message:
        'kindOf never gives "integer", so this comparison always has the same answer. Kinds are named as in chapter 3, such as "number" or "text".',
    },
  ]);
  expect(
    rewrite(kinded('kindOf(c) = "string"'), 'impossible-kind'),
  ).toBeUndefined();
});

test('return advice needs a boolean condition choosing between true and false', async () => {
  const args = [num(1), num(5)];
  for (const [body, value, rewritten] of [
    ['if c > 2 then return true else return false', '…', 'return c > 2'],
    [
      'if c > 2 then\n  return false\nelse\n  return true\nend if',
      'not …',
      'return not c > 2',
    ],
    [
      'if c > 2 and c < 9 then return true\nreturn false',
      '…',
      'return c > 2 and c < 9',
    ],
    [
      'if c > 2 or c = 1 then return false\nreturn true',
      'not (…)',
      'return not (c > 2 or c = 1)',
    ],
    ['if not c = 1 then return true\nreturn false', '…', 'return not c = 1'],
  ] as const) {
    const source = pickHandler(body);
    expect(idiomLints(source, 'if-then-return-bool')).toMatchObject([
      {
        level: 'hint',
        span: { line: 2, col: 1 },
        message: `Consider \`return ${value}\`, since the condition is already true or false.`,
      },
    ]);
    expect(await answersMatch(source, 'if-then-return-bool', args)).toBe(
      pickHandler(rewritten),
    );
  }
  for (const negative of [
    // `if c` raises for a non-boolean, which `return c` would not.
    'if c then return true else return false',
    'if isBig(c) then return true\nreturn false',
    'if c > 2 then return true else return true',
    'if c > 2 then return true\nsay 1\nreturn false',
    'if c > 2 then return true else if c = 1 then return false',
    'if c > 2 then return true\nelse\n  say 1\n  return false\nend if',
    'if c > 2 then return 1 else return 0',
  ]) {
    expect(idiomLints(pickHandler(negative), 'if-then-return-bool')).toEqual(
      [],
    );
  }
  expect(
    rewrite(
      pickHandler('if c > 2 then return true -- big\nreturn false'),
      'if-then-return-bool',
    ),
  ).toBeUndefined();
});

test('word operator advice spells >=, <= and <> in words', async () => {
  const source = pickHandler('if c >= 3 then return "big"\nreturn "small"');
  expect(lint(source).lints.map(l => l.id)).not.toContain(
    'suggest-word-operator',
  );
  expect(idiomLints(source, 'suggest-word-operator')).toMatchObject([
    {
      level: 'hint',
      span: { line: 2, col: 6 },
      message: 'Consider `is at least`, which reads the same as `>=`.',
    },
  ]);
  const args = [num(2), num(3), num(4), text('3')];
  for (const [from, to] of [
    ['c >= 3', 'c is at least 3'],
    ['c <= 3', 'c is at most 3'],
    ['c <> 3', 'c is not 3'],
    ['c <> "A" ignoring case', 'c is not "A" ignoring case'],
  ] as const) {
    expect(
      await answersMatch(
        source.replace('c >= 3', from),
        'suggest-word-operator',
        from.startsWith('c >=') || from.startsWith('c <=')
          ? args.slice(0, 3)
          : [...args, text('a')],
      ),
    ).toBe(source.replace('c >= 3', to));
  }
  for (const negative of [
    source.replace('c >= 3', 'c > 3'),
    source.replace('c >= 3', 'c is at least 3'),
    source.replace('c >= 3', 'c <> empty'),
    pickHandler('put 1 into a\nif c <> a then return "big"\nreturn "small"'),
    source.replace('if c', '-- lint: ignore suggest-word-operator\nif c'),
  ]) {
    expect(idiomLints(negative, 'suggest-word-operator')).toEqual([]);
  }
});

test('range loop advice needs a counted while loop that nothing else reads', async () => {
  const source = [
    'on pick c',
    '  put [] into out',
    '  put 1 into i',
    '  repeat while i <= the length of c',
    '    put item i of c after out',
    '    add 1 to i',
    '  end repeat',
    '  return out',
    'end pick',
  ].join('\n');
  expect(lint(source).lints.map(l => l.id)).not.toContain('suggest-range-loop');
  expect(idiomLints(source, 'suggest-range-loop')).toMatchObject([
    {
      level: 'hint',
      span: { line: 3, col: 3 },
      message: 'Consider `repeat for each i in 1..…`, which counts i for you.',
    },
  ]);
  const lists = [list(), list(num(5)), list(num(1), text('b'), num(3))];
  expect(await answersMatch(source, 'suggest-range-loop', lists)).toBe(
    [
      'on pick c',
      '  put [] into out',
      '  repeat for each i in 1..the length of c',
      '    put item i of c after out',
      '  end repeat',
      '  return out',
      'end pick',
    ].join('\n'),
  );
  const literal = source
    .replace('the length of c', '3')
    .replace('put 1 into i', 'put 2 into i')
    .replace('item i of c', 'i * 2');
  expect(
    await answersMatch(
      literal.replace('<=', 'is at most'),
      'suggest-range-loop',
      [num(0)],
    ),
  ).toContain('repeat for each i in 2..3\n');
  for (const negative of [
    source.replace('put 1 into i', 'put 1.5 into i'),
    source.replace('<=', '<'),
    source.replace('the length of c', 'c'),
    source.replace('add 1 to i', 'add 1.5 to i'),
    source.replace('add 1 to i', 'add 0 to i'),
    source.replace('add 1 to i', 'add c to i'),
    source.replace('add 1 to i', 'subtract 1 from i'),
    source.replace(
      '    put item i of c',
      '    put 0 into c\n    put item i of c',
    ),
    source.replace(
      '    put item i of c',
      '    add 1 to i\n    put item i of c',
    ),
    source.replace(
      '    put item i of c',
      '    if i = 2 then next repeat\n    put item i of c',
    ),
    source.replace('return out', 'return i'),
    source.replace('  put 1 into i', '  put 1 into i\n  say i'),
    `${source.replace('the length of c', 'the length of xs')}\nput [] into xs`,
    source.replace(
      '  put 1 into i',
      '  -- lint: ignore suggest-range-loop\n  put 1 into i',
    ),
  ]) {
    expect(idiomLints(negative, 'suggest-range-loop')).toEqual([]);
  }
  // A comment on the removed line withholds the fix.
  expect(
    rewrite(
      source.replace('add 1 to i', 'add 1 to i -- step'),
      'suggest-range-loop',
    ),
  ).toBeUndefined();
});

// A loop counting i from `put` while `test`, ending with `step`.
const counted = (put: string, test: string, step: string) =>
  [
    'on pick c',
    '  put [] into out',
    `  put ${put} into i`,
    `  repeat while ${test}`,
    '    put i * c after out',
    `    ${step}`,
    '  end repeat',
    '  return out',
    'end pick',
  ].join('\n');

test('range loop advice also counts down and by a constant step', async () => {
  const down = [
    'on pick c',
    '  put [] into out',
    '  put the length of c into i',
    '  repeat while i >= 1',
    '    put item i of c after out',
    '    subtract 1 from i',
    '  end repeat',
    '  return out',
    'end pick',
  ].join('\n');
  expect(idiomLints(down, 'suggest-range-loop')).toMatchObject([
    {
      level: 'hint',
      span: { line: 3, col: 3 },
      message:
        'Consider `repeat for each i in the length of c..… by -1`, which counts i for you.',
    },
  ]);
  const lists = [list(), list(num(5)), list(num(1), text('b'), num(3))];
  expect(await answersMatch(down, 'suggest-range-loop', lists)).toBe(
    [
      'on pick c',
      '  put [] into out',
      '  repeat for each i in the length of c..1 by -1',
      '    put item i of c after out',
      '  end repeat',
      '  return out',
      'end pick',
    ].join('\n'),
  );
  // A strict test ends one step in from its literal.
  expect(
    await answersMatch(
      down.replace('i >= 1', 'i > 0'),
      'suggest-range-loop',
      lists,
    ),
  ).toContain('repeat for each i in the length of c..1 by -1\n');
  expect(
    await answersMatch(
      down.replace('i >= 1', 'i is greater than 0'),
      'suggest-range-loop',
      lists,
    ),
  ).toContain('..1 by -1\n');
  // Constant steps either way, from and to literals.
  for (const [put, test, step, head] of [
    ['1', 'i <= 10', 'add 3 to i', '1..10 by 3'],
    ['1', 'i < 10', 'add 3 to i', '1..9 by 3'],
    ['0', 'i is less than 9', 'add 3 to i', '0..8 by 3'],
    ['20', 'i is at least 3', 'subtract 4 from i', '20..3 by -4'],
    ['20', 'i > 3', 'subtract 4 from i', '20..4 by -4'],
    ['0', 'i >= 5', 'subtract 1 from i', '0..5 by -1'],
    ['0', 'i <= 0', 'add 1 to i', '0..0'],
  ] as const) {
    expect(
      await answersMatch(counted(put, test, step), 'suggest-range-loop', [
        num(2),
      ]),
    ).toContain(
      `  repeat for each i in ${head}\n    put i * c after out\n  end repeat`,
    );
  }
  const evens = down
    .replace('the length of c into i', '2 into i')
    .replace('i >= 1', 'i is at most the length of c')
    .replace('subtract 1 from i', 'add 2 to i');
  expect(
    await answersMatch(evens, 'suggest-range-loop', [
      ...lists,
      list(num(1), num(2), num(3), num(4)),
    ]),
  ).toContain('repeat for each i in 2..the length of c by 2\n');
  for (const negative of [
    // The test and the step count in opposite directions.
    counted('1', 'i <= 10', 'subtract 1 from i'),
    counted('10', 'i >= 1', 'add 1 to i'),
    // A strict test against a length, or ending below zero.
    down.replace('i >= 1', 'i > the length of c'),
    counted('5', 'i < 0', 'add 1 to i'),
    counted('1', `i > ${'9'.repeat(34)}`, 'subtract 1 from i'),
    // Steps that aren't positive integer literals.
    down.replace('subtract 1 from i', 'subtract 0 from i'),
    down.replace('subtract 1 from i', 'subtract 1.0 from i'),
    down.replace('subtract 1 from i', 'subtract c from i'),
    // The other soundness guards hold for countdowns too.
    down.replace(
      '    put item i of c',
      '    if i = 2 then next repeat\n    put item i of c',
    ),
    down.replace(
      '    put item i of c',
      '    subtract 1 from i\n    put item i of c',
    ),
    down.replace('return out', 'return i'),
    down.replace('i >= 1', 'i >= 1 ignoring case'),
  ]) {
    expect(idiomLints(negative, 'suggest-range-loop')).toEqual([]);
  }
  // A comment on the removed line withholds the fix.
  expect(
    rewrite(
      down.replace('subtract 1 from i', 'subtract 1 from i -- step'),
      'suggest-range-loop',
    ),
  ).toBeUndefined();
});

test('every-of advice needs a loop over a known list that only filters', async () => {
  const source = [
    'on pick c',
    '  put [c, 8, 1, 12] into xs',
    '  put [] into big',
    '  repeat for each x in xs',
    '    if x > 5 then put x after big',
    '  end repeat',
    '  return big',
    'end pick',
  ].join('\n');
  expect(lint(source).lints.map(l => l.id)).not.toContain('suggest-every-of');
  expect(idiomLints(source, 'suggest-every-of')).toMatchObject([
    {
      level: 'hint',
      span: { line: 3, col: 3 },
      message:
        'Consider `put every item of … whose … into big`, which keeps the items for which the condition holds.',
    },
  ]);
  const args = [num(0), num(9), num(5)];
  expect(await answersMatch(source, 'suggest-every-of', args)).toBe(
    [
      'on pick c',
      '  put [c, 8, 1, 12] into xs',
      '  put every item of xs whose it > 5 into big',
      '  return big',
      'end pick',
    ].join('\n'),
  );
  // A condition led by another name is bracketed, so it isn't a Whose Key;
  // a block `if` and a list literal rewrite too.
  const led = source
    .replace(
      'x > 5 then put x after big',
      'c < x then\n      put x after big\n    end if',
    )
    .replace('for each x in xs', 'for each x in [c, 8, 1, 12]');
  expect(await answersMatch(led, 'suggest-every-of', args)).toContain(
    'put every item of [c, 8, 1, 12] whose (c < it) into big',
  );
  // A shorthand `{x}` keeps its key (ADR 0189).
  const shorthand = source.replace('x > 5', '{x} <> {x: 1}');
  expect(await answersMatch(shorthand, 'suggest-every-of', args)).toContain(
    'put every item of xs whose {x: it} <> {x: 1} into big',
  );
  for (const negative of [
    source.replace('put [c, 8, 1, 12] into xs', 'put "a,b" into xs'),
    source
      .replace('  put [c, 8, 1, 12] into xs\n', '')
      .replace('pick c', 'pick xs'),
    source.replace('put [] into big', 'put [0] into big'),
    source.replace(
      'x > 5 then put x after big',
      'x > 5 then put x * 2 after big',
    ),
    source.replace('x > 5', 'x > the length of big'),
    source.replace('x > 5', 'it > 5'),
    source.replace('x > 5', 'pick(x) > 5'),
    source.replace('put x after big', 'put x after big else put x before big'),
    source.replace('return big', 'return x'),
    source.replace('    if x > 5', '    say x\n    if x > 5'),
    source.replace('each x in xs', 'each x in xs collecting x into all'),
    source.replace('each x in xs', 'each x in xs counting i'),
    source.replace(
      '  put [] into big',
      '  -- lint: ignore suggest-every-of\n  put [] into big',
    ),
  ]) {
    expect(idiomLints(negative, 'suggest-every-of')).toEqual([]);
  }
});

test('redundant guard advice finds tests the pattern already makes', async () => {
  const source = [
    'on pick c',
    '  match c',
    '    when [a, b] where c is a list and a > 0 then return "pair"',
    '    when {name: n} as m where m is not empty then return n',
    '    when 5 kg where c = 5 kg then return "five"',
    '    when [_, ...] where the length of c = 1 then return "long"',
    '  end match',
    '  return "other"',
    'end pick',
  ].join('\n');
  expect(
    lint(source, { profile: 'standard' })
      .lints.filter(l => l.id === 'redundant-guard')
      .map(l => [l.span.line, l.message]),
  ).toEqual([
    [
      3,
      'The pattern already ensures this value is a list, so this test is always true.',
    ],
    [
      4,
      'The pattern already ensures this value is not empty, so this test is always true.',
    ],
    [
      5,
      'The pattern already ensures this value = 5 kg, so this test is always true.',
    ],
  ]);
  const args = [
    list(num(1), num(2)),
    list(num(-1), num(2)),
    list(num(3)),
    num(5000),
    text('x'),
  ];
  // Each fix keeps the answers, and the last removes the whole Guard.
  let fixed = source;
  for (let i = 0; i < 2; i++) {
    fixed = rewrite(fixed, 'redundant-guard')!;
  }
  fixed = await answersMatch(fixed, 'redundant-guard', args);
  for (const arg of args) {
    expect(await answer(fixed, arg)).toBe(await answer(source, arg));
  }
  expect(fixed).toContain('when [a, b] where a > 0 then');
  expect(fixed).toContain('when {name: n} as m then return n');
  const lines = (each: string) =>
    idiomLints(each, 'redundant-guard').map(l => l.span.line);
  // A list pattern without a rest fixes the length.
  expect(
    lines(
      source.replace(
        '[_, ...] where the length of c = 1',
        '[_, _] where 2 is the length of c',
      ),
    ),
  ).toEqual([3, 4, 5, 6]);
  for (const [line, negative] of [
    [3, source.replace('c is a list', 'c is a map')],
    [3, source.replace('match c', 'match c & ""')],
    [3, source.replace('[a, b] where c', '[c, b] where c')],
    [
      6,
      source.replace(
        '[_, ...] where the length of c = 1',
        '[_] where the length of c = 2',
      ),
    ],
    [5, source.replace('5 kg where c = 5 kg', '5 kg where c = 5')],
    [
      5,
      source
        .replace('match c', 'match c ignoring case')
        .replace('5 kg where c = 5 kg', '"a" where c = "a"'),
    ],
    [4, source.replace('{name: n}', '{}')],
  ] as const) {
    expect(lines(negative)).not.toContain(line);
  }
  expect(
    idiomLints(
      source.replace(
        '    when [a, b]',
        '    -- lint: ignore redundant-guard\n    when [a, b]',
      ),
      'redundant-guard',
    ),
  ).toHaveLength(2);
});

test('unmatched-labelled-command warns on unmatched labelled calls sharing a known base word (ADR 0190)', () => {
  // `say` with `at` suggests Path Access parentheses in both profiles.
  const sayAt = 'on demo product\n  say product at /reviews/2/by\nend demo';
  for (const profile of ['standard', 'beginner'] as const) {
    const items = lint(sayAt, { profile }).lints.filter(
      item => item.id === 'unmatched-labelled-command',
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'unmatched-labelled-command',
      level: 'warning',
      span: { line: 2, col: 3 },
    });
    expect(items[0]!.message).toContain('say at');
    expect(items[0]!.message).toContain('Path Access');
    expect(items[0]!.message).toContain('parentheses');
  }
  expect(
    lint('on demo product\n  say (product at /reviews/2/by)\nend demo').lints,
  ).toEqual([]);

  // `say` with a non-`at` label suggests checking the label or a missing operator/comma.
  const sayWords = 'on demo a, b, c\n  say a b c\nend demo';
  const wordItems = lint(sayWords).lints.filter(
    item => item.id === 'unmatched-labelled-command',
  );
  expect(wordItems).toHaveLength(1);
  expect(wordItems[0]!.message).toContain('missing operator or comma before b');

  // Local Handler sharing its first word (`dock` vs `dock:at:`, `move:to:` vs `move:from:`).
  const localAt =
    'on dock ship\nend dock\non demo ship\n  dock ship at /bay\nend demo';
  expect(
    lint(localAt).lints.find(item => item.id === 'unmatched-labelled-command')
      ?.message,
  ).toContain('Path Access');
  expect(
    lint(
      'on dock ship\nend dock\non dock ship at spot\nend dock\non demo ship\n  dock ship at /bay\nend demo',
    ).lints.filter(item => item.id === 'unmatched-labelled-command'),
  ).toEqual([]);
  const localWrongLabel =
    'on move piece to sq\nend move\non demo piece, sq\n  move piece from sq\nend demo';
  expect(
    lint(localWrongLabel).lints.find(
      item => item.id === 'unmatched-labelled-command',
    )?.message,
  ).toContain('missing operator or comma');

  // Imported Handler from a manifest Library.
  const libManifest: HostManifest = {
    ...fixtureManifest,
    libraries: [{ name: 'helpers', source: 'on log msg\nend log' }],
  };
  expect(
    lint('use log from helpers\non demo err\n  log err at /x\nend demo', {
      manifest: libManifest,
    }).lints.filter(item => item.id === 'unmatched-labelled-command'),
  ).toHaveLength(1);

  // Host Command from manifest and from checkOptions.grants.
  expect(
    lint('on demo card\n  hide card at /x\nend demo', {
      manifest: commandManifest,
    }).lints.filter(item => item.id === 'unmatched-labelled-command'),
  ).toHaveLength(1);
  expect(
    lint('on demo a, b\n  move a from b\nend demo', {
      manifest: labelledCommandManifest,
    }).lints.filter(item => item.id === 'unmatched-labelled-command'),
  ).toHaveLength(1);
  expect(
    lint('on demo a, b\n  move a to b\nend demo', {
      manifest: labelledCommandManifest,
    }).lints.filter(item => item.id === 'unmatched-labelled-command'),
  ).toEqual([]);
  expect(
    lint('on demo a, b\n  ping a at /x\nend demo', {
      checkOptions: {
        grants: {
          net: {
            ping: {
              mode: 'fire-and-forget',
              args: [{ k: 'value' }],
              command: true,
            },
          },
        },
      },
    }).lints.filter(item => item.id === 'unmatched-labelled-command'),
  ).toHaveLength(1);

  // Full Selector declared in Host Manifest messages is not flagged.
  const manifestWithLabelledMsg: HostManifest = {
    ...fixtureManifest,
    messages: [...fixtureManifest.messages, 'dock:at:'],
    messageDecls: new Map([
      ...fixtureManifest.messageDecls,
      [
        'dock:at:',
        { name: 'dock:at:', args: [{ k: 'value' }, { k: 'value' }] },
      ],
    ]),
  };
  expect(
    lint(localAt, { manifest: manifestWithLabelledMsg }).lints.filter(
      item => item.id === 'unmatched-labelled-command',
    ),
  ).toEqual([]);

  // Unknown base word (not `say`, Handler, or Host Command) is left alone.
  expect(
    lint('on demo a, b\n  teleport a at b\nend demo').lints.filter(
      item => item.id === 'unmatched-labelled-command',
    ),
  ).toEqual([]);

  // Malformed labelled call (`say total count`) reports syntax error only, not a spurious lint.
  const broken = lint('on demo total, count\n  say total count\nend demo');
  expect(broken.diagnostics).toHaveLength(1);
  expect(
    broken.lints.filter(item => item.id === 'unmatched-labelled-command'),
  ).toEqual([]);

  // Suppression works on the preceding line.
  expect(
    lint(
      'on demo product\n  -- lint: ignore unmatched-labelled-command\n  say product at /reviews/2/by\nend demo',
    ).lints.filter(item => item.id === 'unmatched-labelled-command'),
  ).toEqual([]);
});

test('label-matches-unit flags Handler Argument Labels matching units.toml (ADR 0190)', () => {
  const source = 'on clamp x min lo max hi\nend clamp';
  const standard = lint(source, { profile: 'standard' }).lints.filter(
    item => item.id === 'label-matches-unit',
  );
  expect(standard).toHaveLength(1);
  expect(standard[0]).toMatchObject({
    id: 'label-matches-unit',
    level: 'hint',
    span: { line: 1, col: 12 },
  });
  expect(standard[0]!.message).toContain('min');
  expect(standard[0]!.message).toContain('parentheses');

  const beginner = lint(source, { profile: 'beginner' }).lints.filter(
    item => item.id === 'label-matches-unit',
  );
  expect(beginner).toHaveLength(1);
  expect(beginner[0]!.level).toBe('warning');

  // Plurals and exact case match units.toml; multiple Unit labels each emit once.
  const multi = 'on move x m y days z L w M q\nend move';
  expect(
    lint(multi)
      .lints.filter(item => item.id === 'label-matches-unit')
      .map(item => [item.span.col, item.message]),
  ).toEqual([
    [11, expect.stringContaining(' m ')],
    [15, expect.stringContaining(' days ')],
    [22, expect.stringContaining(' L ')],
  ]);

  // Call-site labels inside a body are not flagged; Library Handlers are.
  expect(
    lint('on demo\n  scale (3) m 4\nend demo').lints.filter(
      item => item.id === 'label-matches-unit',
    ),
  ).toEqual([]);
  expect(
    lint('on scale x m y\nend scale', {
      checkOptions: { unit: 'library' },
    }).lints.filter(item => item.id === 'label-matches-unit'),
  ).toHaveLength(1);

  // Suppression on the preceding line suppresses the Handler head lint.
  expect(
    lint(
      '-- lint: ignore label-matches-unit\non scale x m y\nend scale',
    ).lints.filter(item => item.id === 'label-matches-unit'),
  ).toEqual([]);
});

// A `try` around `protectedLines`, whose Recovery Catch makes `choices`.
const recovery = (protectedLines: string, choices: string, head = '') =>
  `${head}on go lines, g\ntry\n${protectedLines}\ncatch {code: c} before unwind\n${choices}\nend try\nend go\n`;
const parseRows = `function parseRows lines
  put [] into rows
  repeat for each line in lines
    try
      put line as number after rows
    offer skip
      next repeat
    offer useValue value
      put value after rows
    end try
  end repeat
  return rows
end parseRows
`;
const offerAdvice = (source: string, options: LintOptions = {}) => {
  const result = lint(source, options);
  expect(result.diagnostics).toEqual([]);
  return result.lints
    .filter(l => l.id === 'offer-arity' || l.id === 'unknown-offer')
    .map(l => `${l.id}@${l.span.line}: ${l.message}`);
};

describe('Recovery Offer Lints (#2473)', () => {
  test('an arity no reachable offer of that Name takes, locally or imported', () => {
    expect(
      offerAdvice(
        recovery(
          'put parseRows(lines) into rows',
          'choose offer useValue(1, 2)',
          parseRows,
        ),
      ),
    ).toEqual([
      'offer-arity@18: No reachable useValue offer takes 2 arguments. It is offered with 1 argument.',
    ]);
    const manifest = {
      ...fixtureManifest,
      libraries: [{ name: 'rows', source: parseRows }],
    };
    expect(
      offerAdvice(
        recovery(
          'put parseRows(lines) into rows',
          'if offerAvailable("useValue", 0) then\nchoose offer skip\nend if',
          'use parseRows from rows\n',
        ),
        { manifest },
      ),
    ).toEqual([
      'offer-arity@6: No reachable useValue offer takes no arguments. It is offered with 1 argument.',
    ]);
  });

  test('any reachable offer of that Name and arity is enough', () => {
    expect(
      offerAdvice(
        recovery(
          'put parseRows(lines) into rows',
          'choose offer useValue(1, 2)',
          parseRows,
        ).replace(
          'catch {code: c}',
          'offer useValue a, b\nput a into rows\ncatch {code: c}',
        ),
      ),
    ).toEqual([]);
    expect(
      offerAdvice(
        recovery(
          'put parseRows(lines) into rows',
          'if offerAvailable("useValue", 1) then\nchoose offer useValue(1)\nend if',
          parseRows,
        ),
      ),
    ).toEqual([]);
  });

  test('an offer nothing reachable makes, with the nearest Name', () => {
    expect(
      offerAdvice(
        recovery(
          'put parseRows(lines) into rows',
          'choose offer usevalue(1)\nif offerAvailable("retry") then\nchoose offer skip\nend if',
          parseRows,
        ),
      ),
    ).toEqual([
      'unknown-offer@18: No offer usevalue is reachable from this Recovery Catch. Did you mean useValue?',
      'unknown-offer@19: No offer retry is reachable from this Recovery Catch.',
    ]);
  });

  test('a message adds no offers, so a choice past one is still checked', () => {
    expect(
      offerAdvice(
        recovery(
          'send hello to me\nput parseRows(lines) into rows',
          'choose offer again',
          parseRows,
        ),
      ),
    ).toEqual([
      'unknown-offer@19: No offer again is reachable from this Recovery Catch.',
    ]);
  });

  test('code that calls a Function Value may reach any offer', () => {
    for (const [head, lines] of [
      ['', 'put g(lines) into rows'],
      ['use map from list\n', 'put map(lines, given l: l) into rows'],
    ]) {
      expect(
        offerAdvice(
          recovery(lines!, 'choose offer again\nchoose offer skip(1)', head),
        ),
      ).toEqual([]);
    }
  });

  test('only a literal Name in a Recovery Catch of the same body is checked', () => {
    // A helper's failure chain, a Lambda's, and a Name in a variable are unknown.
    expect(
      offerAdvice(
        `${parseRows}function helper\n  return offerAvailable("nope")\nend helper\n` +
          recovery(
            'put parseRows(lines) into rows',
            'put "nope" into n\nif offerAvailable(n) then\nchoose offer skip\nend if\nput given: offerAvailable("nope") into f',
          ),
      ),
    ).toEqual([]);
  });

  test('a literal is read in parentheses and in any number form', () => {
    expect(
      offerAdvice(
        recovery(
          'put parseRows(lines) into rows',
          [
            'offerAvailable("useValue", 2.0)',
            'offerAvailable("useValue", (0x2))',
            'offerAvailable(("useVaule"), 1)',
          ]
            .map(test => `if ${test} then\nchoose offer skip\nend if`)
            .join('\n'),
          parseRows,
        ),
      ).map(advice => advice.split(':')[0]),
    ).toEqual(['offer-arity@18', 'offer-arity@21', 'unknown-offer@24']);
  });

  test('a choice in an ordinary try inside a Recovery Catch is that catch’s', () => {
    expect(
      offerAdvice(
        recovery(
          'put parseRows(lines) into rows',
          'try\nchoose offer useVaule(1)\nfinally\nput 0 into rows\nend try',
          parseRows,
        ),
      ),
    ).toEqual([
      'unknown-offer@19: No offer useVaule is reachable from this Recovery Catch. Did you mean useValue?',
    ]);
  });

  test('a Recovery Catch’s own failures never see the offers it chooses from', () => {
    // A policy's nested search sees only its own failure chain (chapter 6).
    const policy =
      'try\nput 1 into rows\ncatch {code: d} before unwind\nchoose offer again\nend try';
    expect(
      offerAdvice(
        `on go lines\ntry\ntry\nput 1 into rows\ncatch {code: c} before unwind\n${policy}\nend try\noffer again\nput 0 into rows\nend try\nend go\n`,
      ),
    ).toEqual([
      'unknown-offer@9: No offer again is reachable from this Recovery Catch.',
    ]);
  });

  test('the LSP rechecks a choice when a Library it calls changes its offers', () => {
    const workspace = createWorkspace();
    const main = 'file:///workspace/main.talk';
    const text = recovery(
      'put parseRows(lines) into rows',
      'choose offer useValue(1)',
      'use parseRows from rows\n',
    );
    const offerLints = (library: string) =>
      workspace
        .analyze(
          [
            { uri: main, text },
            {
              uri: 'file:///workspace/rows.talk',
              library: 'rows',
              text: library,
            },
          ],
          null,
          'standard',
        )
        .get(main)!
        .diagnostics.filter(d => d.source === 'northtalk lint')
        .map(d => d.message);
    expect(offerLints(parseRows)).toEqual([]);
    // The same exports, so the Script's check is reused.
    expect(
      offerLints(
        parseRows.replace('offer useValue value', 'offer useValue a, b'),
      ),
    ).toEqual([
      'No reachable useValue offer takes 1 argument. It is offered with 2 arguments.',
    ]);
  });

  test('an offer is checked in a Guard, and suppressed like any Lint', () => {
    const guarded = recovery(
      'put parseRows(lines) into rows',
      'choose offer skip',
      parseRows,
    ).replace(
      'before unwind',
      'before unwind where offerAvailable("useValue", 2)',
    );
    expect(offerAdvice(guarded)).toEqual([
      'offer-arity@17: No reachable useValue offer takes 2 arguments. It is offered with 1 argument.',
    ]);
    expect(
      offerAdvice(
        recovery(
          'put parseRows(lines) into rows',
          '-- lint: ignore unknown-offer\nchoose offer callerOffer',
          parseRows,
        ),
      ),
    ).toEqual([]);
  });
});

test('suggest-every-of ignores stepped repeat for each loops (ADR 0200)', () => {
  const source = [
    'on demo',
    '  put [] into acc',
    '  repeat for each i in 10..1 by -2',
    '    if i > 4 then put i after acc',
    '  end repeat',
    '  return acc',
    'end demo',
  ].join('\n');
  expect(
    lint(source)
      .lints.map(item => item.id)
      .includes('suggest-every-of'),
  ).toBe(false);
});
