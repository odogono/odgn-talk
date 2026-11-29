// A Path's display form reads back only as a Path the kind can hold
// (chapter 3, Paths; chapter 11, PathValue): no `0`, no leading zero and no
// position past the position limit, as a Path Literal and `as path` refuse.
import { expect, test } from 'bun:test';
import { readDisplay } from '../src/index';

test('readDisplay reads a Path and refuses positions a Path cannot hold', () => {
  expect(readDisplay('/a/2/-1').toString()).toBe('/a/2/-1');
  expect(readDisplay('/2147483647').toString()).toBe('/2147483647');
  for (const bad of ['/0', '/-0', '/07', '/2147483648', '/99999999999']) {
    expect(() => readDisplay(bad)).toThrow();
  }
});
