import { expect, test } from 'bun:test';
import { StringStream } from '@codemirror/language';
import { northtalkParser } from '../src/language';

const tokens = (line: string) => {
  const current = northtalkParser.startState!(2);
  const stream = new StringStream(line, 2, 2);
  const result: [string, string | null][] = [];
  while (!stream.eol()) {
    stream.start = stream.pos;
    const style = northtalkParser.token(stream, current);
    expect(stream.pos).toBeGreaterThan(stream.start);
    if (stream.current().trim()) {
      result.push([stream.current(), style]);
    }
  }
  expect(current.regions).toEqual([]);
  return result;
};

test('highlights a Path Literal and at (ADR 0184)', () => {
  expect(tokens('put product at /reviews/2/"first name" into x')).toEqual([
    ['put', 'keyword'],
    ['product', 'variableName'],
    ['at', 'keyword'],
    ['/reviews', 'string.special'],
    ['/2', 'string.special'],
    ['/"first name"', 'string.special'],
    ['into', 'keyword'],
    ['x', 'variableName'],
  ]);
  // Reserved Words are keys inside a Path.
  expect(tokens('put /to/end into p')).toContainEqual([
    '/end',
    'string.special',
  ]);
});

test('highlights Path holes as code', () => {
  const result = tokens('put /orders/${...rest}/${i + 1}/-1 into q');
  expect(result).toContainEqual(['/${...', 'operator']);
  expect(result).toContainEqual(['rest', 'variableName']);
  expect(result).toContainEqual(['1', 'number']);
  expect(result).toContainEqual(['/-1', 'string.special']);
  expect(result.at(-1)).toEqual(['q', 'variableName']);
});

test('highlights the empty Path and leaves division alone', () => {
  expect(tokens('put x at / into y')).toContainEqual(['/', 'string.special']);
  for (const source of [
    'put a / b into c',
    'put a/b into c',
    'put (a)/2 into c',
  ]) {
    expect(tokens(source)).toContainEqual(['/', 'operator']);
  }
});
