// Chapter 5's load-time rules for Suspension Points hold in a Library's
// `private` declarations too (#2649). The Corpus cases
// `libraries/private-suspension` and `reload/replacement-private-suspension`
// cover both directions across Cores.
import { describe, expect, test } from 'bun:test';
import { checkSource } from '../src/checker';

const check = (source: string, forbidSuspension = false) =>
  checkSource(source, { forbidSuspension, unit: 'library' });
const diagnostics = (source: string, forbidSuspension = false) =>
  check(source, forbidSuspension).diagnostics.map(d => [
    d.code,
    d.span.line,
    d.span.col,
  ]);
const waits = 'private on b\n  wait 1 s\nend b\n';

const lambdaCalling = (call: string) =>
  `${waits}private function f\n  return given\n    ${call}\n  end given\nend f`;
const codes = (source: string) => check(source).diagnostics.map(d => d.code);

describe('Suspension Points in private declarations', () => {
  test('a call to a private Handler that waits needs `and wait`', () => {
    expect(diagnostics(`${waits}on a\n  b and wait\nend a`)).toEqual([]);
    expect(diagnostics(`${waits}on a\n  b\nend a`)).toEqual([
      ['missing and wait', 5, 3],
    ]);
  });

  test('a call to a private Handler that cannot wait takes none', () => {
    const still = 'private on b\n  return 1\nend b\n';
    expect(diagnostics(`${still}on a\n  b\nend a`)).toEqual([]);
    expect(diagnostics(`${still}on a\n  b and wait\nend a`)).toEqual([
      ['needless and wait', 5, 3],
    ]);
  });

  test('a private function never suspends', () => {
    expect(diagnostics('private function f\n  wait 1 s\nend f')).toEqual([
      ["can't suspend here", 2, 3],
    ]);
    expect(
      diagnostics(`${waits}private function f\n  return b()\nend f`),
    ).toEqual([["can't suspend here", 5, 10]]);
  });

  test('a `finally` block in a private Handler holds no Suspension Point', () => {
    expect(
      diagnostics(
        'private on b\n  try\n    put 1 into x\n  finally\n    wait 1 s\n  end try\nend b',
      ),
    ).toEqual([["can't suspend here", 5, 5]]);
  });

  test('Lambdas in private bodies are checked, and do not count for the body', () => {
    expect(diagnostics(lambdaCalling('b and wait'))).toEqual([]);
    expect(diagnostics(lambdaCalling('b'))).toEqual([
      ['missing and wait', 6, 5],
    ]);
  });

  test('a public Handler that waits only through private ones may suspend', () => {
    const result = check(
      `${waits}private on c\n  b and wait\nend c\non a\n  c and wait\nend a\non d\n  return 1\nend d`,
    );
    expect(result.diagnostics).toEqual([]);
    expect([...result.tree!.maySuspend!].sort()).toEqual(['a', 'b', 'c']);
  });

  test('forbidSuspension reaches private bodies', () => {
    expect(diagnostics(`${waits}on a\n  b and wait\nend a`, true)).toEqual([
      ["can't suspend here", 2, 3],
      ["can't suspend here", 5, 3],
    ]);
  });

  test('`pass` after a wait is refused in a private deciding Handler', () => {
    const body = 'on b, deciding\n  wait 1 s\n  pass b\nend b';
    expect(codes(body)).toContain('after a suspension');
    expect(codes(`private ${body}`)).toEqual(codes(body));
  });
});
