import { describe, expect, test } from 'bun:test';
import {
  consoleCapability,
  createCore,
  list,
  LoadError,
  text,
} from '@northtalk/ts';
import {
  mapGeneratedPosition,
  transpile,
  type CompactSourceMap,
} from '../src/index';

const makeGroup = () => {
  const core = createCore();
  const group = core.newGroup({ name: 'sourcemap-test' });
  const said: string[] = [];
  const consoleCap = consoleCapability(
    {
      write: (_call, value) => {
        said.push(value.asText() ?? value.toString());
      },
      read: () => {
        throw new Error('unexpected read');
      },
    },
    { write: { fuel: 0 }, read: { fuel: 0 } },
  );
  const grants = { console: consoleCap.grant('all', undefined) };
  return { group, grants, said };
};

describe('@northtalk/compact source maps', () => {
  test('maps syntax errors to authored file, line and Unicode scalar column', () => {
    // Leading tab (col 1) + `x = "😀🚀" + ` + bad token `@`
    // Line 2: \t(1) x(2) ' '(3) =(4) ' '(5) "(6) 😀(7) 🚀(8) "(9) ' '(10) +(11) ' '(12) @(13)
    const src = 'on start(args) {\r\n\tx = "😀🚀" + @\r\n}\r\n';
    const res = transpile(src, { filename: 'unicode.nt' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const diag = res.diagnostics[0]!;
      expect(diag.filename).toBe('unicode.nt');
      expect(diag.code).toBe('bad character');
      expect(diag.line).toBe(2);
      expect(diag.col).toBe(13);
    }
  });

  test('maps Core LoadError diagnostics to authored file, line and Unicode scalar column', () => {
    // Duplicate constant declaration causes a Core LoadError at the second `const x`.
    const src = [
      'const label = "😀"',
      'const dup = 1',
      '\tconst dup = 2',
      'on start(args) {',
      '  say(label)',
      '}',
      '',
    ].join('\r\n');

    const translated = transpile(src, { filename: 'load-err.nt' });
    expect(translated.ok).toBe(true);
    if (!translated.ok) {
      throw new Error('expected ok');
    }

    const { group, grants } = makeGroup();
    let caught: LoadError | undefined;
    try {
      group.load({
        name: 'load-err',
        source: translated.source,
        grants,
        grantsAsUsed: true,
      });
    } catch (error) {
      if (error instanceof LoadError) {
        caught = error;
      } else {
        throw error;
      }
    }
    expect(caught).toBeDefined();
    const diag = caught!.diagnostics[0]!;
    const mapped = mapGeneratedPosition(translated.map, diag.line, diag.col);
    expect(mapped).toBeDefined();
    expect(mapped!.filename).toBe('load-err.nt');
    expect(mapped!.line).toBe(3);
    // Line 3 starts with `\t` (col 1), `const ` (cols 2..7), `dup` (col 8).
    expect(mapped!.col).toBeGreaterThanOrEqual(2);
    expect(mapped!.col).toBeLessThanOrEqual(8);
  });

  test('maps runtime division by zero directly to `/` with tabs, CRLF and non-BMP text', () => {
    // Line 2: `\t` (1), `label = "🎉" & ` -> let's put non-BMP text BEFORE the `/` on the same line:
    // Line 3: `\t` (1), `numbers = [10]`
    // Line 4: `\t` (1), `msg = "😀🚀"`
    // Line 5: `\t` (1), `say(` (2..5) `"😀🚀 "` (6..10: ",😀,🚀, ,") ` & (numbers[0] / 0))`
    // Let's count exact 1-based Unicode scalar columns on line 3:
    // \t (1)
    // s (2) a (3) y (4) ( (5) " (6) 😀 (7) 🚀 (8) " (9) ' ' (10) & (11) ' ' (12)
    // ( (13) n (14) u (15) m (16) b (17) e (18) r (19) s (20) [ (21) 0 (22) ] (23)
    // ' ' (24) / (25) ' ' (26) 0 (27) ) (28) ) (29)
    const src = [
      'on start(args) {',
      '\tnumbers = [10]',
      '\tsay("😀🚀" & (numbers[0] / 0))',
      '}',
      '',
    ].join('\r\n');

    const translated = transpile(src, { filename: 'divzero.nt' });
    expect(translated.ok).toBe(true);
    if (!translated.ok) {
      throw new Error('expected ok');
    }

    const { group, grants } = makeGroup();
    group.load({
      name: 'divzero',
      source: translated.source,
      grants,
      grantsAsUsed: true,
    });
    group.script('divzero')!.deliver({ name: 'start', args: [list()] });
    const pump = group.pump(0n);
    const runEnd = pump.reports.find(r => r.kind === 'run end');
    expect(runEnd).toBeDefined();
    expect(runEnd?.kind === 'run end' && runEnd.outcome).toBe('errored');
    expect(runEnd?.kind === 'run end' && runEnd.error?.code).toBe(
      'division by zero',
    );
    const at = runEnd?.kind === 'run end' ? runEnd.at : undefined;
    expect(at).toBeDefined();
    const mapped = mapGeneratedPosition(translated.map, at!.line, at!.col);
    expect(mapped).toBeDefined();
    expect(mapped!.filename).toBe('divzero.nt');
    expect(mapped!.line).toBe(3);
    expect(mapped!.col).toBe(25);
    expect(mapped!.synthetic).toBe(false);
  });

  test('maps synthetic statements for dynamic subscripts back to the authored subscript', () => {
    // Line 1: fn pick() { return 1 / 0 }
    // Line 2: on start(args) {
    // Line 3:   x = args[pick()]
    // Line 4:   say(x)
    // Line 5: }
    // Here `args[pick()]` hoists synthetic `put pick() into _nt_idx_0` before `put item ...`.
    const src = [
      'fn pick() {',
      '  return 0',
      '}',
      'on start(args) {',
      '  bad = "not-an-int"',
      '  x = args[bad]',
      '  say(x)',
      '}',
      '',
    ].join('\n');

    const translated = transpile(src, { filename: 'synthetic.nt' });
    expect(translated.ok).toBe(true);
    if (!translated.ok) {
      throw new Error('expected ok');
    }
    expect(translated.source).toContain('put bad into _nt_idx_0');

    const { group, grants } = makeGroup();
    group.load({
      name: 'synthetic',
      source: translated.source,
      grants,
      grantsAsUsed: true,
    });
    group
      .script('synthetic')!
      .deliver({ name: 'start', args: [list(text('a'))] });
    const pump = group.pump(0n);
    const runEnd = pump.reports.find(r => r.kind === 'run end');
    expect(runEnd?.kind === 'run end' && runEnd.outcome).toBe('errored');
    expect(runEnd?.kind === 'run end' && runEnd.error?.code).toBe('wrong kind');
    const at = runEnd?.kind === 'run end' ? runEnd.at : undefined;
    expect(at).toBeDefined();
    const mapped = mapGeneratedPosition(translated.map, at!.line, at!.col);
    expect(mapped).toBeDefined();
    expect(mapped!.filename).toBe('synthetic.nt');
    expect(mapped!.line).toBe(6);
    // `args[bad]` bracket starts at col 11 (`  x = args[bad]`).
    expect(mapped!.col).toBe(11);

    // The synthetic hoisted statement (`  put bad into _nt_idx_0`) maps back
    // to line 6 with `synthetic: true`.
    const generatedLines = translated.source.split('\n');
    const syntheticLineIdx = generatedLines.findIndex(line =>
      line.includes('put bad into _nt_idx_0'),
    );
    expect(syntheticLineIdx).toBeGreaterThan(0);
    const syntheticMapped = mapGeneratedPosition(
      translated.map,
      syntheticLineIdx + 1,
      3,
    );
    expect(syntheticMapped).toBeDefined();
    expect(syntheticMapped!.line).toBe(6);
    expect(syntheticMapped!.col).toBe(11);
    expect(syntheticMapped!.synthetic).toBe(true);
  });

  test('uses the new source map after reload and preserves the old map on failed reload', () => {
    const v1 = ['on boom() {', '  x = 1 / 0', '}', ''].join('\n');
    const v2 = [
      '// Added header lines',
      '',
      'on boom() {',
      '  pad = "😀"',
      '  y = 10 / 0',
      '}',
      '',
    ].join('\n');
    const v3BadLoad = [
      'const dup = 1',
      'const dup = 2',
      'on boom() {',
      '  say(dup)',
      '}',
      '',
    ].join('\n');

    const t1 = transpile(v1, { filename: 'app.nt' });
    const t2 = transpile(v2, { filename: 'app.nt' });
    const t3 = transpile(v3BadLoad, { filename: 'app.nt' });
    expect(t1.ok && t2.ok && t3.ok).toBe(true);
    if (!t1.ok || !t2.ok || !t3.ok) {
      throw new Error('expected ok');
    }

    const { group, grants } = makeGroup();
    let activeMap: CompactSourceMap = t1.map;
    group.load({
      name: 'app',
      source: t1.source,
      grants,
      grantsAsUsed: true,
    });

    const triggerBoom = () => {
      group.script('app')!.deliver({ name: 'boom', args: [] });
      const pump = group.pump(0n);
      const runEnd = pump.reports.find(r => r.kind === 'run end');
      const at = runEnd?.kind === 'run end' ? runEnd.at : undefined;
      expect(at).toBeDefined();
      return mapGeneratedPosition(activeMap, at!.line, at!.col);
    };

    // Before reload: line 2, col 9 (`  x = 1 / 0`)
    const m1 = triggerBoom();
    expect(m1?.line).toBe(2);
    expect(m1?.col).toBe(9);

    // Reload to v2 and swap active map: line 5, col 10 (`  y = 10 / 0`)
    group.script('app')!.reload(t2.source, 'carry variables');
    activeMap = t2.map;
    const m2 = triggerBoom();
    expect(m2?.line).toBe(5);
    expect(m2?.col).toBe(10);

    // Failed reload maps its LoadError through t3.map and leaves activeMap on t2.map.
    let reloadErr: LoadError | undefined;
    try {
      group.script('app')!.reload(t3.source, 'carry variables');
    } catch (error) {
      if (error instanceof LoadError) {
        reloadErr = error;
      } else {
        throw error;
      }
    }
    expect(reloadErr).toBeDefined();
    const loadDiag = reloadErr!.diagnostics[0]!;
    const m3 = mapGeneratedPosition(t3.map, loadDiag.line, loadDiag.col);
    expect(m3?.line).toBe(2);

    // Live script still maps through v2's map.
    const stillV2 = triggerBoom();
    expect(stillV2?.line).toBe(5);
    expect(stillV2?.col).toBe(10);
  });
});
