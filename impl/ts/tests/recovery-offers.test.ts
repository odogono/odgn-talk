import { expect, test } from 'bun:test';
import cases from '../../../tools/grammar/recovery-offers.json';
import { compileSource as compileReference } from '../../../tools/machine/compile';
import { parse, newStats } from '../../../tools/grammar/parser';
import { readFileSync } from 'node:fs';
import { checkSource, compileSource, parseSource, syntaxText } from '../src';
import { newGroup } from '../src/group';
import { compileLibrary } from '../src/library';

for (const fixture of cases) {
  test(`Recovery Offers: ${fixture.name}`, () => {
    const reference = parse(fixture.source, newStats());
    const parsed = parseSource(fixture.source);
    expect(
      reference.error
        ? [
            reference.error.code,
            reference.error.tok.line,
            reference.error.tok.col,
          ]
        : [],
    ).toEqual(fixture.syntaxDiagnostic);
    expect(!!reference.error).toBe(fixture.syntaxError);
    expect(!!parsed.error).toBe(fixture.syntaxError);
    if (fixture.syntaxError) {
      expect([
        String(parsed.error!.code),
        parsed.error!.tok.line,
        parsed.error!.tok.col,
      ]).toEqual(fixture.syntaxDiagnostic);
      return;
    }
    expect(syntaxText(parsed.tree!)).toBe(fixture.source);
    const checked = checkSource(fixture.source);
    expect(checked.error).toBeNull();
    expect(
      checked.diagnostics.map(d => [String(d.code), d.span.line, d.span.col]),
    ).toEqual(fixture.diagnostics);
  });
}

test('Recovery Offers lower in both the Core and reference compiler', () => {
  for (const source of [
    'on t\ntry\noffer skip\nend try\nend t',
    'on t\ntry\ncatch e before unwind\nend try\nend t',
    'on t\ntry\ncatch e before unwind\nchoose offer skip\nend try\nend t',
  ]) {
    const core = compileSource(source, { name: 'test' }).unit!;
    const reference = compileReference('test', 'script', source);
    expect(reference.offers).toEqual(core.offers);
    expect(reference.code.map(i => i.op)).toEqual(core.code.map(i => i.op));
  }
});

test('declaresOffers sees an offer in a Script or a linked Library', () => {
  const rows = readFileSync(
    new URL('../../../corpus/recovery-offers/basic/rows.talk', import.meta.url),
    'utf8',
  );
  const g = newGroup({ name: 'g' });
  g.load({ name: 'plain', source: 'on go\n  return 1\nend go' });
  expect(g.declaresOffers()).toBe(false);
  g.addLibrary(compileLibrary({ name: 'rows', version: '1', source: rows }));
  // A Library holding an offer counts once it is in the Group.
  expect(g.declaresOffers()).toBe(true);

  const h = newGroup({ name: 'h' });
  h.load({
    name: 'own',
    source:
      'on go\n  try\n    return 1\n  offer skip\n    return 0\n  end try\nend go',
  });
  expect(h.declaresOffers()).toBe(true);
});
