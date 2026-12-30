import { describe, expect, test } from 'bun:test';
import { toggleLineComment } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { northtalkCompact, northtalkCompactLanguage } from '../src/index';

const tokensOf = (source: string): [string, string][] => {
  const state = EditorState.create({
    doc: source,
    extensions: [northtalkCompactLanguage],
  });
  const out: [string, string][] = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.node.firstChild === null && node.from < node.to) {
        const text = source.slice(node.from, node.to);
        if (text.trim()) {
          out.push([text, node.name]);
        }
      }
    },
  });
  return out;
};

describe('northtalkCompactLanguage', () => {
  test('highlights keywords, comments, doc comments, strings, templates, and numbers', () => {
    const src = `/// Greets a caller.
on start(args) {
  // default fallback
  /* block
     comment */
  name = args[0] ?? 'Guest'
  msg = \`Hello \${name}\`
  count = 0x10 + 42.5
  say(msg)
}`;
    const tokens = tokensOf(src);
    expect(tokens).toContainEqual(['/// Greets a caller.', 'comment']);
    expect(tokens).toContainEqual(['on', 'keyword']);
    expect(tokens).toContainEqual(['// default fallback', 'comment']);
    expect(tokens).toContainEqual(['/* block', 'comment']);
    expect(tokens).toContainEqual(['     comment */', 'comment']);
    expect(tokens).toContainEqual(["'Guest'", 'string']);
    expect(tokens).toContainEqual(['Hello ', 'string']);
    expect(tokens).toContainEqual(['0x10', 'number']);
    expect(tokens).toContainEqual(['42.5', 'number']);
    expect(tokens).toContainEqual(['say', 'keyword']);
  });

  test('keeps map keys and member properties as variableName', () => {
    const tokens = tokensOf('x = {return: 1, on: 2}\ny = obj.return');
    expect(tokens).toContainEqual(['return', 'variableName']);
    expect(tokens).toContainEqual(['on', 'variableName']);
  });

  test('highlights Milestones 3–5 keywords, concurrency, recovery, and binary operators', () => {
    const src = `use { helper } from lib
shape Event = { kind: optional text }
on any message(msg) deciding {
  try {
    let <<0x01, n: uint16 little, m: uint16 big, len: uint8, body: len bytes as text>> = msg.payload
    res = wait all {
      wait send worker.run(body)
    }
    f() and wait
  } offer retry(v) {
    return v
  } recover {code: "bad"} {
    choose retry(0)
  } finally {
    pass any message
  }
}`;
    const tokens = tokensOf(src);
    for (const kw of [
      'use',
      'from',
      'shape',
      'optional',
      'any',
      'message',
      'deciding',
      'try',
      'let',
      'little',
      'big',
      'as',
      'wait',
      'all',
      'send',
      'and',
      'offer',
      'recover',
      'choose',
      'finally',
      'pass',
    ]) {
      expect(tokens).toContainEqual([kw, 'keyword']);
    }
    expect(tokens).toContainEqual(['<<', 'operator']);
    expect(tokens).toContainEqual(['>>', 'operator']);
  });

  test('toggles // line comments with toggleLineComment', () => {
    let state = EditorState.create({
      doc: 'on start(args) {\n  say("hi")\n}\n',
      selection: { anchor: 20 },
      extensions: [northtalkCompact()],
    });
    toggleLineComment({
      state,
      dispatch(tr) {
        state = tr.state;
      },
    });
    expect(state.doc.toString()).toBe('on start(args) {\n  // say("hi")\n}\n');
  });
});
