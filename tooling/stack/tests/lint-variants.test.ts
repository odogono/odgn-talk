// `missing-variant` (#2633): a `match` on a Tagged Union that misses a Variant.
import { describe, expect, test } from 'bun:test';
import {
  checkSource,
  newGroup,
  parseInstant,
  parseSourceRecovering,
} from '@northtalk/ts';
import { formatSource } from '../src/format';
import { lint } from '../src/lint';
import { lintWorkspace } from '../src/lint-workspace';
import { codeActions } from '../src/lsp/features';
import { analyzeWorkspace } from '../src/lsp/workspace';

const event =
  'shape Event is {type: "invoice", amount: GBP, note: optional text} or {type: "refund", reason: text} or {type: "credit"}';
const lines = (...all: string[]) => all.join('\n');
/** A function matching `e`, an Event, with these branch lines. */
const matching = (branches: string[], shape = event, subject = 'e') =>
  lines(
    shape,
    'function f e is an Event',
    `  match ${subject}`,
    ...branches.map(b => `    ${b}`),
    '  end match',
    'end f',
  );
const found = (source: string) => {
  expect(parseSourceRecovering(source).diagnostics).toEqual([]);
  expect(checkSource(source).ok).toBe(true);
  return lint(source).lints.filter(l => l.id === 'missing-variant');
};
/** The Tags the Lint names, as its message lists them. */
const missing = (source: string) =>
  found(source).map(
    l => /^No branch handles (.*) of \w+\./.exec(l.message)![1],
  );
const invoice = 'when {type: "invoice"} then return 1';
const refund = 'when {type: "refund"} then return 2';
const credit = 'when {type: "credit"} then return 3';

/** The missing Tags when one branch names `tag`, `ignoring case`. */
const folded = (a: string, b: string, tag: string) =>
  missing(
    matching(
      [`when {type: "${tag}"} then return 1`],
      `shape Event is {type: "${a}"} or {type: "${b}"}`,
      'e ignoring case',
    ),
  );
/** A Handler Clause with this head, matching `e`. */
const handler = (head: string) =>
  lines(
    event,
    `on handle ${head}`,
    'match e',
    invoice,
    'end match',
    'end handle',
  );

/** What the Script answers to `pick`. */
const run = async (text: string) => {
  const group = newGroup({ name: 'g' });
  const reply = group
    .load({ name: 's', source: text })
    .request({ name: 'pick', args: [] });
  group.pump(parseInstant('2026-12-23T09:00:00Z'));
  return (await reply.result).toString();
};

const librarySources = (libraries: Record<string, string>) =>
  Object.entries(libraries).map(([library, text]) => ({
    uri: `file:///${library}.talk`,
    library,
    text,
    version: 1,
  }));
/** The Tags missing from `source` beside these Libraries, in the editor. */
const missingWith = (source: string, libraries: Record<string, string>) => {
  const uri = 'file:///main.talk';
  const sources = [{ uri, text: source }, ...librarySources(libraries)];
  const inEditor = analyzeWorkspace(sources, null).get(uri)!;
  const { lints } = lintWorkspace(sources, null).get(uri)!;
  expect(lints).toEqual(inEditor.lints);
  return lints
    .filter(l => l.id === 'missing-variant')
    .map(l => /^No branch handles (.*)\. Add/.exec(l.message)![1]);
};

/** The document after its `missing-variant` quick fix, if it has one. */
const fix = (source: string, libraries: Record<string, string> = {}) => {
  const uri = 'file:///main.talk';
  const all = analyzeWorkspace(
    [{ uri, text: source, version: 1 }, ...librarySources(libraries)],
    null,
  );
  const analysis = all.get(uri)!;
  const lint = analysis.diagnostics.find(d => d.code === 'missing-variant');
  const action =
    lint &&
    codeActions(all, analysis, lint.range, null).find(a =>
      a.title.startsWith('Add the missing branch'),
    );
  if (!action) {
    return undefined;
  }
  expect(action).toMatchObject({
    kind: 'quickfix',
    isPreferred: true,
    diagnostics: [{ code: 'missing-variant', severity: 2 }],
  });
  const [edit] = action.edit.changes[uri]!;
  const { start, end } = edit!.range;
  expect(end).toEqual(start);
  expect(start.character).toBe(0);
  // Every line ending the protocol counts, a lone CR included.
  const before = source.split(/(?<=\r\n|\r(?!\n)|\n)/).slice(0, start.line);
  const at = before.join('').length;
  return {
    title: action.title,
    text: source.slice(0, at) + edit!.newText + source.slice(at),
  };
};

describe('missing-variant', () => {
  test('lists the missing Tags in declaration order, on the match line', () => {
    expect(found(matching([refund]))).toMatchObject([
      {
        level: 'warning',
        span: { line: 3, col: 3 },
        message:
          'No branch handles "invoice" or "credit" of Event. Add a branch for each, or an `else` if ignoring them is intended.',
      },
    ]);
    expect(found(matching([credit, invoice]))[0]!.message).toBe(
      'No branch handles "refund" of Event. Add a branch for it, or an `else` if ignoring it is intended.',
    );
  });

  test('reports a Variant added to an existing Shape', () => {
    const source = matching([invoice, refund, credit]);
    expect(missing(source)).toEqual([]);
    expect(
      missing(
        source.replace(
          '{type: "credit"}',
          '{type: "credit"} or {type: "void"}',
        ),
      ),
    ).toEqual(['"void"']);
  });

  test('is silent for full coverage, an `else`, a catch-all or suppression', () => {
    for (const branches of [
      [invoice, refund, credit],
      [invoice, 'else'],
      [invoice, 'when other then return other'],
      [invoice, 'when _ then return 0'],
      [invoice, 'when {type: t} then return t'],
      [invoice, 'when {type} as whole then return whole'],
    ]) {
      expect(missing(matching(branches))).toEqual([]);
    }
    expect(
      missing(
        matching([invoice]).replace(
          '  match e',
          '  -- lint: ignore missing-variant\n  match e',
        ),
      ),
    ).toEqual([]);
  });

  test('a branch that might match a Variant handles it, and no other', () => {
    for (const [branch, tags] of [
      [
        'when {type: "refund"} where the reason of e is "x" then return 2',
        '"credit"',
      ],
      ['when {type: "refund", reason: "x"} then return 2', '"credit"'],
      // No Refund has an amount, so this can't be one.
      [
        'when {type: "refund", amount: a} then return 2',
        '"refund" or "credit"',
      ],
      ['when {reason: r} then return 2', '"credit"'],
      ['when [a, b] then return 2', '"refund" or "credit"'],
      ['when 5 then return 2', '"refund" or "credit"'],
    ] as const) {
      expect(missing(matching([invoice, branch]))).toEqual([tags]);
    }
    for (const branch of [
      'when other where the type of other is "x" then return 2',
      'when {type: <"re", letters>} then return 2',
      'when /type is "refund" then return 2',
    ]) {
      expect(missing(matching([invoice, branch]))).toEqual([]);
    }
    expect(
      missing(
        matching([invoice, 'when {type: ^k} then return 2']).replace(
          'an Event\n',
          'an Event, k = "x"\n',
        ),
      ),
    ).toEqual([]);
  });

  test('`ignoring case` compares Tags without case', () => {
    const upper = 'when {type: "REFUND"} then return 2';
    expect(missing(matching([invoice, upper]))).toEqual([
      '"refund" or "credit"',
    ]);
    expect(
      missing(matching([invoice, upper], event, 'e ignoring case')),
    ).toEqual(['"credit"']);
  });

  test('folds case as the Core does, not as upper or lower case does', () => {
    expect(folded('ςß', 'y', 'σẞ')).toEqual(['"y"']);
    expect(folded('SS', 'ß', 'ss')).toEqual(['"ß"']);
  });

  test('reads a quoted Tag as text, whatever it holds', () => {
    for (const tag of ['-', '{', '[', '_', '^', 'true', 'nothing']) {
      const shape = `shape Event is {type: "${tag}"} or {type: "y"}`;
      expect(
        missing(matching([`when {type: "${tag}"} then return 1`], shape)),
      ).toEqual(['"y"']);
    }
  });

  test('needs a branch that names a Tag', () => {
    expect(missing(matching(['when {amount: a} then return a']))).toEqual([]);
    expect(missing(matching(['when {type: "other"} then return 1']))).toEqual(
      [],
    );
    expect(missing(matching([]))).toEqual([]);
  });

  test('follows Named Shapes and nested unions in the same source', () => {
    const shapes = lines(
      'shape Event is Money or Note',
      'shape Money is Invoice or Refund',
      'shape Invoice is {type: "invoice", amount: GBP}',
      'shape RefundTag is "refund"',
      'shape Refund is {type: RefundTag}',
      'shape Note is {type: "note", ...}',
    );
    expect(missing(matching([invoice], shapes))).toEqual([
      '"refund" or "note"',
    ]);
    // Naming a Shape twice adds no Variant.
    expect(
      missing(
        matching(
          [invoice],
          shapes.replace('Money or Note', 'Money or Invoice'),
        ),
      ),
    ).toEqual(['"refund"']);
  });

  test('takes number, boolean and Quantity Tags', () => {
    for (const [a, b] of [
      ['1', '-2.50'],
      ['true', 'false'],
      ['10 GBP', '20 GBP'],
      ['1 m', '3 days'],
    ] as const) {
      const shape = `shape Event is {v: ${a}} or {v: ${b}}`;
      const source = matching([`when {v: ${a}} then return 1`], shape);
      expect(missing(source)).toHaveLength(1);
      const fixed = fix(source)!.text;
      expect(missing(fixed)).toEqual([]);
    }
    // A pattern matches by `=`, so these two aren't told apart by it.
    expect(
      missing(
        matching(
          ['when {v: 1 m} then return 1'],
          'shape Event is {v: 1 m} or {v: 100 cm}',
        ),
      ),
    ).toEqual([]);
  });

  test('uses the Tag Key the branches use', () => {
    const shape = 'shape Event is {type: "a", code: 1} or {type: "b", code: 2}';
    expect(missing(matching(['when {code: 1} then return 1'], shape))).toEqual([
      '2',
    ]);
    expect(
      missing(matching(['when {type: "a", code: 1} then return 1'], shape)),
    ).toEqual(['"b"']);
  });

  test('is silent for a Shape that is not a Tagged Union', () => {
    for (const shape of [
      'shape Event is {type: "invoice"}',
      'shape Event is {type: "invoice"} or {type: "refund"} or nothing',
      'shape Event is {type: "invoice"} or {type: "refund"} or text',
      'shape Event is {type: "invoice"} or {type: text}',
      'shape Event is {type: "invoice"} or {type: optional "refund"}',
      'shape Event is {type: "invoice", a: 1} or {type: "invoice", b: 1}',
      'shape Event is {type: "invoice"} or {kind: "refund"}',
      'shape Event is optional ({type: "invoice"} or {type: "refund"})',
    ]) {
      expect(missing(matching([invoice], shape))).toEqual([]);
    }
  });

  test('follows an imported Shape, renamed or through other Libraries', () => {
    expect(
      missingWith(matching([invoice], 'use Event from events'), {
        events: event,
      }),
    ).toEqual(['"refund" or "credit" of Event']);
    const renamed = matching([invoice], 'use Message as Event from events');
    const through = {
      events:
        'use Paid from paid\nshape Message is Paid or Refund\nshape Refund is {type: RefundTag}\nshape RefundTag is `ref"und`',
      // Its own Refund is another Shape.
      paid: 'shape Paid is {type: "invoice"} or Refund\nshape Refund is {type: "credit"}',
    };
    expect(missingWith(renamed, through)).toEqual([
      '"credit" or `ref"und` of Event',
    ]);
    const fixed = fix(renamed, through)!.text;
    expect(fixed).toContain('when {type: `ref"und`} then');
    expect(missingWith(fixed, through)).toEqual([]);
    // One Shape of the union declared here, the other imported.
    expect(
      missingWith(
        matching(
          [invoice],
          'use Refund from refunds\nshape Event is {type: "invoice"} or Refund',
        ),
        { refunds: 'shape Refund is {type: "refund"}' },
      ),
    ).toEqual(['"refund" of Event']);
  });

  test('follows an imported Literal Union, and the Tag Key of an imported union', () => {
    const libraries = {
      orders: 'use Rest from rest\nshape Order is `up` or 1000 or Rest',
      rest: 'shape Rest is -5 or optional "none"',
    };
    const literals = matching(
      ['when `up` then return 1'],
      'use Order as Event from orders',
    );
    expect(missingWith(literals, libraries)).toEqual([
      '1000, -5, "none" or nothing of Event',
    ]);
    const fixed = fix(literals, libraries)!.text;
    expect(fixed).toContain('when 1000 then');
    expect(missingWith(fixed, libraries)).toEqual([]);
    const tag = matching(
      ['when "invoice" then return 1'],
      'use Event from events',
      'the type of e',
    );
    expect(missingWith(tag, { events: event })).toEqual([
      '"refund" or "credit" of Event',
    ]);
    expect(missingWith(literals, { orders: libraries.orders })).toEqual([]);
  });

  test('linting a workspace runs no initialiser', () => {
    const uri = 'file:///main.talk';
    const text = `constant k = 1 / 0\n${matching([invoice])}`;
    const { lints } = lintWorkspace([{ uri, text }], null).get(uri)!;
    expect(lints.map(l => l.id)).toEqual(['missing-variant']);
    // This initialiser would run for hours.
    const walk = (depth: number): string =>
      depth
        ? `(the length of (every item of a whose ${walk(depth - 1)} = 1))`
        : '1';
    const items = Array.from({ length: 200 }, () => '1').join(', ');
    const slow = `constant a = [${items}]\nconstant b = ${walk(6)}`;
    expect(checkSource(slow).ok).toBe(true);
    expect(lintWorkspace([{ uri, text: slow }], null).get(uri)!.lints).toEqual(
      [],
    );
  });

  test('is silent for an imported Shape it cannot read', () => {
    const source = matching([invoice], 'use Event from events');
    expect(missingWith(source, {})).toEqual([]);
    expect(missingWith(source, { events: 'shape Other is text' })).toEqual([]);
    expect(missingWith(source, { events: 'shape Event is {type: or' })).toEqual(
      [],
    );
    // A union with one unknown alternative isn't known to be Tagged.
    expect(
      missingWith(source, { events: `use Gone from gone\n${event} or Gone` }),
    ).toEqual([]);
    // Libraries that import each other.
    expect(
      missingWith(source, {
        events: 'use Loop from loop\nshape Event is Loop',
        loop: 'use Event from events\nshape Loop is Event',
      }),
    ).toEqual([]);
  });

  test('is silent for a written, rebound or shadowed parameter', () => {
    const source = matching([invoice]);
    for (const line of [
      'put {type: "refund"} into e',
      'put 1 into the amount of e',
      'let {reason: e} be e',
      'given\n  put 1 into e\nend given',
    ]) {
      for (const changed of [
        source.replace('  match e', `  ${line}\n  match e`),
        source.replace('  end match', `  end match\n  ${line}`),
      ]) {
        const { lints } = lint(changed);
        expect(lints.filter(l => l.id === 'missing-variant')).toEqual([]);
      }
    }
    expect(
      missing(matching(['when {type: "invoice", amount: e} then return e'])),
    ).toEqual([]);
    // A Lambda's own `e` is another name, and one that captures it is not.
    const lambda = (head: string) =>
      lines(
        event,
        'function f e is an Event',
        `  put given${head}`,
        '    match e',
        `      ${invoice}`,
        '    end match',
        '  end given into g',
        '  return g',
        'end f',
      );
    expect(missing(lambda(' e'))).toEqual([]);
    expect(missing(lambda(''))).toEqual(['"refund" or "credit"']);
  });

  test('is silent for other subjects and parameters with no Shape', () => {
    expect(missing(matching([invoice], event, '(the note of e)'))).toEqual([]);
    expect(missing(matching([invoice]).replace(' is an Event', ''))).toEqual(
      [],
    );
    expect(
      missing(matching([invoice]).replace('is an Event', 'is a map')),
    ).toEqual([]);
  });

  test('reads Clause Shapes, unless an earlier clause or a Guard narrows them', () => {
    const tags = ['"refund" or "credit"'];
    expect(missing(handler('e is an Event'))).toEqual(tags);
    expect(missing(handler('n, e is an Event where n > 1'))).toEqual(tags);
    expect(
      missing(handler('e is an Event where the type of e is "invoice"')),
    ).toEqual([]);
    const earlier = 'on handle {type: "refund"}\nend handle\n';
    const source = handler('e is an Event');
    expect(missing(source.replace('on handle', `${earlier}on handle`))).toEqual(
      [],
    );
    expect(
      missing(
        source.replace(
          'on handle',
          `${earlier.replaceAll('handle', 'other')}on handle`,
        ),
      ),
    ).toEqual(tags);
    expect(missing(`${source}\non handle other\nend handle`)).toEqual(tags);
  });

  test('is silent once a condition has tested the parameter', () => {
    const source = matching([invoice]);
    const before = (line: string) =>
      missing(source.replace('  match e', `  ${line}\n  match e`));
    expect(before('if the type of e is "refund" then return 0')).toEqual([]);
    expect(before('if f(e) = 1 then return 0')).toEqual([]);
    expect(before('repeat while the type of e is "x"\nend repeat')).toEqual([]);
    expect(before('put the type of e into t')).toEqual([
      '"refund" or "credit"',
    ]);
    expect(
      missing(
        source
          .replace(
            '  match e',
            '  if the type of e is "invoice" then\n  match e',
          )
          .replace('end match', 'end match\n  end if'),
      ),
    ).toEqual([]);
    // Of two matches, the second may rely on the first.
    const two = source.replace(
      'end match',
      `end match\n  match e\n    ${refund}\n  end match`,
    );
    expect(found(two).map(l => l.span.line)).toEqual([3]);
    // A test after the match says nothing about it.
    expect(
      missing(
        source.replace('end match', 'end match\n  if e is empty then return 0'),
      ),
    ).toEqual(['"refund" or "credit"']);
  });

  test('stays linear through a chain of shared Shapes', () => {
    const chain = Array.from(
      { length: 60 },
      (_, i) => `shape S${i + 1} is S${i} or S${i}`,
    );
    const field = lines('shape S0 is number or list of text', ...chain);
    const shape = `${field}\nshape Event is {type: "a", v: S60} or {type: "b", v: S60}`;
    expect(
      missing(matching(['when {type: "a", v: "x"} then return 1'], shape)),
    ).toEqual(['"a" or "b"']);
    expect(
      missing(
        matching(
          [invoice],
          lines(
            'shape S0 is {type: "invoice"} or {type: "refund"}',
            ...chain,
            'shape Event is S60 or S59',
          ),
        ),
      ),
    ).toEqual(['"refund"']);
  });

  test('advice survives errors in a branch body, not in a branch head', () => {
    const tags = (source: string) => {
      const result = lint(source);
      expect(result.diagnostics.length).toBeGreaterThan(0);
      return result.lints.filter(l => l.id === 'missing-variant').length;
    };
    const body = matching(['when {type: "invoice"} then', '  put 1 + into x']);
    expect(tags(body)).toBe(1);
    expect(fix(body)).toBeUndefined();
    expect(tags(matching([invoice, 'when {type: } then return 2']))).toBe(0);
  });
});

describe('the missing-variant quick fix', () => {
  test('adds the branches after the others, keeping their order and comments', () => {
    const source = matching([
      '-- money out',
      refund,
      'when {type: "invoice", amount} then -- money in',
      '  return amount',
      '  -- nothing else yet',
    ]);
    const fixed = fix(
      source.replace('{type: "credit"}', '{type: "credit"} or {type: "void"}'),
    )!;
    expect(fixed.title).toBe('Add the missing branches');
    expect(fixed.text.split('\n').slice(3)).toEqual([
      '    -- money out',
      '    when {type: "refund"} then return 2',
      '    when {type: "invoice", amount} then -- money in',
      '      return amount',
      '      -- nothing else yet',
      '    when {type: "credit"} then',
      '      -- TODO: handle "credit"',
      '    when {type: "void"} then',
      '      -- TODO: handle "void"',
      '  end match',
      'end f',
    ]);
    expect(missing(fixed.text)).toEqual([]);
    expect(formatSource(fixed.text).source.trimEnd()).toBe(fixed.text);
    expect(fix(fixed.text)).toBeUndefined();
  });

  test('keeps the spelling of quoted keys and raw Tags', () => {
    const source = matching(
      ['when {"event type": "a"} then return 1'],
      'shape Event is {"event type": "a"} or {"event type": `say "b" now`}',
    );
    const fixed = fix(source)!;
    expect(fixed.title).toBe('Add the missing branch');
    expect(fixed.text).toContain('when {"event type": `say "b" now`} then');
    expect(missing(fixed.text)).toEqual([]);
  });

  test('writes a Tag or key with line breaks on one line', () => {
    for (const [from, to] of [
      // Raw text reads every line ending as `\n`.
      ['\r', String.raw`\n`],
      ['\n', String.raw`\n`],
      ['\r\n', String.raw`\n`],
      ['\u2028', String.raw`\u2028`],
      ['\u0085', String.raw`\u0085`],
    ] as const) {
      const source = matching(
        ['when {type: "x"} then return 1'],
        `shape Event is {type: "x"} or {type: """a${from}b\`$\\{"""}`,
      );
      const tag = `\`a${to}b${String.raw`\``}${String.raw`\$`}${String.raw`\\`}{\``;
      expect(missing(source)).toEqual([tag]);
      const fixed = fix(source)!.text;
      expect(fixed).toContain(
        `    when {type: ${tag}} then\n      -- TODO: handle ${tag}\n  end match`,
      );
      // It loads, and the new branch matches the same text.
      expect(missing(fixed)).toEqual([]);
    }
    const key = '"""k\ney"""';
    const source = matching(
      [`when {${key}: "x"} then return 1`],
      `shape Event is {${key}: "x"} or {${key}: "y"}`,
    );
    expect(missing(fix(source)!.text)).toEqual([]);
  });

  test('changes neither loading nor behaviour', async () => {
    const source = lines(
      matching([
        invoice,
        'when {type: "refund", reason: "x"} then return 2',
      ]).replace('end f', '  return "none"\nend f'),
      'on pick',
      '  put f({type: "invoice", amount: 1 GBP}) into a',
      '  put f({type: "refund", reason: "x"}) into b',
      '  put f({type: "refund", reason: "y"}) into c',
      '  return [a, b, c, f({type: "credit"})]',
      'end pick',
    );
    const fixed = fix(source)!.text;
    expect(fixed).toContain('when {type: "credit"} then');
    expect(checkSource(fixed).ok).toBe(true);
    expect(await run(source)).toBe('[1, 2, "none", "none"]');
    expect(await run(fixed)).toBe('[1, 2, "none", "none"]');
  });

  test('keeps CRLF line endings and a comment after `end match`', () => {
    const source = matching([invoice, refund])
      .replace('  end match', '  end match -- done')
      .replaceAll('\n', '\r\n');
    expect(fix(source)!.text).toContain(
      '    when {type: "credit"} then\r\n      -- TODO: handle "credit"\r\n  end match -- done\r\n',
    );
  });
});

const scalar = (shape: string, pattern: string, subject = 'e') =>
  matching([`when ${pattern} then return 1`], shape, subject);

describe('missing-variant on scalar subjects', () => {
  const direction = 'shape Event is "ascending" or "descending"';
  test('follows nested aliases, optional Shapes and mixed literals in order', () => {
    const shape = lines(
      'shape Event is optional (Base or false) or -2 GBP',
      'shape Base is "a" or 1',
    );
    expect(missing(scalar(shape, '1'))).toEqual([
      '"a", false, nothing or -2 GBP',
    ]);
    expect(missing(scalar('shape Event is optional "a"', 'nothing'))).toEqual([
      '"a"',
    ]);
    expect(missing(scalar('shape Event is "a" or nothing', '"a"'))).toEqual([
      'nothing',
    ]);
    expect(
      missing(scalar('shape Event is text or nothing', 'nothing')),
    ).toEqual([]);
    expect(missing(scalar(direction, '"sideways"'))).toEqual([]);
  });
  test('reports each match value once using the first spelling', () => {
    const shape = 'shape Event is 1 m or 100 cm or 2 m or 2.0 m';
    expect(missing(scalar(shape, '2 m'))).toEqual(['1 m']);
    expect(missing(scalar(shape, '100 cm'))).toEqual(['2 m']);
    const folded = scalar(
      'shape Event is "a" or "A" or "b"',
      '"B"',
      'e ignoring case',
    );
    expect(missing(folded)).toEqual(['"a"']);
    expect(missing(fix(folded)!.text)).toEqual([]);
  });
  test('uses the spelling in the union even when other Shapes use the same value', () => {
    const shape = lines(
      'shape Other is "b"',
      'shape Event is "a" or `b` or 3 days or "b"',
    );
    const source = scalar(shape, '"a"');
    expect(missing(source)).toEqual(['`b` or 3 days']);
    expect(missing(fix(source)!.text)).toEqual([]);
  });
  test('reads a static Tag Key in either spelling', () => {
    for (const subject of [
      'the type of e',
      "e's type",
      'the "type" of e',
      'the ("type") of e',
      'the optional type of e',
      'the optional ("type") of e',
    ]) {
      const source = scalar(event, '"invoice"', subject);
      expect(missing(source)).toEqual(['"refund" or "credit"']);
      const fixed = fix(source)!.text;
      expect(fixed).toContain(
        'when "refund" then\n      -- TODO: handle "refund"',
      );
      expect(missing(fixed)).toEqual([]);
    }
  });
  test('distinguishes keys from properties, dynamic and nested reads', () => {
    const shape = 'shape Event is {length: 1} or {length: 2}';
    for (const subject of [
      'the length of e',
      "e's length",
      'the (k) of e',
      'the "length" of the note of e',
    ]) {
      expect(
        missing(
          scalar(shape, '1', subject).replace(
            'function f e',
            'function f k, e',
          ),
        ),
      ).toEqual([]);
    }
    for (const subject of ['the "length" of e', 'the optional length of e']) {
      expect(missing(scalar(shape, '1', subject))).toEqual(['2']);
    }
  });
  test('accepts Nothing as a required Tag, and rejects ambiguous or optional keys', () => {
    const shape = 'shape Event is {type: nothing} or {type: "invoice"}';
    expect(missing(matching([invoice], shape))).toEqual(['nothing']);
    expect(
      missing(matching(['when {type: nothing} then return 1'], shape)),
    ).toEqual(['"invoice"']);
    expect(missing(scalar(shape, 'nothing', "e's type"))).toEqual([
      '"invoice"',
    ]);
    expect(
      missing(
        scalar(
          shape.replace('nothing', 'optional "a"'),
          '"invoice"',
          "e's type",
        ),
      ),
    ).toEqual([]);
    expect(
      missing(
        scalar(
          'shape Event is {v: 1 m} or {v: 100 cm} or {v: 2 m}',
          '2 m',
          "e's v",
        ),
      ),
    ).toEqual([]);
  });
  test('keeps narrowing, catch-all and evidence rules for scalar subjects', () => {
    for (const source of [
      scalar(direction, '"ascending"'),
      scalar(event, '"invoice"', "e's type"),
    ]) {
      for (const line of ['else', 'when _ then return 2']) {
        expect(
          missing(source.replace('  end match', `    ${line}\n  end match`)),
        ).toEqual([]);
      }
      expect(
        missing(
          source.replace('  match', '  if e is nothing then return 0\n  match'),
        ),
      ).toEqual([]);
      expect(
        missing(source.replace('  match', '  put e into e\n  match')),
      ).toEqual([]);
      expect(
        missing(
          source
            .replace('function f', 'on handle')
            .replace('end f', 'end handle'),
        ),
      ).toHaveLength(1);
    }
  });
  test('a Guard counts for its literal and a pin could match any value', () => {
    const guarded = 'when "ascending" where e is "ascending" then return 1';
    expect(missing(matching([guarded], direction))).toEqual(['"descending"']);
    const pinned = matching(
      [guarded, 'when ^k then return 2'],
      direction,
    ).replace('an Event\n', 'an Event, k = "x"\n');
    expect(missing(pinned)).toEqual([]);
  });

  test('fixes a newly added alternative without changing execution', async () => {
    const source = lines(
      scalar(direction, '"ascending"').replace('end f', '  return 0\nend f'),
      'on pick',
      'return f("descending")',
      'end pick',
    );
    expect(missing(source.replace(' or "descending"', ''))).toEqual([]);
    const fixed = fix(source)!.text;
    expect(fixed).toContain('when "descending" then');
    expect(missing(fixed)).toEqual([]);
    expect(await run(source)).toBe('0');
    expect(await run(fixed)).toBe('0');
  });
});
