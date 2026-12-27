import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const packageRoot = resolve(import.meta.dir, '..');
const srcDir = join(packageRoot, 'src');

describe('@northtalk/compact browser compatibility', () => {
  test('source files contain no Node, Bun, filesystem, terminal, or DOM APIs', () => {
    const files = readdirSync(srcDir).filter(f => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    const forbidden = [
      /['"]node:/u,
      /['"]bun:/u,
      /\bprocess\./u,
      /\bBun\./u,
      /\bBuffer\b/u,
      /\bwindow\./u,
      /\bdocument\./u,
      /\bconsole\./u,
    ];
    for (const file of files) {
      const content = readFileSync(join(srcDir, file), 'utf8');
      for (const pattern of forbidden) {
        expect(pattern.test(content)).toBe(false);
      }
    }
  });

  test('bundles cleanly for --target browser and executes with zero Node/Bun imports', async () => {
    const build = await Bun.build({
      entrypoints: [join(srcDir, 'index.ts')],
      target: 'browser',
      format: 'esm',
    });
    expect(build.success).toBe(true);
    expect(build.outputs.length).toBe(1);
    const bundleText = await build.outputs[0]!.text();
    expect(bundleText).not.toMatch(/node:|bun:|require\(/u);

    // Execute the browser bundle in isolation via a data URL module import.
    const url = `data:text/javascript;base64,${Buffer.from(bundleText, 'utf8').toString('base64')}`;
    const mod = (await import(url)) as typeof import('../src/index');
    const result = mod.transpile(
      'on start(args) {\n  name = args[0] ?? "Guest"\n  say(`Hello ${name}`)\n}\n',
      { filename: 'hello.nt' },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toContain(
        'put item 1 of args otherwise "Guest" into name',
      );
      const mapped = mod.mapGeneratedPosition(result.map, 2, 7);
      expect(mapped?.filename).toBe('hello.nt');
      expect(mapped?.line).toBe(2);
    }
  });
});
