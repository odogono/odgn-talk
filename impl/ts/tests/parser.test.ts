import { describe, expect, test } from 'bun:test';
import { parseSource, syntaxText, type SyntaxNode } from '../src';
import { checkSource, checkSourceForLoad } from '../src/checker';
import { viewSource, type Expr } from '../src/view';

const rules = (node: SyntaxNode): string[] => [
  node.rule,
  ...node.children.flatMap(child =>
    child.kind === 'node' ? rules(child) : [],
  ),
];

// A parsed Handler's word leaves, and its first declaration's Handler.
const leaves = (node: SyntaxNode) =>
  node.children.flatMap(child =>
    child.kind === 'token' && child.t === 'word' ? [child.v] : [],
  );
const handler = (source: string) => {
  const declaration = parseSource(source).tree!.children[0] as SyntaxNode;
  return declaration.children[0] as SyntaxNode;
};

describe('lossless Core parser', () => {
  test('preserves source, trivia, continuations and trailing comments', () => {
    const source =
      '\ufeff-- head\r\non t\r\n\tput [1, -- list\r\n 2] into xs -- tail\r\nend t -- eof';
    const result = parseSource(source);
    expect(result.error).toBeNull();
    expect(result.tree).not.toBeNull();
    expect(syntaxText(result.tree!)).toBe(source);
    expect(result.tree!.start).toBe(0);
    expect(result.tree!.end).toBe(source.length);
    expect(rules(result.tree!)).toContain('List');
  });

  test('a Fallback Handler has `any` and `message` leaves and no MessageName', () => {
    const fallback = handler(
      'on any message m where m is 1\n  pass any message\nend any message',
    );
    expect(fallback.rule).toBe('Handler');
    expect(
      fallback.children.flatMap(c => (c.kind === 'node' ? [c.rule] : [])),
    ).toEqual(['Pattern', 'Expression', 'Block']);
    expect(leaves(fallback)).toEqual([
      'on',
      'any',
      'message',
      'where',
      'end',
      'any',
      'message',
    ]);
    expect(rules(handler('on any x\nend any'))).toContain('MessageName');
  });

  test('a spread in `send … with` is a `...` leaf before its Expression', () => {
    const send = parseSource(
      'on t\n  send log with 1, ...xs to me\nend t',
    ).tree!;
    const find = (node: SyntaxNode, rule: string): SyntaxNode | undefined =>
      node.rule === rule
        ? node
        : node.children
            .flatMap(c => (c.kind === 'node' ? [find(c, rule)] : []))
            .find(Boolean);
    const list = find(send, 'ExpressionList')!;
    expect(list.children.map(c => (c.kind === 'node' ? c.rule : c.v))).toEqual([
      'Expression',
      ',',
      '...',
      'Expression',
    ]);
  });

  test('parses empty source and source containing only trivia', () => {
    for (const source of ['', '\ufeff \t-- comment', '--😀\r\n \t']) {
      const result = parseSource(source);
      expect(result.error).toBeNull();
      expect(syntaxText(result.tree!)).toBe(source);
    }
  });

  test('retains operator precedence, right associative powers and grouping', () => {
    const result = parseSource('constant n = -2^3^4 + (5 * 6)\n');
    expect(result.error).toBeNull();
    expect(rules(result.tree!)).toEqual(
      expect.arrayContaining([
        'Power',
        'Unary',
        'Additive',
        'Multiplicative',
        'Primary',
      ]),
    );
    expect(syntaxText(result.tree!)).toBe('constant n = -2^3^4 + (5 * 6)\n');
  });

  test('unary minus binds looser than `^` in lossless and compact parses (#2447)', () => {
    const shape = (expr: Expr): string => {
      switch (expr.k) {
        case 'number':
          return expr.text;
        case 'quantity':
          return `${expr.number} ${expr.unit}`;
        case 'name':
          return expr.name.text;
        case 'negate':
          return `(negate ${shape(expr.e)})`;
        case 'convert':
          return `(as ${shape(expr.e)} ${expr.kind})`;
        case 'binary':
          return `(${expr.op} ${shape(expr.l)} ${shape(expr.r)})`;
        default:
          return expr.k;
      }
    };
    const parseExpr = (source: string, compact: boolean): string => {
      const full = `on t x\n  return ${source}\nend t\n`;
      const result = compact ? checkSourceForLoad(full) : checkSource(full);
      expect(result.error).toBeNull();
      expect(result.diagnostics).toEqual([]);
      const decl = viewSource(result.tree!.root)[0];
      expect(decl?.k).toBe('handler');
      if (decl?.k !== 'handler') {
        throw new Error('expected handler');
      }
      const stmt = decl.body[0];
      expect(stmt?.k).toBe('return');
      if (stmt?.k !== 'return' || !stmt.value) {
        throw new Error('expected return expression');
      }
      return shape(stmt.value);
    };
    const cases: [string, string][] = [
      ['-2 ^ 2', '(negate (power 2 2))'],
      ['(-2) ^ 2', '(power (negate 2) 2)'],
      ['- -2 ^ 2', '(negate (negate (power 2 2)))'],
      ['2 ^ -3', '(power 2 (negate 3))'],
      ['2 ^ - -3', '(power 2 (negate (negate 3)))'],
      ['2 ^ -3 ^ 2', '(power 2 (negate (power 3 2)))'],
      ['2 ^ 3 ^ 2', '(power 2 (power 3 2))'],
      [
        '-2 ^ 3 ^ 4 + (5 * 6)',
        '(add (negate (power 2 (power 3 4))) (multiply 5 6))',
      ],
      ['2 * -3 ^ 2', '(multiply 2 (negate (power 3 2)))'],
      ['-2 ^ 2 * 3', '(multiply (negate (power 2 2)) 3)'],
      ['-2 m ^ 2', '(negate (power 2 m 2))'],
      ['-x as number', '(negate (as x number))'],
      ['x as number ^ 2', '(power (as x number) 2)'],
      ['2 ^ -x as number', '(power 2 (negate (as x number)))'],
    ];
    for (const [source, expected] of cases) {
      expect(parseExpr(source, false)).toBe(expected);
      expect(parseExpr(source, true)).toBe(expected);
    }
  });

  test('spacing decides whether `-` after a chunk word starts an index (ADR 0188)', () => {
    const kindOf = (source: string, compact: boolean): string => {
      const full = `on t line, element, r, p, n\n  return ${source}\nend t\n`;
      const result = compact ? checkSourceForLoad(full) : checkSource(full);
      expect(result.error).toBeNull();
      const decl = viewSource(result.tree!.root)[0];
      if (decl?.k !== 'handler') {
        throw new Error('expected handler');
      }
      const stmt = decl.body[0];
      if (stmt?.k !== 'return' || !stmt.value) {
        throw new Error('expected return expression');
      }
      const e = stmt.value;
      return e.k === 'binary' ? e.op : e.k;
    };
    const cases: [string, string][] = [
      ['line - 1', 'subtract'],
      ['line-1', 'subtract'],
      ['line- 1', 'subtract'],
      ['element - 1', 'subtract'],
      ['line -1 of r', 'chunk'],
      ['line -n of r', 'chunk'],
      ['line -(n) of r', 'chunk'],
      ['element -1 of p', 'element'],
    ];
    for (const [source, expected] of cases) {
      expect(kindOf(source, false)).toBe(expected);
      expect(kindOf(source, true)).toBe(expected);
    }
    const trap = parseSource('on t r\n  put line - 1 of r into x\nend t\n');
    expect(trap.error?.code).toBe('unexpected token');
    expect(trap.error?.tok).toMatchObject({ line: 2, col: 16, raw: 'of' });
  });

  test('first syntax error has its exact code, scalar position and token span', () => {
    const result = parseSource('on t\n put "😀" & return into x\n @\nend t');
    expect(result.tree).toBeNull();
    expect(result.error?.code).toBe('unexpected token');
    expect(result.error?.tok).toMatchObject({
      line: 2,
      col: 12,
      raw: 'return',
    });
  });

  test('container validation reports the container start', () => {
    const result = parseSource('on t\n put 1 into the length of "s"\nend t');
    expect(result.error?.code).toBe('not a container');
    expect(result.error?.tok).toMatchObject({ line: 2, col: 13 });
  });

  test('block lambdas reset continuation depth in a call argument', () => {
    const source =
      'on t\n put apply(given x\n  return x +\n   1\n end given, 2) into answer\nend t';
    const result = parseSource(source);
    expect(result.error).toBeNull();
    expect(syntaxText(result.tree!)).toBe(source);
    expect(rules(result.tree!)).toContain('Lambda');
  });
});

test('valid deeply nested source does not depend on the native call stack', () => {
  for (const [open, close] of [
    ['(', ')'],
    ['[', ']'],
    ['{x:', '}'],
  ]) {
    const source =
      'constant n = ' + open!.repeat(3000) + '1' + close!.repeat(3000);
    const result = parseSource(source);
    expect(result.error).toBeNull();
    expect(syntaxText(result.tree!)).toBe(source);
  }
});

test('deep syntax errors retain their normative first code and position', () => {
  const source = 'constant n = ' + '('.repeat(3000) + 'return';
  const result = parseSource(source);
  expect(result.error?.code).toBe('unexpected token');
  expect(result.error?.tok).toMatchObject({ line: 1, col: 3014 });
});

test('argument labels preserve source in every message position', () => {
  const source = `on move piece to square where square is "e4", queued
  pass move to
end move
on play
  move "knight" to "e4"
  send to me: move "rook" to "a1" and wait
  wait from me for move p from a to sq or 1 s
  wait from me for move p from a to sq or 1 s where sq is not "e1" or p = 1
end play`;
  const parsed = parseSource(source);
  expect(parsed.error).toBeNull();
  expect(syntaxText(parsed.tree!)).toBe(source);
});

describe('Result Targets (ADR 0112)', () => {
  const find = (node: SyntaxNode, rule: string): SyntaxNode | undefined => {
    if (node.rule === rule) {
      return node;
    }
    for (const child of node.children) {
      const found = child.kind === 'node' ? find(child, rule) : undefined;
      if (found) {
        return found;
      }
    }
    return undefined;
  };

  test('an `ask` names its target after its arguments and before `and wait`', () => {
    const source =
      'on t key\n  ask storage to load key into saved and wait\nend t';
    const parsed = parseSource(source);
    expect(syntaxText(parsed.tree!)).toBe(source);
    const ask = find(parsed.tree!, 'AskTell')!;
    expect(
      ask.children.flatMap(c => (c.kind === 'node' ? [c.rule] : [])),
    ).toEqual(['Expression', 'ExpressionList', 'ResultTarget', 'AndWait']);
    const target = find(ask, 'ResultTarget')!;
    expect(target.children[0]).toMatchObject({ v: 'into' });
    expect(rules(target)).toEqual(['ResultTarget', 'Name']);
  });

  test.each([
    ['  ask g to op x into item 1 of xs', 2, 27],
    ['  ask g to op x and wait into y', 2, 26],
    ['  ask g to op into it', 2, 20],
    ['  tell g to op x into y', 2, 18],
  ])('rejects %s', (line, l, c) => {
    const { error } = parseSource(`on t x\n${line}\nend t\n`);
    expect(error).not.toBeNull();
    expect([error!.tok.line, error!.tok.col]).toEqual([l, c]);
  });
});

// ADR 0190: directly in a Command Call's or Operation call's arguments, `at`
// always yields to Argument Labels; Path Access there goes in parentheses.
const statement = (source: string) => {
  const result = parseSource(`on t ship, bay\n  ${source}\nend t\n`);
  expect(result.error).toBeNull();
  return rules(result.tree!);
};
const labels = (source: string) =>
  statement(source).filter(rule => rule === 'Label').length;
describe('`at` in a labelled call', () => {
  test('`dock ship at bay` passes `bay` after the label `at`', () => {
    const parsed = statement('dock ship at bay');
    expect(parsed).not.toContain('PathAccess');
    expect(labels('dock ship at bay')).toBe(1);
  });

  test('`dock ship at /bay` passes `/bay` after the label `at` (ADR 0190)', () => {
    const parsed = statement('dock ship at /bay');
    expect(parsed).not.toContain('PathAccess');
    expect(parsed).toContain('PathLiteral');
    expect(labels('dock ship at /bay')).toBe(1);
  });

  test('in brackets, `at` takes any operand', () => {
    expect(statement('dock (ship at bay)')).toContain('PathAccess');
    expect(statement('dock (ship at /bay)')).toContain('PathAccess');
    expect(labels('ask world to dock ship at bay')).toBe(1);
    expect(labels('ask world to dock ship at /bay')).toBe(1);
    expect(statement('ask world to dock (ship at /bay)')).toContain(
      'PathAccess',
    );
  });
});

describe('non-normative Argument Label parser hints (ADR 0190)', () => {
  test('end of line after a label hints at missing operator/comma and no line continuation', () => {
    const missingOp = parseSource('on t\n  say total count\nend t\n');
    expect(missingOp.error?.code).toBe('unexpected token');
    expect([missingOp.error?.tok.line, missingOp.error?.tok.col]).toEqual([
      2, 18,
    ]);
    expect(missingOp.error?.message).toContain('label `count`');
    expect(missingOp.error?.message).toContain('missing operator or comma');
    expect(missingOp.error?.message).toContain('stay on one line');

    const lineBreak = parseSource('on t\n  move knight to\n    "e4"\nend t\n');
    expect(lineBreak.error?.code).toBe('unexpected token');
    expect([lineBreak.error?.tok.line, lineBreak.error?.tok.col]).toEqual([
      2, 17,
    ]);
    expect(lineBreak.error?.message).toContain('label `to`');

    const headBreak = parseSource('on move p to\n  q\nend move\n');
    expect(headBreak.error?.code).toBe('unexpected token');
    expect([headBreak.error?.tok.line, headBreak.error?.tok.col]).toEqual([
      1, 13,
    ]);
    expect(headBreak.error?.message).toContain('label `to`');
  });

  test('failed Chunk Expression and Element Reference expecting `of` suggest parentheses only for a one-word kind with a bare Name index', () => {
    const chunk = parseSource('on t\n  move word toward x\nend t\n');
    expect(chunk.error?.code).toBe('unexpected token');
    expect([chunk.error?.tok.line, chunk.error?.tok.col]).toEqual([2, 20]);
    expect(chunk.error?.message).toContain('`of` after `word`');
    expect(chunk.error?.message).toContain('`(word)`');

    const elem = parseSource('on t\n  move element toward x\nend t\n');
    expect(elem.error?.code).toBe('unexpected token');
    expect([elem.error?.tok.line, elem.error?.tok.col]).toEqual([2, 23]);
    expect(elem.error?.message).toContain('`of` after `element`');
    expect(elem.error?.message).toContain('`(element)`');

    const numeric = parseSource('on t\n  put item 2 into x\nend t\n');
    expect(numeric.error?.code).toBe('unexpected token');
    expect(numeric.error?.message).toContain('`of` after `item`');
    expect(numeric.error?.message).not.toContain('(item)');

    const twoWord = parseSource('on t\n  move code point a b\nend t\n');
    expect(twoWord.error?.code).toBe('unexpected token');
    expect(twoWord.error?.message).toContain('`of` after `code point`');
    expect(twoWord.error?.message).not.toContain('(code point)');
  });

  test('stray operand after a Quantity hints at wrapping the number in parentheses', () => {
    const qty = parseSource('on t\n  scale 3 m 4\nend t\n');
    expect(qty.error?.code).toBe('unexpected token');
    expect([qty.error?.tok.line, qty.error?.tok.col]).toEqual([2, 13]);
    expect(qty.error?.message).toContain('`m` parsed as a Unit');
    expect(qty.error?.message).toContain(
      'if `m` is a label, wrap the number in parentheses',
    );

    const clamp = parseSource('on t\n  clamp 5 min 0 max 10\nend t\n');
    expect(clamp.error?.code).toBe('unexpected token');
    expect([clamp.error?.tok.line, clamp.error?.tok.col]).toEqual([2, 15]);
    expect(clamp.error?.message).toContain('`min` parsed as a Unit');
  });

  test('old trailing `wait for ... from` syntax hints at prefix `wait from` / `when from`', () => {
    const oneLine = parseSource(
      'on t\n  wait for click from okButton\nend t\n',
    );
    expect(oneLine.error?.code).toBe('reserved word');
    expect([oneLine.error?.tok.line, oneLine.error?.tok.col]).toEqual([2, 18]);
    expect(oneLine.error?.message).toContain('wait from <sender> for');

    const block = parseSource(
      'on t\n  wait for\n    when click from okButton then say "hi"\n  end wait\nend t\n',
    );
    expect(block.error?.code).toBe('reserved word');
    expect([block.error?.tok.line, block.error?.tok.col]).toEqual([3, 16]);
    expect(block.error?.message).toContain('when from <sender>:');
  });
});
