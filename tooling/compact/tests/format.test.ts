import { describe, expect, test } from 'bun:test';
import {
  authoredLocalName,
  formatCompact,
  isSyntheticLocal,
  mapOriginalPosition,
  transpile,
  transpileExpression,
} from '../src/index';

const assertIdempotent = (input: string, expected?: string): string => {
  const first = formatCompact(input);
  expect(first.ok, JSON.stringify(first)).toBe(true);
  if (!first.ok) {
    throw new Error('unreachable');
  }
  if (expected !== undefined) {
    expect(first.source).toBe(expected);
  }
  const second = formatCompact(first.source);
  expect(second.ok).toBe(true);
  if (second.ok) {
    expect(second.source).toBe(first.source);
  }
  return first.source;
};

describe('formatCompact', () => {
  test('formats declarations with two-space indent, same-line braces, and double quotes', () => {
    const input = `
/// Greets a caller.
on   start( args ,  extra, ) {
    name='Guest'
  say( \`Hello \${ name }\` )
}
`;
    assertIdempotent(
      input,
      `/// Greets a caller.
on start(args, extra) {
  name = "Guest"
  say(\`Hello \${name}\`)
}
`,
    );
  });

  test('preserves // line comments, /* */ block comments, and /// doc comments', () => {
    const input = `// File header comment
const rate = 0.08 // inline rate
state total = 0

/*
if (a) {
  b = 1
}
*/
/// Adds an item price.
fn addPrice(price) {
  // leading inside block
  sum = price + price * rate // trailing comment
  /* inline block */
  return sum
  // trailing before close
}
// EOF comment
`;
    assertIdempotent(
      input,
      `// File header comment
const rate = 0.08 // inline rate
state total = 0

/*
if (a) {
  b = 1
}
*/
/// Adds an item price.
fn addPrice(price) {
  // leading inside block
  sum = price + price * rate // trailing comment
  /* inline block */
  return sum
  // trailing before close
}
// EOF comment
`,
    );
  });

  test('preserves quoted map keys, nested trailing comments, and multi-line templates', () => {
    // Quoted map keys with colons/spaces stay valid and preserve exact keys.
    const quotedKeys = `const sample = {"x: 1, y": 2, 'first name': 3}
const multi = {
  "x: 1, y": 2,
  'first name': 3
}
`;
    const formattedKeys = assertIdempotent(
      quotedKeys,
      `const sample = {"x: 1, y": 2, "first name": 3}
const multi = {
  "x: 1, y": 2,
  "first name": 3,
}
`,
    );
    const parsedKeys = transpile(formattedKeys);
    expect(parsedKeys.ok).toBe(true);

    // Nested trailing comments attach to their own element, not the outer sibling.
    const nested = `on go() {
  x = [1, [2, // two
    3]]
}
`;
    assertIdempotent(
      nested,
      `on go() {
  x = [
    1,
    [
      2, // two
      3,
    ],
  ]
}
`,
    );

    // Multi-line backtick templates stay multi-line while formatting hole expressions.
    const multiTemplate = `on go() {
  msg = \`
    hello
    \${1+2}
  \`
}
`;
    assertIdempotent(
      multiTemplate,
      `on go() {
  msg = \`
    hello
    \${1 + 2}
  \`
}
`,
    );
  });

  test('applies single-line vs multi-line comma conventions and map shorthand', () => {
    const input = `on start(args) {
  shortList = [ 1, 2, 3, ]
  shortMap = { a: 1 , b , }
  longList = [
    'apple',
    'pear'
  ]
  longMap = {
    name,
    price: 12.50
  }
  say(shortList)
}
`;
    assertIdempotent(
      input,
      `on start(args) {
  shortList = [1, 2, 3]
  shortMap = {a: 1, b}
  longList = [
    "apple",
    "pear",
  ]
  longMap = {
    name,
    price: 12.50,
  }
  say(shortList)
}
`,
    );
  });

  test('preserves raw fenced text, escapes, templates, and units', () => {
    const input = `on start(args) {
  escaped = 'line1\\n"quoted"\\t\\0'
  raw = """
    kept raw
  """
  weight = 5 kg + 250 g
  delay = 500ms
  msg = \`literal: \\\${weight} = \${weight}\`
  say(msg)
}
`;
    assertIdempotent(
      input,
      `on start(args) {
  escaped = "line1\\n\\"quoted\\"\\t\\0"
  raw = """
    kept raw
  """
  weight = 5 kg + 250 g
  delay = 500ms
  msg = \`literal: \\\${weight} = \${weight}\`
  say(msg)
}
`,
    );
  });

  test('handles empty files, comment-only files, and empty blocks idempotently', () => {
    assertIdempotent('', '');
    assertIdempotent('   \n\n  ', '');
    assertIdempotent('// just a comment\n', '// just a comment\n');
    assertIdempotent('on noop() {\n}\n', 'on noop() {}\n');
    assertIdempotent(
      'on noop() {\n  // nothing here\n}\n',
      'on noop() {\n  // nothing here\n}\n',
    );
  });

  test('formats Milestone 2 control flow, loops, lambdas, spreads, slices, and mutations idempotently', () => {
    const input = `state cache
fn compute(x, factor = 2) {
  double = n => n * factor
  addPair = (a, b) => {
    return a + b
  }
  items = [1, ...[2, 3]]
  append 4 to items
  prepend ...[0] to items
  delete items[0]
  sub = items[1:3]
  out = {a: 1, ...{b: 2}}
  if x > 0 {
    say(double(x))
  } else if x == 0 {
    say(0)
  } else {
    say(addPair(x, 1))
  }
  for i, v in 1..5 by 2 counting step {
    if i == 0 {
      continue
    }
    say(v > 2 ? v : step)
    break
  }
  return sub
}
`;
    assertIdempotent(
      input,
      `state cache

fn compute(x, factor = 2) {
  double = n => n * factor
  addPair = (a, b) => {
    return a + b
  }
  items = [1, ...[2, 3]]
  append 4 to items
  prepend ...[0] to items
  delete items[0]
  sub = items[1:3]
  out = {a: 1, ...{b: 2}}
  if x > 0 {
    say(double(x))
  } else if x == 0 {
    say(0)
  } else {
    say(addPair(x, 1))
  }
  for i, v in 1..5 by 2 counting step {
    if i == 0 {
      continue
    }
    say(v > 2 ? v : step)
    break
  }
  return sub
}
`,
    );
  });

  test('formats Milestone 3 imports, private declarations, shapes, clauses, calls, sends, capabilities, and set idempotently', () => {
    const input = `use { trim as tidy, upper } from text

shape Customer = {
  name: text,
  age: number,
  email?: text,
  ...
}
private const minAge = 18

on register({name, age} as customer: Customer) where age >= minAge {
  set me.label = tidy(upper(name))
  verdict = wait send approvals.review(customer)
  nowVal = ask clock.now()
  tell console.write(verdict)
  call log(customer, at: nowVal)
  wait 500ms
  return verdict is text
}

on move(piece: text, from start: text, to dest: text) {
  send board.move(piece, from: start, to: dest)
}
`;
    assertIdempotent(
      input,
      `use { trim as tidy, upper } from text

shape Customer = {
  name: text,
  age: number,
  email?: text,
  ...
}
private const minAge = 18

on register({name, age} as customer: Customer) where age >= minAge {
  set me.label = tidy(upper(name))
  verdict = wait send approvals.review(customer)
  nowVal = ask clock.now()
  tell console.write(verdict)
  call log(customer, at: nowVal)
  wait 500ms
  return verdict is text
}

on move(piece: text, from start: text, to dest: text) {
  send board.move(piece, from: start, to: dest)
}
`,
    );
  });

  test('returns structured diagnostics without modifying invalid source', () => {
    const bad = 'on start(args) { say("hi"); }\n';
    const res = formatCompact(bad, { filename: 'bad.nt' });
    expect(res.ok).toBe(false);
    expect(res.source).toBe(bad);
    if (!res.ok) {
      expect(res.diagnostics[0]!.code).toBe('unsupported syntax');
      expect(res.diagnostics[0]!.line).toBe(1);
    }
  });
});

describe('source map metadata and watch expressions', () => {
  test('records localRenames and syntheticLocals in CompactSourceMap', () => {
    const src = `fn idx() {
  return 0
}

on start(args) {
  add = 1
  picked = args[idx()]
  say(add)
}
`;
    const res = transpile(src, { filename: 'meta.nt' });
    expect(res.ok).toBe(true);
    if (!res.ok) {
      return;
    }
    expect(res.map.localRenames).toEqual({ _nt_add: 'add' });
    expect(authoredLocalName(res.map, '_nt_add')).toBe('add');
    expect(authoredLocalName(res.map, 'picked')).toBe('picked');
    expect(res.map.syntheticLocals?.length).toBeGreaterThan(0);
    for (const synth of res.map.syntheticLocals ?? []) {
      expect(isSyntheticLocal(res.map, synth)).toBe(true);
    }
    expect(isSyntheticLocal(res.map, '_nt_add')).toBe(false);

    const mapped = mapOriginalPosition(res.map, 7);
    expect(mapped).toBeDefined();
    expect(mapped!.original.line).toBe(7);
  });

  test('transpileExpression translates Compact watch expressions with renamed locals', () => {
    const watch = transpileExpression('add + args[0]', {
      localRenames: { _nt_add: 'add' },
    });
    expect(watch.ok).toBe(true);
    if (watch.ok) {
      expect(watch.body).toContain('_nt_add');
      expect(watch.body).toContain('return ');
    }
  });

  test('formats optional object, quantity, and nested optional Shapes into reparsable source', () => {
    const input = `shape OptButton = optional object Button
shape OptLen = optional quantity of length
shape OptNested = optional optional text
`;
    const first = formatCompact(input, { filename: 'shapes.nt' });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error(first.diagnostics.map(d => d.message).join('\n'));
    }
    expect(first.source).toBe(`shape OptButton = object Button?
shape OptLen = quantity of length?
shape OptNested = optional text?
`);
    const second = formatCompact(first.source, { filename: 'shapes.nt' });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.source).toBe(first.source);
    }
  });

  test('formats Milestone 4 match, let, comprehensions, collecting, chunks, paths, text patterns, and units idempotently', () => {
    const input = `on demo(order, report, lineText) {
  let {customer: {name}, items: [first, ...rest]} = order
  match order ignoring case {
    /customer/tier is "gold" where first > 0 => say(name)
    contains <code: one or more of digit> => {
      say(code)
    }
    _ => say("other")
  }
  evens = [n * 2 for i, n in 1..6 by 1 if n % 2 == 0]
  for n in 1..4 collecting n * 10 into tens {
    if n == 2 {
      continue
    }
  }
  report[line 1][word 0] = "ok"
  sub = report[item 1:3 delimited by ";"]
  val = order at /reviews/1/rating as text
  speed = (500 mi / 4 hr) as km/hr
  ok = lineText matches <text start, letters> ignoring case
  hits = every match of <digits> in lineText
  cleaned = replace first <digits> in lineText with "N"
  replace <d: digits> in lineText with \`[\${d}]\`
  say([evens, tens, sub, val, speed, ok, hits, cleaned, rest])
}
`;
    assertIdempotent(input, input);
  });

  test('formats Milestone 5 concurrency, recovery, modifiers, fallback, binary patterns, and comparisons idempotently', () => {
    const input = `on any message(msg) queued, deciding {
  if msg.name == "blocked" ignoring case {
    veto "denied"
  }
  set the target.label = "ok"
  pass any message
} finally {
  tell console {
    write("done")
  }
}

on error(err) during failedMsg {
  say(failedMsg)
}

on demo(peer, buf, s, box) {
  results = wait all {
    wait send peer.("ping")(1)
    wait ask clock.now()
  }
  ev = wait from peer for ready(val) or 2 s where val > 0
  picked = wait for {
    from peer: done(x) where x can be number => say(x)
    after 1 s => {
      say("late")
    }
  }
  timeout 5 s {
    try {
      let <<0x01, len: uint8, body: len bytes as text, ...rest>> = buf
      wire = <<1 as uint8, 256 as uint16 little, body>>
      ok = s begins with "hi" ignoring case && s not in ["bye"]
      el = box[element 0]
      say([results, ev, picked, wire, ok, rest, el])
    } offer useValue(v) {
      return v
    } recover {code: "bad"} {
      choose useValue(0)
    } catch err {
      say(err)
    } finally {
      pass
    }
  }
}
`;
    assertIdempotent(input, input);
  });

  test('preserves comments in single-statement multi-line wait/match arms and formats parenthesised timeouts and function-value waits', () => {
    const commentInput = `on f(x) {
  wait for {
    ping() => if true {
      // keep wait comment
      return 1
    }
  }
  match x {
    1 => if true {
      // keep match comment
      return 2
    }
  }
}
`;
    const commentExpected = `on f(x) {
  wait for {
    ping() => {
      if true {
        // keep wait comment
        return 1
      }
    }
  }
  match x {
    1 => {
      if true {
        // keep match comment
        return 2
      }
    }
  }
}
`;
    assertIdempotent(commentInput, commentExpected);

    const timeoutAndCallWait = `on f(d, fnVal, makeFn) {
  with timeout of (d) {
    wait 2 s
  }
  fnVal(1) and wait
  res = makeFn()(2) and wait
  return res
}
`;
    const timeoutAndCallWaitExpected = `on f(d, fnVal, makeFn) {
  timeout (d) {
    wait 2 s
  }
  fnVal(1) and wait
  res = makeFn()(2) and wait
  return res
}
`;
    assertIdempotent(timeoutAndCallWait, timeoutAndCallWaitExpected);
  });
});
