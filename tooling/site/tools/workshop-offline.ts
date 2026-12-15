// Writes the Workshop's service worker into dist/learn/sw.js after the
// Astro build (#2533). It lists the built page and every file the page
// loads, then stamps the worker with that list and a version hashed from
// their contents. A build that changes none of them keeps the installed
// worker. Any other change installs a new one.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import type { OfflineConfig } from '../src/workshop/sw';

export const page = '/learn/';

const fileFor = (dist: string, path: string) =>
  join(dist, path.endsWith('/') ? path + 'index.html' : path);

// Loaded files the page names: scripts, styles, images, the icon and the
// runtime worker in `data-worker`. Its links to other pages, such as the
// tour, are not part of the Workshop.
const pageReferences = (html: string) =>
  [
    ...html.matchAll(
      /<(?:script|img|link|body)\b[^>]*?\s(?:src|href|data-worker)="(\/[^"#?]+)"/g,
    ),
  ].map(match => match[1]!);

// Files a script names: chunks it imports and the runtime worker.
const scriptReferences = (path: string, text: string) => [
  ...[...text.matchAll(/["'`](\/(?:_astro|workshop)\/[\w.@-]+)["'`]/g)].map(
    match => match[1]!,
  ),
  ...[...text.matchAll(/["'`](\.\.?\/[\w./@-]+\.js)["'`]/g)].map(match =>
    posix.join(posix.dirname(path), match[1]!),
  ),
];

/** The paths the Workshop needs offline. Fails on a missing file. */
export const collect = (dist: string) => {
  const html = readFileSync(fileFor(dist, page), 'utf8');
  const references = [...new Set(pageReferences(html))];
  const files = new Set([page]);
  const pending = [...references];
  while (pending.length) {
    const path = pending.pop()!;
    if (files.has(path)) {
      continue;
    }
    if (!existsSync(fileFor(dist, path))) {
      throw new Error(`The Workshop names ${path}, which the build lacks`);
    }
    files.add(path);
    if (path.endsWith('.js')) {
      pending.push(
        ...scriptReferences(path, readFileSync(fileFor(dist, path), 'utf8')),
      );
    }
  }
  return { files: [...files].sort(), references: references.sort() };
};

export const offlineConfig = (dist: string): OfflineConfig => {
  const { files, references } = collect(dist);
  const hash = createHash('sha256');
  for (const path of files) {
    hash.update(path);
    hash.update(readFileSync(fileFor(dist, path)));
  }
  return { files, page, references, version: hash.digest('hex').slice(0, 16) };
};

export const writeOfflineWorker = async (dist: string) => {
  const config = offlineConfig(dist);
  const result = await Bun.build({
    entrypoints: [join(import.meta.dirname, '../src/workshop/sw.ts')],
    outdir: dirname(fileFor(dist, page)),
    target: 'browser',
    format: 'iife',
    naming: 'sw.js',
    minify: true,
    define: { __WORKSHOP_OFFLINE__: JSON.stringify(config) },
  });
  if (!result.success) {
    throw new AggregateError(result.logs, 'Workshop service worker failed');
  }
  return config;
};

if (import.meta.main) {
  const config = await writeOfflineWorker(join(import.meta.dirname, '../dist'));
  console.log(
    `site: Workshop keeps ${config.files.length} files offline (${config.version})`,
  );
}
