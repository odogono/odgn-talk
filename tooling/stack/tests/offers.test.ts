import { describe, expect, test } from 'bun:test';
import { analyzeWorkspace } from '../src/lsp/workspace';
import {
  OfferIndex,
  offerSignature,
  tryParts,
  type Reach,
} from '../src/offers';
import type { SemanticNode } from '@northtalk/ts';

const main = 'file:///workspace/main.talk';
const workspace = (text: string, libraries: Record<string, string> = {}) => {
  const all = analyzeWorkspace(
    [
      { uri: main, text },
      ...Object.entries(libraries).map(([library, text]) => ({
        uri: `file:///workspace/${library}.talk`,
        library,
        text,
      })),
    ],
    null,
  );
  const analysis = all.get(main)!;
  // Hints are advice the fixtures may draw; anything stronger is a mistake.
  expect(
    analysis.diagnostics.filter(d => d.severity !== 4).map(d => d.message),
  ).toEqual([]);
  const index = new OfferIndex(name => all.library(name)?.checked.tree.root);
  return { root: analysis.checked.tree.root, index, analysis };
};
const shown = (reach: Reach) =>
  reach.offers.map(o => offerSignature(o) + (o.via ? ` via ${o.via}` : ''));
const tries = (root: SemanticNode): SemanticNode[] => {
  const out: SemanticNode[] = [];
  const walk = (n: SemanticNode) => {
    if (n.rule === 'Try') {
      out.push(n);
    }
    for (const c of n.children) {
      if (c.kind === 'node') {
        walk(c);
      }
    }
  };
  walk(root);
  return out;
};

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

const catchAll = (clause: string) => {
  const { root } = workspace(
    `function f\n  try\n    put 1 into x\n  ${clause}\n    put 2 into x\n  end try\nend f\n`,
  );
  return tryParts(tries(root)[0]!).catches[0]!.catchAll;
};

describe('Recovery Offers a function can make (#2472)', () => {
  test('its own offers, in declaration order', () => {
    const { root, index } = workspace(parseRows);
    const reach = index.ofDeclaration(root, 'function', 'parseRows');
    expect(shown(reach)).toEqual(['skip', 'useValue(value)']);
    expect(reach.complete).toBe(true);
  });

  test('the offers of a local callee, through it', () => {
    const { root, index } = workspace(
      `${parseRows}function load lines\n  return parseRows(lines)\nend load\n`,
    );
    expect(shown(index.ofDeclaration(root, 'function', 'load'))).toEqual([
      'skip via parseRows',
      'useValue(value) via parseRows',
    ]);
  });

  test("an imported Library's offers, through its private helpers", () => {
    const { root, index } = workspace(
      `use load from rows\non go lines\n  put load(lines) into rows\nend go\n`,
      {
        rows: `${parseRows.replace('function', 'private function')}function load lines\n  return parseRows(lines)\nend load\n`,
      },
    );
    expect(shown(index.ofDeclaration(root, 'handler', 'go'))).toEqual([
      'skip via rows.load',
      'useValue(value) via rows.load',
    ]);
  });

  test('a Standard Library function, from its source', () => {
    const { root, index } = workspace(
      `use map from list\nfunction twice xs\n  return map(xs, given x: x * 2)\nend twice\n`,
    );
    const reach = index.ofDeclaration(root, 'function', 'twice');
    expect(shown(reach)).toEqual([
      'skip via list.map',
      'useValue(value) via list.map',
      'stop via list.map',
    ]);
    // `map` calls the Function Value it is given.
    expect(reach.complete).toBe(false);
  });

  test("a Command Call to a Handler makes the Handler's offers", () => {
    const { root, index } = workspace(
      `on go\n  work\nend go\non work\n  try\n    put 1 into x\n  offer retry\n    put 2 into x\n  end try\nend work\n`,
    );
    expect(shown(index.ofDeclaration(root, 'handler', 'go'))).toEqual([
      'retry via work',
    ]);
  });

  test('a send and the Message Path start Runs of their own', () => {
    const { root, index } = workspace(
      `on go\n  send work to me\n  missing 1\nend go\non work\n  try\n    put 1 into x\n  offer retry\n    put 2 into x\n  end try\nend work\n`,
    );
    const reach = index.ofDeclaration(root, 'handler', 'go');
    expect(shown(reach)).toEqual([]);
    expect(reach.complete).toBe(true);
  });

  test("a Lambda's offers are not its enclosing function's", () => {
    const { root, index } = workspace(
      `${parseRows}function f\n  put given x: parseRows(x) into g\n  return g\nend f\n`,
    );
    const reach = index.ofDeclaration(root, 'function', 'f');
    expect(shown(reach)).toEqual([]);
    expect(reach.complete).toBe(true);
  });

  test('a Function Value call leaves the set incomplete', () => {
    const { root, index } = workspace(
      `${parseRows}function f g, lines\n  put g(lines) into a\n  return parseRows(lines)\nend f\n`,
    );
    const reach = index.ofDeclaration(root, 'function', 'f');
    expect(shown(reach)).toEqual([
      'skip via parseRows',
      'useValue(value) via parseRows',
    ]);
    expect(reach.complete).toBe(false);
  });

  test('recursion settles', () => {
    const { root, index } = workspace(
      `function a n\n  try\n    return b(n)\n  offer useA\n    return 0\n  end try\nend a\nfunction b n\n  try\n    return a(n)\n  offer useB\n    return 1\n  end try\nend b\n`,
    );
    expect(shown(index.ofDeclaration(root, 'function', 'b'))).toEqual([
      'useA via a',
      'useB',
    ]);
    expect(shown(index.ofDeclaration(root, 'function', 'a'))).toEqual([
      'useB via b',
      'useA',
    ]);
  });

  test('a catch-all hides what its try protects', () => {
    const { root, index } = workspace(
      `${parseRows}function f lines\n  try\n    return parseRows(lines)\n  offer stop\n    return []\n  catch e\n    return []\n  end try\nend f\n`,
    );
    expect(shown(index.ofDeclaration(root, 'function', 'f'))).toEqual([]);
    const [, outer] = tries(root);
    expect(shown(index.hiddenBy(root, outer!))).toEqual([
      'skip via parseRows',
      'useValue(value) via parseRows',
      'stop',
    ]);
  });

  test('`_`, but not a guarded or patterned catch, is a catch-all', () => {
    expect(catchAll('catch e')).toBe(true);
    expect(catchAll('catch _')).toBe(true);
    expect(catchAll('catch e where e is 1')).toBe(false);
    expect(catchAll('catch {code: c}')).toBe(false);
    expect(catchAll('catch e before unwind')).toBe(false);
  });

  test('a Recovery Catch may choose what its try reaches, then the tries around it', () => {
    const { root, index } = workspace(
      `${parseRows}on go lines\n  try\n    try\n      put parseRows(lines) into rows\n    offer again\n      put [] into rows\n    catch {code: c} before unwind\n      choose offer skip\n    end try\n  offer giveUp n\n    put n into rows\n  end try\nend go\n`,
    );
    const [, outer, inner] = tries(root);
    expect(shown(index.forCatch(root, inner!, [outer!]))).toEqual([
      'skip via parseRows',
      'useValue(value) via parseRows',
      'again',
      'giveUp(n)',
    ]);
  });
});
