// `send-fits-no-clause` may stay quiet when unsure, but must never warn
// about an argument the Core would accept: each warning is checked against
// the Core's own `is a` (#2059).
import { expect, test } from 'bun:test';
import { createGroup } from '@northtalk/ts';
import { analyzeWorkspace } from '../src/lsp/workspace';

const shapes = [
  'text',
  'number',
  'boolean',
  'any',
  'list',
  'map',
  'quantity',
  'list of number',
  'optional text',
  'text or number',
  '{sku: text, qty: number}',
  '{sku: text, qty: optional number}',
  '{sku: text, ...}',
  '{tags: list of text}',
  'GBP',
];
const literals = [
  '"a"',
  '4',
  '2.5',
  'true',
  'nothing',
  '[]',
  '[1, 2]',
  '["a", 2]',
  '{}',
  '{sku: "a", qty: 1}',
  '{sku: "a"}',
  '{sku: "a", qty: nothing}',
  '{sku: "a", qty: 1, extra: true}',
  '{tags: ["a"]}',
  '{tags: [1]}',
];

// Each Shape directly, through a local alias declared below, and as a field
// of a local Shape, since a named Shape now reads the ones it names (ADR 0203).
const spellings = [
  (shape: string) => [`shape S is ${shape}`],
  (shape: string) => ['shape S is T', `shape T is ${shape}`],
  (shape: string) => ['shape S is {v: T}', `shape T is ${shape}`],
];

test.each(spellings.map((spell, i) => [i, spell] as const))(
  'a send-fits-no-clause warning means the Core rejects the argument (%i)',
  async (i, spell) => {
    let warnings = 0;
    for (const shape of shapes) {
      for (const plain of literals) {
        const literal = i === 2 ? `{v: ${plain}}` : plain;
        const source = [
          ...spell(shape),
          'on h x is a S',
          '  return 1',
          'end h',
          'on go b',
          `  send h with ${literal} to b`,
          'end go',
          'on t',
          `  return ${literal} is a S`,
          'end t',
        ].join('\n');
        const uri = 'file:///workspace/s.talk';
        const analysis = analyzeWorkspace([{ uri, text: source }], null).get(
          uri,
        )!;
        const warned = analysis.lints.some(l => l.id === 'send-fits-no-clause');
        await using group = createGroup({ name: 'g' });
        const script = group.load({ name: 's', source });
        const accepted = await script.handlers.t!();
        if (warned) {
          warnings++;
          expect([shape, literal, accepted]).toEqual([shape, literal, false]);
        }
      }
    }
    // The check isn't vacuous.
    expect(warnings).toBeGreaterThan(40);
  },
);

test('send-fits-no-clause stays linear through a chain of shared local Shapes', () => {
  const chain = ['shape S0 is number'];
  for (let i = 1; i <= 40; i++) {
    chain.push(`shape S${i} is S${i - 1} or {a: S${i - 1}, b: S${i - 1}}`);
  }
  const source = [
    ...chain,
    'on h x is a S40',
    '  return 1',
    'end h',
    'on go b',
    '  send h with "a" to b',
    'end go',
  ].join('\n');
  const uri = 'file:///workspace/s.talk';
  const analysis = analyzeWorkspace([{ uri, text: source }], null).get(uri)!;
  expect(analysis.lints.some(l => l.id === 'send-fits-no-clause')).toBe(true);
});
