// Copies the listed repo files into Starlight's content collection.
// The output is generated, so it is git-ignored.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { latestRun, savedRuns } from '../src/benchmarks.ts';
import { githubBlob, rewritePage } from '../src/rewrite.ts';
import { repoRoot, sources } from '../src/sources.ts';

const out = join(import.meta.dirname, '../src/content/docs/generated');
rmSync(out, { force: true, recursive: true });

const list = sources();
const slugs = new Map(list.map(source => [source.path, source.slug]));

for (const source of list) {
  const text = readFileSync(join(repoRoot, source.path), 'utf8');
  const page = rewritePage(text, source.path, slugs, source.title);
  const file = join(out, `${source.slug}.md`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `---\ntitle: ${JSON.stringify(page.title)}\nslug: ${source.slug}\neditUrl: ${githubBlob.replace('/blob/', '/edit/')}${source.path}\n${source.order === undefined ? '' : `sidebar:\n  order: ${source.order}\n`}---\n\n${page.body}`,
  );
}

console.log(`site: synced ${list.length} pages`);

// The run /benchmarks/ shows, or null before any CI run qualifies (ADR 0173).
const run = latestRun(savedRuns());
const benchmarks = join(
  import.meta.dirname,
  '../src/generated/benchmarks.json',
);
mkdirSync(dirname(benchmarks), { recursive: true });
writeFileSync(benchmarks, JSON.stringify(run ?? null));
console.log(
  run
    ? `site: benchmarks from the ${run.date} run on ${run.commit}`
    : 'site: no CI benchmark run to show yet',
);

// Bundle the Workshop's Folio Host with Bun, like Folio's Play worker.
// The Core imports the Corpus TOML directly, which Vite cannot parse.
// The file name carries a content hash, so a page only ever starts the
// worker it was built with, even beside a newer deploy. It sits under
// /learn/ because a worker's own URL must be inside the Workshop service
// worker's scope to load offline (#2533).
const learn = join(import.meta.dirname, '../public/learn');
rmSync(learn, { force: true, recursive: true });
const bundle = await Bun.build({
  entrypoints: [join(import.meta.dirname, '../src/workshop/runtime.worker.ts')],
  target: 'browser',
  minify: true,
  naming: '[name]-[hash].[ext]',
  outdir: learn,
});
if (!bundle.success) {
  throw new AggregateError(bundle.logs, 'Workshop worker build failed');
}
writeFileSync(
  join(import.meta.dirname, '../src/generated/workshop.json'),
  JSON.stringify({ worker: `/learn/${basename(bundle.outputs[0]!.path)}` }),
);
