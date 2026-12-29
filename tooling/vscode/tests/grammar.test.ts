import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadWASM, OnigScanner, OnigString } from 'vscode-oniguruma';
import { INITIAL, Registry, type IGrammar } from 'vscode-textmate';

const require = createRequire(import.meta.url);
const grammarPath = new URL(
  '../syntaxes/northtalk.tmLanguage.json',
  import.meta.url,
);
const compactGrammarPath = new URL(
  '../syntaxes/northtalk-compact.tmLanguage.json',
  import.meta.url,
);

await loadWASM(
  readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm')).buffer,
);
const registry = new Registry({
  onigLib: Promise.resolve({
    createOnigScanner: patterns => new OnigScanner(patterns),
    createOnigString: text => new OnigString(text),
  }),
  loadGrammar: async scopeName =>
    JSON.parse(
      readFileSync(
        scopeName === 'source.northtalk.compact'
          ? compactGrammarPath
          : grammarPath,
        'utf8',
      ),
    ),
});
const grammar = (await registry.loadGrammar('source.northtalk')) as IGrammar;
const compactGrammar = (await registry.loadGrammar(
  'source.northtalk.compact',
)) as IGrammar;

// Each token's text with its innermost scope, skipping whitespace.
const tokenizeWith = (target: IGrammar, source: string) => {
  let state = INITIAL;
  const tokens: [string, string][] = [];
  for (const line of source.split('\n')) {
    const result = target.tokenizeLine(line, state);
    for (const token of result.tokens) {
      const text = line.slice(token.startIndex, token.endIndex);
      if (text.trim()) {
        tokens.push([text.trim(), token.scopes.at(-1)!]);
      }
    }
    state = result.ruleStack;
  }
  return tokens;
};
const tokenize = (source: string) => tokenizeWith(grammar, source);
const tokenizeCompact = (source: string) =>
  tokenizeWith(compactGrammar, source);
const scopeOf = (source: string, text: string) =>
  tokenize(source).find(([t]) => t === text)?.[1];
const compactScopeOf = (source: string, text: string) =>
  tokenizeCompact(source).find(([t]) => t === text)?.[1];

describe('the TextMate grammar', () => {
  test('is generated from the current Data Files', () => {
    const run = Bun.spawnSync([
      'bun',
      new URL('../tools/grammar.ts', import.meta.url).pathname,
      '--check',
    ]);
    expect(run.exitCode).toBe(0);
  });

  test('scopes handler declarations and their ends', () => {
    const source = 'private function pad s, width\nend pad';
    expect(tokenize(source)).toEqual([
      ['private', 'storage.modifier.northtalk'],
      ['function', 'storage.type.function.northtalk'],
      ['pad', 'entity.name.function.northtalk'],
      ['s', 'variable.other.northtalk'],
      [',', 'punctuation.separator.northtalk'],
      ['width', 'variable.other.northtalk'],
      ['end', 'keyword.control.northtalk'],
      ['pad', 'entity.name.function.northtalk'],
    ]);
    expect(scopeOf('  end repeat', 'repeat')).toBe('keyword.control.northtalk');
  });

  test('scopes the Ask Word for as to, and a loop’s for as control (ADR 0185)', () => {
    expect(tokenize('ask clock for now into t').slice(0, 4)).toEqual([
      ['ask', 'keyword.other.northtalk'],
      ['clock', 'variable.other.northtalk'],
      ['for', 'keyword.other.northtalk'],
      ['now', 'variable.other.northtalk'],
    ]);
    expect(scopeOf('ask clock to now', 'to')).toBe('keyword.other.northtalk');
    expect(scopeOf('repeat for each x in xs', 'for')).toBe(
      'keyword.control.northtalk',
    );
  });

  test('scopes a Shape declaration, and shape elsewhere as a Name', () => {
    expect(tokenize('private shape Line is {sku: text}').slice(0, 4)).toEqual([
      ['private', 'storage.modifier.northtalk'],
      ['shape', 'storage.type.northtalk'],
      ['Line', 'entity.name.type.northtalk'],
      ['is', 'keyword.operator.word.northtalk'],
    ]);
    expect(scopeOf('  put 1 into shape', 'shape')).toBe(
      'variable.other.northtalk',
    );
  });

  test('scopes a Clause Shape in a Handler head as is a in an expression', () => {
    const head = tokenize('on route item is a Line to place is a number');
    const expression = tokenize('  put item is a Line into y');
    expect(head.slice(3, 6)).toEqual(expression.slice(2, 5));
    expect(head[6]).toEqual(['to', 'keyword.other.northtalk']);
  });

  test('scopes the Fallback Handler', () => {
    const source = 'on any message m\n  pass any message\nend any message';
    expect(tokenize(source)).toEqual([
      ['on', 'storage.type.function.northtalk'],
      ['any', 'keyword.other.northtalk'],
      ['message', 'keyword.other.northtalk'],
      ['m', 'variable.other.northtalk'],
      ['pass', 'keyword.other.northtalk'],
      ['any', 'keyword.other.northtalk'],
      ['message', 'keyword.other.northtalk'],
      ['end', 'keyword.control.northtalk'],
      ['any', 'keyword.other.northtalk'],
      ['message', 'keyword.other.northtalk'],
    ]);
    expect(scopeOf('on any x', 'any')).toBe('entity.name.function.northtalk');
  });

  test('scopes keywords, constants and Built-ins', () => {
    const source = 'put upper(name) & newline into it -- shout';
    expect(tokenize(source)).toEqual([
      ['put', 'keyword.other.northtalk'],
      ['upper', 'support.function.builtin.northtalk'],
      ['(', 'punctuation.section.brackets.northtalk'],
      ['name', 'variable.other.northtalk'],
      [')', 'punctuation.section.brackets.northtalk'],
      ['&', 'keyword.operator.northtalk'],
      ['newline', 'support.constant.northtalk'],
      ['into', 'keyword.other.northtalk'],
      ['it', 'constant.language.northtalk'],
      ['-- shout', 'comment.line.double-dash.northtalk'],
    ]);
    // Words are case-sensitive, so `Put` is a Name.
    expect(scopeOf('Put x', 'Put')).toBe('variable.other.northtalk');
    expect(scopeOf('if x contains y then', 'contains')).toBe(
      'keyword.operator.word.northtalk',
    );
  });

  test('scopes Numbers and their Units', () => {
    expect(tokenize('put 9.81 m/s^2 into g')).toContainEqual([
      'm/s^2',
      'keyword.other.unit.northtalk',
    ]);
    expect(scopeOf('put 0x0D into cr', '0x0D')).toBe(
      'constant.numeric.northtalk',
    );
    // `n kg` is two operands, and `mod` after a Number is an operator.
    expect(scopeOf('put n kg into x', 'kg')).toBe('variable.other.northtalk');
    expect(scopeOf('put 3 mod 2 into x', 'mod')).toBe(
      'keyword.operator.word.northtalk',
    );
  });

  test('scopes text literals without escapes or across lines', () => {
    expect(tokenize(String.raw`put "C:\new" into path`)).toContainEqual([
      String.raw`C:\new`,
      'string.quoted.double.northtalk',
    ]);
    // Unterminated quoted text ends at its line break.
    expect(scopeOf('put "oops\nput x into y', 'x')).toBe(
      'variable.other.northtalk',
    );
  });

  test('scopes raw text up to a fence of the same length', () => {
    const source = 'put """"\nsay """ inside\n"""" into raw';
    expect(scopeOf(source, 'say """ inside')).toBe(
      'string.quoted.triple.northtalk',
    );
    expect(scopeOf(source, 'raw')).toBe('variable.other.northtalk');
  });

  test('scopes interpolation holes as code', () => {
    const tokens = tokenize('put `total ${count({a: 1}) + 1}\\n` into label');
    expect(tokens).toContainEqual(['total', 'string.interpolated.northtalk']);
    expect(tokens).toContainEqual([
      'count',
      'entity.name.function.call.northtalk',
    ]);
    expect(tokens).toContainEqual([
      String.raw`\n`,
      'constant.character.escape.northtalk',
    ]);
    expect(tokens.at(-1)).toEqual(['label', 'variable.other.northtalk']);
  });

  test('scopes use declarations', () => {
    expect(tokenize('use fetch, hold as h from helper')).toEqual([
      ['use', 'keyword.other.import.northtalk'],
      ['fetch', 'variable.other.northtalk'],
      [',', 'punctuation.separator.northtalk'],
      ['hold', 'variable.other.northtalk'],
      ['as', 'keyword.other.import.northtalk'],
      ['h', 'entity.name.namespace.northtalk'],
      ['from', 'keyword.other.import.northtalk'],
      ['helper', 'entity.name.namespace.northtalk'],
    ]);
  });
});

test('highlights Nothing defaults and optional map-key reads', () => {
  const tokens = tokenize('return the optional x of m otherwise 4');
  expect(tokens.find(([word]) => word === 'otherwise')?.[1]).toBe(
    'keyword.operator.word.northtalk',
  );
  expect(tokens.find(([word]) => word === 'optional')?.[1]).toBe(
    'keyword.other.northtalk',
  );
});

describe('Path Literals (ADR 0184)', () => {
  const path = 'constant.other.path.northtalk';
  test('scope segments as a path, and at as an operator', () => {
    expect(tokenize('put product at /reviews/2/"first name" into x')).toEqual([
      ['put', 'keyword.other.northtalk'],
      ['product', 'variable.other.northtalk'],
      ['at', 'keyword.operator.word.northtalk'],
      ['/', 'punctuation.separator.path.northtalk'],
      ['reviews', path],
      ['/', 'punctuation.separator.path.northtalk'],
      ['2', path],
      ['/', 'punctuation.separator.path.northtalk'],
      ['"first name"', 'string.quoted.double.northtalk'],
      ['into', 'keyword.other.northtalk'],
      ['x', 'variable.other.northtalk'],
    ]);
    // Reserved Words are keys inside a Path.
    expect(scopeOf('put /to/end into p', 'end')).toBe(path);
    expect(scopeOf('put /a/-1 into p', '-1')).toBe(path);
  });

  test('scope holes as code', () => {
    const tokens = tokenize('put /orders/${...rest}/${i + 1}/b into q');
    expect(tokens).toContainEqual([
      '${...',
      'punctuation.section.embedded.begin.northtalk',
    ]);
    expect(tokens).toContainEqual(['rest', 'variable.other.northtalk']);
    expect(tokens).toContainEqual(['+', 'keyword.operator.northtalk']);
    expect(tokens).toContainEqual(['b', path]);
    expect(tokens.at(-1)).toEqual(['q', 'variable.other.northtalk']);
  });

  test('scope the empty Path and Path Patterns', () => {
    expect(scopeOf('put product at / into whole', '/')).toBe(path);
    for (const source of [
      'constant p = /',
      'put / into p',
      'put x at    / into p',
    ]) {
      expect(scopeOf(source, '/')).toBe(path);
    }
    expect(scopeOf('  when /customer/tier is "gold" then', 'tier')).toBe(path);
  });

  test('leave division alone', () => {
    for (const source of [
      'put a / b into c',
      'put a/b into c',
      'put (a)/2 into c',
      'put 8 /2 into x',
      'put a /b into c',
      'put it /2 into c',
    ]) {
      expect(scopeOf(source, '/')).toBe('keyword.operator.northtalk');
    }
  });

  test('end a Path outside a hole at the line break', () => {
    expect(scopeOf('put /a/\nsay 2', 'say')).toBe(scopeOf('say 2', 'say'));
    expect(scopeOf('put /a/\nsay 2', '2')).toBe(scopeOf('say 2', '2'));
  });

  test('scope every Path Literal in the tour, idioms and guides', () => {
    const guidesDir = new URL('../../../docs/guides/', import.meta.url);
    const guideDocs = readdirSync(guidesDir)
      .filter(name => name.endsWith('.md'))
      .sort()
      .map(name => `docs/guides/${name}`);
    const mustHavePaths = new Set([
      'docs/tour.md',
      'docs/idioms.md',
      'docs/guides/paths-and-data.md',
    ]);
    for (const doc of ['docs/tour.md', 'docs/idioms.md', ...guideDocs]) {
      const text = readFileSync(
        new URL(`../../../${doc}`, import.meta.url),
        'utf8',
      );
      const lines = [...text.matchAll(/```talk\n([\S\s]*?)```/g)]
        .flatMap(block => block[1]!.split('\n'))
        .filter(line => /(?:at|put|when) \/\w/.test(line));
      if (mustHavePaths.has(doc)) {
        expect(lines.length).toBeGreaterThan(0);
      }
      for (const line of lines) {
        expect(scopeOf(line, '/')).toBe('punctuation.separator.path.northtalk');
      }
    }
  });
});

describe('map literals (ADR 0189)', () => {
  test('scopes Reserved Word map keys as keys', () => {
    const tokens = tokenize('put {...m, id, offer: 1, end: 2} into x');
    expect(tokens).toContainEqual(['offer', 'variable.other.northtalk']);
    expect(tokens).toContainEqual(['end', 'variable.other.northtalk']);
    expect(tokens).toContainEqual(['id', 'variable.other.northtalk']);
    expect(scopeOf('  choose offer retry', 'offer')).toBe(
      'keyword.control.northtalk',
    );
  });
});

describe('the NorthTalk Compact TextMate grammar (.nt)', () => {
  test('scopes declarations, doc comments, line and block comments', () => {
    const src = `/// Greets the caller.
// line note
/* block note */
state count = 0
const limit = 10
fn greet(name) {
  return \`Hello \${name}\`
}
on start(args) {
  say(greet(args[0] ?? 'Guest'))
}`;
    expect(compactScopeOf(src, '/// Greets the caller.')).toBe(
      'comment.line.documentation.northtalk-compact',
    );
    expect(compactScopeOf(src, '// line note')).toBe(
      'comment.line.double-slash.northtalk-compact',
    );
    expect(compactScopeOf(src, 'block note')).toBe(
      'comment.block.northtalk-compact',
    );
    expect(compactScopeOf(src, 'state')).toBe(
      'storage.modifier.northtalk-compact',
    );
    expect(compactScopeOf(src, 'const')).toBe(
      'storage.modifier.northtalk-compact',
    );
    expect(compactScopeOf(src, 'fn')).toBe(
      'storage.type.function.northtalk-compact',
    );
    expect(compactScopeOf(src, 'greet')).toBe(
      'entity.name.function.northtalk-compact',
    );
    expect(compactScopeOf(src, 'on')).toBe(
      'storage.type.function.northtalk-compact',
    );
    expect(compactScopeOf(src, 'start')).toBe(
      'entity.name.function.northtalk-compact',
    );
    expect(compactScopeOf(src, '??')).toBe(
      'keyword.operator.northtalk-compact',
    );
    expect(compactScopeOf(src, 'Guest')).toBe(
      'string.quoted.single.northtalk-compact',
    );
  });

  test('scopes Units, escapes, and map keys in Compact', () => {
    expect(tokenizeCompact('weight = 5 kg + 250 g')).toContainEqual([
      'kg',
      'keyword.other.unit.northtalk-compact',
    ]);
    expect(tokenizeCompact(String.raw`msg = "a\nb"`)).toContainEqual([
      String.raw`\n`,
      'constant.character.escape.northtalk-compact',
    ]);
    expect(compactScopeOf('x = {return: 1, on: 2}', 'return')).toBe(
      'variable.other.northtalk-compact',
    );
  });

  test('scopes Milestones 3–5 constructs (fallback handler, shape, recovery, concurrency, binary)', () => {
    const src = `use { helper } from lib
private shape Packet = { id: optional number }
on any message(msg) deciding {
  try {
    let <<0x01, n: uint16 little, m: uint16 big, body: 4 bytes as text>> = msg.data
    r = f(body) and wait
    wait all {
      wait send peer.ping(r)
    }
  } offer fallback(v) {
    return v
  } recover err {
    choose fallback(0)
  } finally {
    pass any message
  }
}`;
    expect(compactScopeOf(src, 'shape')).toBe('storage.type.northtalk-compact');
    expect(compactScopeOf(src, 'Packet')).toBe(
      'entity.name.type.northtalk-compact',
    );
    expect(compactScopeOf(src, 'optional')).toBe(
      'keyword.other.northtalk-compact',
    );
    expect(compactScopeOf(src, 'little')).toBe(
      'keyword.other.northtalk-compact',
    );
    expect(compactScopeOf(src, 'big')).toBe('keyword.other.northtalk-compact');
    expect(compactScopeOf(src, 'any')).toBe('keyword.other.northtalk-compact');
    expect(compactScopeOf(src, 'message')).toBe(
      'keyword.other.northtalk-compact',
    );
    expect(compactScopeOf(src, 'deciding')).toBe(
      'storage.modifier.northtalk-compact',
    );
    expect(compactScopeOf(src, 'try')).toBe(
      'keyword.control.northtalk-compact',
    );
    expect(compactScopeOf(src, 'offer')).toBe(
      'keyword.control.northtalk-compact',
    );
    expect(compactScopeOf(src, 'recover')).toBe(
      'keyword.control.northtalk-compact',
    );
    expect(compactScopeOf(src, 'choose')).toBe(
      'keyword.control.northtalk-compact',
    );
    expect(compactScopeOf(src, 'and')).toBe('keyword.other.northtalk-compact');
    expect(compactScopeOf(src, '<<')).toBe(
      'keyword.operator.northtalk-compact',
    );
  });
});
