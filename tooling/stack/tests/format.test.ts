import { expect, test } from 'bun:test';
import { checkSource, compileSource, disassemble } from '@northtalk/ts';
import { formatSource } from '../src/format';

test('indents blocks and normalises spaces without changing token spelling', () => {
  expect(
    formatSource(
      '  on Greet name\n\tif name="Ann" then\nsay  "Hi"\n else\nsay [ 1,2 ]\nend if\n end Greet',
    ),
  ).toEqual({
    source:
      'on Greet name\n  if name = "Ann" then\n    say "Hi"\n  else\n    say [1, 2]\n  end if\nend Greet',
    error: null,
  });
});

test('keeps comment text, a BOM, line endings and a missing final newline', () => {
  expect(
    formatSource(
      '\uFEFF  on go\r\n --  before  \r\nsay 1-- tail  \r\n -- closing\r\nend go',
    ).source,
  ).toBe(
    '\uFEFFon go\r\n  --  before  \r\n  say 1 -- tail  \r\n  -- closing\r\nend go',
  );
});

test('collapses only blank lines, including whitespace-only lines', () => {
  expect(
    formatSource('\n \n\ton go\n\n \n\t\n say 1\n\n\nend go\n\n\n').source,
  ).toBe('\non go\n\n  say 1\n\nend go\n\n');
});

test('leaves syntax errors untouched and reports the Core error', () => {
  const source = '  on go\n put 1+ into x\nend go\n';
  const result = formatSource(source);
  expect(result.source).toBe(source);
  expect(result.error?.code).toBe('unexpected token');
});

test('formats branch bodies, handler cleanup, joins and block Lambdas', () => {
  const source = [
    'on go',
    'match 1',
    'when 1 then',
    'say 1',
    'else say 2',
    'end match',
    'wait for',
    'when ping then',
    'say 3',
    'after 1 s then say 4',
    'end wait',
    'try',
    'wait for all',
    'send ping to me',
    'end wait',
    'catch e',
    'say e',
    'finally',
    'say 5',
    'end try',
    'put given x',
    'return x+1',
    'end given into f',
    'finally',
    'say 6',
    'end go',
    '',
  ].join('\n');
  expect(formatSource(source).source).toBe(
    [
      'on go',
      '  match 1',
      '    when 1 then',
      '      say 1',
      '    else say 2',
      '  end match',
      '  wait for',
      '    when ping then',
      '      say 3',
      '    after 1 s then say 4',
      '  end wait',
      '  try',
      '    wait for all',
      '      send ping to me',
      '    end wait',
      '  catch e',
      '    say e',
      '  finally',
      '    say 5',
      '  end try',
      '  put given x',
      '    return x + 1',
      '  end given into f',
      'finally',
      '  say 6',
      'end go',
      '',
    ].join('\n'),
  );
});

test('keeps lexical spacing for commands, calls, negative numbers, pins and patterns', () => {
  const source =
    'on go\nsay ( 1+2 )\nput abs(- 1) into x\nput - - 2 into x\nput < "ID-", n: 4 digits > into p\nput << 1 as uint16 , 2 as uint8 >> into b\nlet [^ x,...rest] be [1,2]\nend go\n';
  expect(formatSource(source).source).toBe(
    'on go\n  say (1 + 2)\n  put abs(-1) into x\n  put - -2 into x\n  put <"ID-", n: 4 digits> into p\n  put << 1 as uint16, 2 as uint8 >> into b\n  let [^x, ...rest] be [1, 2]\nend go\n',
  );
});

test('spaces a binary `-` before `(`, so a subtraction stays one (ADR 0188)', () => {
  const source =
    'on go line, n\nput line-(1) into x\nput n*(2) into y\nput line -(1) of n into z\nend go\n';
  const formatted =
    'on go line, n\n  put line - (1) into x\n  put n * (2) into y\n  put line -(1) of n into z\nend go\n';
  expect(formatSource(source).source).toBe(formatted);
  expect(formatSource(formatted).source).toBe(formatted);
});

test('keeps continuation line breaks and indents continuations', () => {
  expect(
    formatSource(
      'constant x = [ 1,\n2,\n3 ]\non go\nput 1 +\n2 into y\nend go\n',
    ).source,
  ).toBe(
    'constant x = [1,\n  2,\n  3]\non go\n  put 1 +\n    2 into y\nend go\n',
  );
});

test('formats Text Pattern groups and splices', () => {
  expect(
    formatSource(
      'constant p = < ( 4 digits ) , "x" >\non go y\n  put < "ID-", ${ y } , one or more of(letter or digit) > into q\nend go\n',
    ).source,
  ).toBe(
    'constant p = <(4 digits), "x">\non go y\n  put <"ID-", ${y}, one or more of (letter or digit)> into q\nend go\n',
  );
});

test('formats block waits containing only a timeout branch', () => {
  expect(
    formatSource('on go\nwait for\nafter 1 s then\nsay 1\nend wait\nend go\n')
      .source,
  ).toBe(
    'on go\n  wait for\n    after 1 s then\n      say 1\n  end wait\nend go\n',
  );
});

test("indents a tell block's lines and comments, and keeps its ending", () => {
  expect(
    formatSource(
      'on draw\ntell canvas\n      fill "red"   -- c\n\n  -- next\n        rectangle 1, 2\n    load x and wait\n      end tell\ntell log to write "x"\nend draw\n',
    ).source,
  ).toBe(
    'on draw\n  tell canvas\n    fill "red" -- c\n\n    -- next\n    rectangle 1, 2\n    load x and wait\n  end tell\n  tell log to write "x"\nend draw\n',
  );
});

test("indents a Timeout Block's body and keeps its ending", () => {
  expect(
    formatSource(
      'on t\nwith   timeout of 5 s\n      wait 1 s\nwith timeout of 1 s\nwait for done\n   end\n      end timeout\nend t\n',
    ).source,
  ).toBe(
    'on t\n  with timeout of 5 s\n    wait 1 s\n    with timeout of 1 s\n      wait for done\n    end\n  end timeout\nend t\n',
  );
});

test('spaces a Whose Clause like any other expression', () => {
  expect(
    formatSource(
      'on t xs\nput   every  item of xs   whose   amount>1 into ys\n  return the  first item of xs delimited by ";"  whose (every item of it whose it>1) is not empty\nend t\n',
    ).source,
  ).toBe(
    'on t xs\n  put every item of xs whose amount > 1 into ys\n  return the first item of xs delimited by ";" whose (every item of it whose it > 1) is not empty\nend t\n',
  );
});

test('treats punctuation inside text as text', () => {
  for (const punctuation of [
    '[',
    '(',
    '{',
    '..',
    '...',
    ',',
    ':',
    "'s",
    '^',
    '-',
    '<',
    '>',
  ]) {
    expect(
      formatSource(`on go\nput "${punctuation}" into x\nend go\n`).source,
    ).toBe(`on go\n  put "${punctuation}" into x\nend go\n`);
  }
});

test('formats offers and guarded recovery, with bare zero-argument choices', () => {
  const source =
    'on demo\ntry\nput 1 into x\noffer skip\noffer useValue value,extra\nput value+extra into x\ncatch e before unwind where true\nchoose offer skip() -- zero\nchoose offer useValue( 1,2 )\nfinally\nsay x\nend try\nend demo';
  const expected =
    'on demo\n  try\n    put 1 into x\n  offer skip\n  offer useValue value, extra\n    put value + extra into x\n  catch e before unwind where true\n    choose offer skip -- zero\n    choose offer useValue(1, 2)\n  finally\n    say x\n  end try\nend demo';
  const result = formatSource(source);
  expect(result.error).toBeNull();
  expect(result.source).toBe(expected);
  expect(formatSource(result.source).source).toBe(expected);
});

test('keeps comments from empty offer argument lists when printing the bare form', () => {
  const source =
    'on demo\ntry\ncatch e before unwind\nchoose offer skip( -- keep\n)\nend try\nend demo';
  const result = formatSource(source);
  expect(result.error).toBeNull();
  expect(result.source).toContain('choose offer skip -- keep');
  expect(result.source).not.toContain('skip(');
  expect(formatSource(result.source)).toEqual(result);
});

const docs = (text: string) => checkSource(text).tree!.docs;
const canonical = (text: string) =>
  text.replaceAll(/^( {2}\d{4,} )\d+:\d+ /gm, '$1');

test('keeps Declaration Documentation attached, unmoved and separated', () => {
  const source =
    '  --| Adds one.\n\t--|   indented\nfunction inc n\nreturn n + 1\nend inc\n--| detached\n\n\n\nconstant k = 1\n-- plain\n--| after plain\non go\n--| inside a body\nsay inc(k)\nend go\n';
  const formatted = formatSource(source).source;
  expect(formatted).toBe(
    '--| Adds one.\n--|   indented\nfunction inc n\n  return n + 1\nend inc\n--| detached\n\nconstant k = 1\n-- plain\n--| after plain\non go\n  --| inside a body\n  say inc(k)\nend go\n',
  );
  expect(formatSource(formatted).source).toBe(formatted);
  expect(docs(formatted)).toEqual(docs(source));
  expect(docs(formatted)).toEqual(['Adds one.\n  indented', '', 'after plain']);
});

test('marked comments preserve documentation and executable disassembly across formatting', () => {
  for (const newline of ['\n', '\r\n', '\r']) {
    const source = [
      '  --| Function.',
      '--|',
      '--|  spaces  ',
      'function inc n',
      'return n+1',
      'end inc --| trailing',
      '--| detached',
      '',
      'constant k=2',
      '--| interrupted',
      '-- ordinary',
      'script variable v=3',
      '--| Handler.',
      'on go',
      'say inc(k)',
      'end go',
      '',
    ].join(newline);
    const formatted = formatSource(source);
    expect(formatted.error).toBeNull();
    expect(formatSource(formatted.source)).toEqual(formatted);
    expect(docs(formatted.source)).toEqual(docs(source));
    expect(docs(formatted.source)).toEqual([
      'Function.\n\n spaces  ',
      '',
      '',
      'Handler.',
    ]);
    const before = compileSource(source, { name: 'docs' }).unit!;
    const after = compileSource(formatted.source, { name: 'docs' }).unit!;
    // Formatting changes source positions, not executable disassembly.
    expect(canonical(disassemble(after))).toBe(canonical(disassemble(before)));
  }
});

test('Nothing defaults preserve grouping, optional keys and lazy lowering', () => {
  const source =
    'on go\nreturn (nothing otherwise false)or the optional ("active") of {} otherwise false\nend go';
  const formatted = formatSource(source);
  expect(formatted.error).toBeNull();
  expect(formatted.source).toContain(
    '(nothing otherwise false) or the optional ("active") of {} otherwise false',
  );
  expect(
    canonical(
      disassemble(compileSource(formatted.source, { name: 's' }).unit!),
    ),
  ).toBe(canonical(disassemble(compileSource(source, { name: 's' }).unit!)));
  expect(formatSource(formatted.source).source).toBe(formatted.source);
});

test('preserves Result Targets before and wait, with labels, comments and Operation lines', () => {
  const source =
    'on go\ntell api\nhold into x and wait-- answer\nend tell\nmove 1 to 2 into y\nsqrt(4) into z\nsend to me: move 1 to 2 into y and wait\nend go\n';
  const formatted = formatSource(source);
  expect(formatted.error).toBeNull();
  expect(formatted.source).toBe(
    'on go\n  tell api\n    hold into x and wait -- answer\n  end tell\n  move 1 to 2 into y\n  sqrt(4) into z\n  send to me: move 1 to 2 into y and wait\nend go\n',
  );
  expect(formatSource(formatted.source)).toEqual(formatted);
});

test('keeps the labelled or positional form an Operation call is written in', () => {
  const source =
    'on go\n  ask world to move "a" to "b" into x\n  ask world to move "a", "b"\n  tell world to place "a" at 1 facing 2\n  tell world\n    place "a" at 1\n    place "a", 1\n  end tell\nend go';
  expect(formatSource(source)).toEqual({ source, error: null });
  expect(
    formatSource(
      'on go\nask  world to move "a"  to  "b"\ntell world\nplace "a"   at 1\nend tell\nend go',
    ).source,
  ).toBe(
    'on go\n  ask world to move "a" to "b"\n  tell world\n    place "a" at 1\n  end tell\nend go',
  );
});

test('prints one spelling of a Clause Shape in a Handler head', () => {
  expect(
    formatSource(
      'shape Line is {sku: text}\non route item  is   an Line to place is a  number where place > 0\nreturn place\nend route\n',
    ).source,
  ).toBe(
    'shape Line is {sku: text}\non route item is an Line to place is a number where place > 0\n  return place\nend route\n',
  );
});

test('prints one spelling of a named Shape, spacing its grouping brackets', () => {
  const source = [
    'shape Line   is {sku:text,qty : number}',
    'shape Pick is ( text or number ) or list   of(Line)',
    'shape Big is {',
    '    a: optional(optional text),',
    '  amount :GBP, len: a  quantity of length,',
    '      ...',
    '}',
    'on check x',
    'return x is not  an Big',
    'end check',
    '',
  ].join('\n');
  const formatted = formatSource(source);
  expect(formatted).toEqual({
    source: [
      'shape Line is {sku: text, qty: number}',
      'shape Pick is (text or number) or list of (Line)',
      'shape Big is {',
      '  a: optional (optional text),',
      '  amount: GBP, len: a quantity of length,',
      '  ...',
      '  }',
      'on check x',
      '  return x is not an Big',
      'end check',
      '',
    ].join('\n'),
    error: null,
  });
  expect(formatSource(formatted.source)).toEqual(formatted);
  const before = compileSource(source, { name: 'shapes' }).unit!;
  const after = compileSource(formatted.source, { name: 'shapes' }).unit!;
  expect(canonical(disassemble(after))).toBe(canonical(disassemble(before)));
});

// The same code, at the columns the formatter moved it to.
const code = (text: string) =>
  canonical(disassemble(compileSource(text, { name: 's' }).unit!));

test('keeps Path Literals whole and formats their holes (ADR 0184)', () => {
  const source = [
    'on go p, i',
    '  put  {a: 1}  at /a/2/"first name"/to/-1 into x',
    '  put x at /${ i+1 }/${...  p}/b into y',
    '  put x at / into z',
    '  put x / 2 into w',
    '  match x',
    '    when /customer/tier is "gold" then say 1',
    '  end match',
    'end go',
    '',
  ].join('\n');
  const formatted = [
    'on go p, i',
    '  put {a: 1} at /a/2/"first name"/to/-1 into x',
    '  put x at /${i + 1}/${...p}/b into y',
    '  put x at / into z',
    '  put x / 2 into w',
    '  match x',
    '    when /customer/tier is "gold" then say 1',
    '  end match',
    'end go',
    '',
  ].join('\n');
  expect(formatSource(source)).toEqual({ source: formatted, error: null });
  expect(formatSource(formatted).source).toBe(formatted);
  expect(code(formatted)).toBe(code(source));
});

test('keeps trivia before a Path hole closer (ADR 0184)', () => {
  const source = 'constant p = /${1 -- keep\n}/a\n';
  const formatted = 'constant p = /${1 -- keep\n  }/a\n';
  expect(formatSource(source)).toEqual({ source: formatted, error: null });
  expect(formatSource(formatted).source).toBe(formatted);
  expect(code(formatted)).toBe(code(source));
});

test('formats conditional expressions and preserves lowering (ADR 0186)', () => {
  const source = [
    'function pick n, down',
    '  put (if  down  then n<0  else  n>0) into flag',
    '  return  if n>10 then "many"  else  if n>1 then "some" else "few"',
    'end pick',
    '',
  ].join('\n');
  const formatted = [
    'function pick n, down',
    '  put (if down then n < 0 else n > 0) into flag',
    '  return if n > 10 then "many" else if n > 1 then "some" else "few"',
    'end pick',
    '',
  ].join('\n');
  expect(formatSource(source)).toEqual({ source: formatted, error: null });
  expect(formatSource(formatted).source).toBe(formatted);
  expect(code(formatted)).toBe(code(source));
});

test('prints map shorthand and spread entries as written (ADR 0189)', () => {
  const source = [
    'on t id, base, x',
    '  put {id,x: x,  ... base,offer:1} into m',
    '  put { ...{x: id} , id: id} into n',
    'end t',
    '',
  ].join('\n');
  const formatted = [
    'on t id, base, x',
    '  put {id, x: x, ...base, offer: 1} into m',
    '  put {...{x: id}, id: id} into n',
    'end t',
    '',
  ].join('\n');
  expect(formatSource(source)).toEqual({ source: formatted, error: null });
  expect(formatSource(formatted).source).toBe(formatted);
  expect(code(formatted)).toBe(code(source));
});

test('formats literal-value Shapes and function Parameter Shapes (ADRs 0191, 0192)', () => {
  const source = [
    'shape Event is { type: "invoice",  code: -5,  span: -10  days,  note: nothing } or true',
    'function sort xs   is a list,  direction is a text="ascending"',
    '  return xs',
    'end sort',
    '',
  ].join('\n');
  const formatted = [
    'shape Event is {type: "invoice", code: -5, span: -10 days, note: nothing} or true',
    'function sort xs is a list, direction is a text = "ascending"',
    '  return xs',
    'end sort',
    '',
  ].join('\n');
  expect(formatSource(source)).toEqual({ source: formatted, error: null });
  expect(formatSource(formatted).source).toBe(formatted);
  expect(code(formatted)).toBe(code(source));
});

test('formats postfix calls without breaking attached `(` (ADR 0197)', () => {
  const source = [
    'on t times, rule, handlers, event, v, doc, line',
    '  put times(3)(14) into fortyTwo',
    '  put (the transform of rule)(v) into out',
    '  put (item 2 of handlers)(event) into res',
    "  put rule's transform(v) into out2",
    "  rule's onSave(doc) into ok and wait",
    '  say (1 + 2)',
    '  put line - (1) into diff',
    'end t',
    '',
  ].join('\n');
  const formatted = [
    'on t times, rule, handlers, event, v, doc, line',
    '  put times(3)(14) into fortyTwo',
    '  put (the transform of rule)(v) into out',
    '  put (item 2 of handlers)(event) into res',
    "  put rule's transform(v) into out2",
    "  rule's onSave(doc) into ok and wait",
    '  say (1 + 2)',
    '  put line - (1) into diff',
    'end t',
    '',
  ].join('\n');
  expect(formatSource(source)).toEqual({ source: formatted, error: null });
  expect(formatSource(formatted).source).toBe(formatted);
  expect(code(formatted)).toBe(code(source));
});

test('formats repeat counting clauses and preserves lowering (ADR 0198)', () => {
  const source = [
    'on demo xs, m',
    'repeat   for each  { key , value } in   m   counting   idx   collecting  [ idx , key ]   into   out',
    '  say  value',
    'end repeat',
    'repeat  3  times  counting  i',
    '  say i',
    'end repeat',
    'end demo',
    '',
  ].join('\n');
  const formatted = [
    'on demo xs, m',
    '  repeat for each {key, value} in m counting idx collecting [idx, key] into out',
    '    say value',
    '  end repeat',
    '  repeat 3 times counting i',
    '    say i',
    '  end repeat',
    'end demo',
    '',
  ].join('\n');
  expect(formatSource(source)).toEqual({ source: formatted, error: null });
  expect(formatSource(formatted).source).toBe(formatted);
  expect(code(formatted)).toBe(code(source));
});

test('formats per-name use aliases as written (ADR 0201)', () => {
  const source = [
    'use   pad ,  trim   as   tidy ,  split   from   text',
    'use  trim  as  trim  from  text',
    '',
  ].join('\n');
  const formatted = [
    'use pad, trim as tidy, split from text',
    'use trim as trim from text',
    '',
  ].join('\n');
  expect(formatSource(source)).toEqual({ source: formatted, error: null });
  expect(formatSource(formatted).source).toBe(formatted);
});

test('formats repeat for each by clauses, preserves explicit by 1 and lowering (ADR 0200)', () => {
  const source = [
    'on demo positions, stride',
    'repeat   for each  i  in  positions   by   stride   counting  k   collecting  [ k , i ]  into  visited',
    '  say  i',
    'end repeat',
    'repeat  for each  j  in  1..10   by   1',
    '  say j',
    'end repeat',
    'end demo',
    '',
  ].join('\n');
  const formatted = [
    'on demo positions, stride',
    '  repeat for each i in positions by stride counting k collecting [k, i] into visited',
    '    say i',
    '  end repeat',
    '  repeat for each j in 1..10 by 1',
    '    say j',
    '  end repeat',
    'end demo',
    '',
  ].join('\n');
  expect(formatSource(source)).toEqual({ source: formatted, error: null });
  expect(formatSource(formatted).source).toBe(formatted);
  expect(code(formatted)).toBe(code(source));
});
