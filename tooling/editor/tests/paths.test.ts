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

test('closes a hole straight after a Path inside it', () => {
  const result = tokens('say /${.../a}/b');
  expect(result).toEqual([
    ['say', 'keyword'],
    ['/', 'string.special'],
    ['${...', 'operator'],
    ['/a', 'string.special'],
    ['}', 'operator'],
    ['/b', 'string.special'],
  ]);
  expect(tokens('say `path ${/a} text`')).toContainEqual([' text', 'string']);
});

test('divides after operand words and a parameter named at', () => {
  for (const source of [
    'put it / 2 into x',
    'put at /2 into x',
    'put x at at /2 into y',
  ]) {
    expect(tokens(source)).toContainEqual(['/', 'operator']);
  }
  expect(tokens('put x at /2 into y')).toContainEqual(['/2', 'string.special']);
});

test('ends a Path at the line break', () => {
  expect(tokens('put /a/b')).toContainEqual(['/b', 'string.special']);
});

test('highlights map keys, shorthand and spread entries (ADR 0189)', () => {
  expect(tokens('put {...m, id, offer: 1, end: 2} into x')).toEqual([
    ['put', 'keyword'],
    ['{', 'operator'],
    ['.', 'operator'],
    ['.', 'operator'],
    ['.', 'operator'],
    ['m', 'variableName'],
    [',', 'operator'],
    ['id', 'variableName'],
    [',', 'operator'],
    ['offer', 'variableName'],
    [':', 'operator'],
    ['1', 'number'],
    [',', 'operator'],
    ['end', 'variableName'],
    [':', 'operator'],
    ['2', 'number'],
    ['}', 'operator'],
    ['into', 'keyword'],
    ['x', 'variableName'],
  ]);
  expect(tokens('choose offer retry')).toContainEqual(['offer', 'keyword']);
});
