// Reopen the built Workshop offline, then upgrade it with a modified draft
// (#2533). Run `bun run --cwd tooling/site build` first. The site is served
// from localhost, so the service worker registers, and stopping the server
// takes the site offline.
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { collect, writeOfflineWorker } from '../tools/workshop-offline';

const dist = join(import.meta.dirname, '../dist');
const starter = readFileSync(
  join(import.meta.dirname, '../lessons/flash/starter.talk'),
  'utf8',
);
let root = dist;
let server: ReturnType<typeof Bun.serve> | undefined;
let port = 0;
const serve = () => {
  server = Bun.serve({
    port,
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      const file = join(root, path.endsWith('/') ? path + 'index.html' : path);
      return existsSync(file)
        ? new Response(Bun.file(file))
        : new Response('Not found', { status: 404 });
    },
  });
  port = server.port!;
};
const offline = () => server!.stop(true);

// A later build: a renamed lesson and a different runtime worker. The
// first build's worker is gone from the server.
const upgrade = async () => {
  const next = mkdtempSync(join(tmpdir(), 'workshop-next-'));
  for (const path of collect(dist).files) {
    const file = path.endsWith('/') ? path + 'index.html' : path;
    cpSync(join(dist, file), join(next, file), { recursive: true });
  }
  const page = join(next, 'learn/index.html');
  const html = readFileSync(page, 'utf8');
  const worker = /data-worker="([^"]+)"/.exec(html)![1]!;
  const renamed = '/learn/runtime.worker-next.js';
  writeFileSync(
    join(next, renamed),
    readFileSync(join(dist, worker), 'utf8') + '\n// next build\n',
  );
  rmSync(join(next, worker));
  writeFileSync(
    page,
    html
      .replaceAll('Make it flash', 'Make it flash again')
      .replace(worker, renamed),
  );
  const { version } = await writeOfflineWorker(next);
  return { next, worker, renamed, version };
};

const controlled = (page: Page) =>
  page.waitForFunction(() => navigator.serviceWorker.controller !== null);
const draft = (page: Page) =>
  page.locator('#towerCode .cm-content').innerText();
const runs = async (page: Page) => {
  await page.locator('#run').click();
  await page
    .locator('#status')
    .filter({ hasText: /^Light on · 1 waiting$|Stopped/ })
    .waitFor();
  return page.locator('#status').innerText();
};

serve();
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const learn = `http://localhost:${port}/learn/`;

  // The prototype's saved draft and theme move to the versioned names.
  await page.goto(learn + 'tour/');
  await page.evaluate(source => {
    localStorage.setItem('workshop-prototype:flash', source);
    localStorage.setItem('workshop-prototype:theme', 'dark');
  }, starter + '-- from the prototype\n');
  await page.goto(learn + '#flash');
  assert.match(await draft(page), /from the prototype/);
  assert.ok(
    await page.evaluate(() =>
      document.documentElement.classList.contains('dark'),
    ),
  );
  assert.deepEqual(
    await page.evaluate(() =>
      Object.keys(localStorage)
        .filter(key => key.startsWith('workshop'))
        .sort(),
    ),
    [
      'workshop:draft:flash',
      'workshop:last',
      'workshop:theme',
      'workshop:version',
    ],
  );
  await controlled(page);

  // Offline, the Workshop reopens with its draft and runs. The tour,
  // which the Workshop does not keep, does not.
  offline();
  await page.reload();
  assert.equal(await page.locator('#title').innerText(), 'Make it flash');
  assert.match(await draft(page), /from the prototype/);
  assert.equal(await runs(page), 'Light on · 1 waiting');
  await page.goto(learn + '#map');
  await page.locator('#beaconState').filter({ hasText: 'Light on' }).waitFor();
  await assert.rejects(page.goto(learn + 'tour/'));
  await page.waitForTimeout(500);
  await page.goto('about:blank');

  // Back online, edit the draft, then deploy a later build. A second tab
  // stays open on the first build.
  serve();
  await page.goto(learn + '#flash');
  await page.locator('#towerCode .cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\n-- edited before the upgrade');
  const other = await context.newPage();
  const started: string[] = [];
  other.on('worker', item => started.push(new URL(item.url()).pathname));
  await other.goto(learn + '#count');
  await controlled(other);

  const { next, worker, renamed, version } = await upgrade();
  root = next;
  await page.reload();
  // The cached build still opens whole: its page and its own worker.
  assert.equal(await page.locator('#title').innerText(), 'Make it flash');
  assert.equal(await page.evaluate(() => document.body.dataset.worker), worker);
  assert.equal(await runs(page), 'Light on · 1 waiting');
  const toast = page.locator('#update');
  await toast.filter({ hasText: 'An updated Workshop is ready.' }).waitFor();
  await Promise.all([
    page.waitForEvent('load'),
    toast.locator('button').click(),
  ]);

  assert.equal(await page.locator('#title').innerText(), 'Make it flash again');
  assert.match(await draft(page), /edited before the upgrade/);
  assert.equal(
    await page.evaluate(() => document.body.dataset.worker),
    renamed,
  );
  assert.equal(await runs(page), 'Light on · 1 waiting');
  assert.deepEqual(
    await page.evaluate(async () =>
      (await caches.keys()).filter(name => name.startsWith('workshop-')),
    ),
    ['workshop-' + version],
  );

  // The tab left on the first build is told, and never starts the new
  // build's worker with its own lessons. Its own worker may still come
  // from the HTTP cache, otherwise the Run stops.
  await other
    .locator('#update')
    .filter({ hasText: 'updated in another tab' })
    .waitFor();
  await runs(other);
  assert.ok(started.length > 1);
  assert.deepEqual(new Set(started), new Set([worker]));
} finally {
  await browser.close();
  server?.stop(true);
}
