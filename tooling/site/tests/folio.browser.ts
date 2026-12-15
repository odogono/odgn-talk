// Open lesson 8 in the built Folio after a changed colour and timing (#2532).
// The copy must play the learner's signal and leave the Workshop draft and
// the Projects Folio already holds untouched.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';

const dist = join(import.meta.dirname, '../dist');
const starter = readFileSync(
  join(import.meta.dirname, '../lessons/yours/starter.talk'),
  'utf8',
);

// Folio's own records, keyed by id, as JSON so any change shows.
const folioProjects = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<Record<string, string>>((resolve, reject) => {
        const open = indexedDB.open('northtalk-creative');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result
            .transaction('projects')
            .objectStore('projects')
            .getAll();
          all.onerror = () => reject(all.error);
          all.onsuccess = () => {
            open.result.close();
            resolve(
              Object.fromEntries(
                all.result.map(record => [record.id, JSON.stringify(record)]),
              ),
            );
          };
        };
      }),
  );

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  context.setDefaultTimeout(10_000);
  await context.route('https://workshop.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    await route.fulfill({
      path: join(dist, path.endsWith('/') ? path + 'index.html' : path),
    });
  });

  // A learner who already has a Folio Project.
  const folio = await context.newPage();
  await folio.goto('https://workshop.test/folio/');
  await folio.waitForFunction(async () => {
    const dbs = await indexedDB.databases();
    return dbs.some(db => db.name === 'northtalk-creative');
  });
  let existing: Record<string, string> = {};
  for (let i = 0; i < 50 && !Object.keys(existing).length; i++) {
    await folio.waitForTimeout(100);
    existing = await folioProjects(folio);
  }
  assert.ok(Object.keys(existing).length, 'Folio saved no starting Project');
  await folio.close();

  // A slower flash than the starter's 600 ms, then a green beam.
  const timed = starter.replace('wait 600 ms', 'wait 1500 ms');
  assert.notEqual(timed, starter);
  const workshop = await context.newPage();
  await workshop.goto('https://workshop.test/learn/');
  await workshop.evaluate(
    source => localStorage.setItem('workshop-prototype:yours', source),
    timed,
  );
  await workshop.goto('https://workshop.test/learn/#yours');
  await workshop.locator('#transfer').waitFor();
  assert.match(
    await workshop.locator('#transfer').innerText(),
    /artwork.*stay in the Workshop/s,
  );
  await workshop.locator('[data-colour="#61fbaa"]').click();
  const draft = () =>
    workshop.evaluate(() => localStorage.getItem('workshop-prototype:yours'));
  const before = await draft();
  assert.equal(before, timed.replace('#ffcf68', '#61fbaa'));

  const [copy] = await Promise.all([
    context.waitForEvent('page'),
    workshop.locator('#transferOpen').click(),
  ]);
  await copy.getByText('Opened a fresh copy of the shared Project').waitFor();
  await copy.locator('[data-play]').click();
  const tower = copy.locator('#reader [data-element="lighthouse"]');
  await tower.waitFor();
  // Record each change to the beam against the click's time.
  await copy.evaluate(() => {
    const beam = document.querySelector<HTMLElement>(
      '#reader [data-element="beam"]',
    )!;
    const log: { at: number; fill: string; lit: boolean }[] = [];
    (window as unknown as { beamLog: typeof log }).beamLog = log;
    const start = performance.now();
    new MutationObserver(() => {
      const lit = !beam.classList.contains('hidden');
      if (log.at(-1)?.lit !== lit) {
        log.push({
          at: performance.now() - start,
          lit,
          fill: beam.style.background,
        });
      }
    }).observe(beam, { attributes: true });
  });
  await tower.click();
  await copy.waitForFunction(
    () =>
      (window as unknown as { beamLog: { lit: boolean }[] }).beamLog.length >=
      2,
  );
  const [on, off] = await copy.evaluate(
    () =>
      (
        window as unknown as {
          beamLog: { at: number; fill: string; lit: boolean }[];
        }
      ).beamLog,
  );
  assert.ok(on?.lit && on.at < 500, `Beam lit late: ${JSON.stringify(on)}`);
  assert.equal(on.fill, 'rgb(97, 251, 170)');
  // The starter would go dark at 600 ms.
  assert.ok(
    off && !off.lit && off.at - on.at >= 1400 && off.at - on.at < 2500,
    `Beam timing: ${JSON.stringify([on, off])}`,
  );

  // A new Project beside the existing ones, which stay as they were.
  const after = await folioProjects(copy);
  for (const [id, record] of Object.entries(existing)) {
    assert.equal(after[id], record, `Folio Project ${id} changed`);
  }
  assert.equal(
    Object.keys(after).length,
    Object.keys(existing).length + 1,
    'Opening in Folio did not add exactly one Project',
  );

  // The Workshop tab and its draft are untouched.
  assert.equal(workshop.url(), 'https://workshop.test/learn/#yours');
  assert.equal(await draft(), before);
  await workshop.reload();
  await workshop.locator('#transfer').waitFor();
  const code = await workshop.locator('#towerCode').innerText();
  assert.ok(code.includes('wait 1500 ms') && code.includes('#61fbaa'));
} finally {
  await browser.close();
}
