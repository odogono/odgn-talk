// Release checks for the built Lighthouse chapter (#2534): every lesson by
// its stable link, keyboard use, narrow screens, themes, reduced motion and
// recovery from a broken, runaway or unresponsive worker.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';

const dist = join(import.meta.dirname, '../dist');
const manifest: { id: string }[] = JSON.parse(
  readFileSync(join(import.meta.dirname, '../lessons/manifest.json'), 'utf8'),
);
const origin = 'https://workshop.test';
const learn = origin + '/learn/';

const status = async (page: Page, text: string | RegExp) => {
  try {
    await page.locator('#status').filter({ hasText: text }).waitFor();
  } catch {
    const { status, message } = await page.evaluate(() => ({
      status: document.getElementById('status')!.textContent,
      message: document.getElementById('message')!.textContent,
    }));
    throw new Error(
      `Expected scene status ${text}, saw "${status}" with "${message}"`,
    );
  }
};
// The page must never scroll sideways; the map pans inside its own box.
const noSidewaysScroll = async (page: Page, where: string) => {
  const { scroll, width } = await page.evaluate(() => ({
    scroll: document.scrollingElement!.scrollWidth,
    width: window.innerWidth,
  }));
  assert.ok(scroll <= width, `${where} scrolls sideways: ${scroll} > ${width}`);
};
const replaceDraft = async (page: Page, source: string) => {
  await page.locator('#towerCode .cm-content').click();
  await page.keyboard.press('ControlOrMeta+A');
  // Insert in one go so the editor adds no closing lines.
  await page.keyboard.insertText(source);
};

const browser = await chromium.launch();
try {
  const context = await browser.newContext({
    reducedMotion: 'reduce',
    colorScheme: 'dark',
    // The offline test covers the service worker. Here it would serve the
    // cached runtime worker past the broken ones below.
    serviceWorkers: 'block',
  });
  context.setDefaultTimeout(10_000);
  // Tests can swap the worker for a broken one.
  let worker: ((path: string) => string | undefined) | undefined;
  await context.route(origin + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const replaced = worker?.(path);
    if (replaced !== undefined) {
      await route.fulfill({
        contentType: 'text/javascript',
        status: replaced ? 200 : 404,
        body: replaced,
      });
      return;
    }
    await route.fulfill({
      path: join(dist, path.endsWith('/') ? path + 'index.html' : path),
    });
  });
  const page = await context.newPage();

  // A first visit follows the reader's dark preference and the map, starting
  // paused for reduced motion, reports the light in text.
  await page.goto(learn);
  assert.ok(
    await page.evaluate(() =>
      document.documentElement.classList.contains('dark'),
    ),
  );
  await page.locator('#pauseBeacon', { hasText: 'Play' }).waitFor();
  assert.match(
    await page.locator('#beaconState').innerText(),
    /Light (on|off)/,
  );
  assert.equal(
    await page.locator('meta[name="robots"]').count(),
    0,
    'the released Workshop can be indexed',
  );
  assert.equal(await page.locator('#variants').count(), 0);

  // Keyboard only: the start link opens lesson 1 with its title focused, and
  // the lighthouse answers Enter with a visible focus ring.
  await page.locator('#begin').focus();
  await page.keyboard.press('Enter');
  await page
    .locator('#title:focus', { hasText: 'Turn on the light' })
    .waitFor();
  await page.locator('#tower').focus();
  assert.notEqual(
    await page
      .locator('#tower')
      .evaluate(e => getComputedStyle(e).outlineStyle),
    'none',
  );
  await page.keyboard.press('Enter');
  await status(page, 'Light on');

  // Lessons lists every lesson in manifest order. Each stable link opens its
  // lesson, and Next walks the chapter back to the map.
  await page.locator('#contents').click();
  const links = await page
    .locator('#list a')
    .evaluateAll(items => items.map(a => a.getAttribute('href')));
  assert.deepEqual(
    links,
    manifest.map(({ id }) => '#' + id),
  );
  await page.keyboard.press('Escape');
  await page.goto(learn + '#map');
  for (const [index, { id }] of manifest.entries()) {
    await page.goto(learn + '#' + id);
    await page.locator('#title:focus').waitFor();
    await status(page, /Light|Signal|Waiting|Ready/);
    const next = await page.locator('#next').getAttribute('href');
    assert.equal(next, '#' + (manifest[index + 1]?.id ?? 'map'));
    // An open hint and solution stay inside the guide on a phone.
    await page.setViewportSize({ width: 360, height: 740 });
    for (const summary of await page.locator('#work summary').all()) {
      if (await summary.isVisible()) {
        await summary.click();
      }
    }
    await noSidewaysScroll(page, `lesson ${id} at 360 px`);
    await page.setViewportSize({ width: 1280, height: 800 });
    await noSidewaysScroll(page, `lesson ${id} at 1280 px`);
  }
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(learn + '#map');
  await noSidewaysScroll(page, 'the map at 360 px');
  assert.ok(await page.locator('#beacon').isVisible());
  await page.setViewportSize({ width: 1280, height: 800 });

  // A syntax error stops the scene with an explanation. Reset recovers.
  await page.goto(learn + '#signal');
  await status(page, 'Light off');
  await replaceDraft(page, 'on click {button: 0}\n  show beam\n');
  await page.locator('#message.error').waitFor();
  await page.locator('#run').click();
  await status(page, 'Stopped · edit and Run');
  await page.locator('#reset').click();
  await status(page, 'Light off');
  await page.locator('#tower').click();
  await status(page, 'Light on');

  // A loop with no wait ends with advice instead of hanging the page, and
  // the lighthouse still runs after Reset.
  await replaceDraft(
    page,
    'on click {button: 0}\n  repeat forever\n    show beam\n    hide beam\n  end repeat\nend click',
  );
  await page.locator('#run').click();
  await status(page, 'Stopped · edit and Run');
  assert.match(
    await page.locator('#message').innerText(),
    /too many steps|line limit|fuel/i,
  );
  await page.locator('#reset').click();
  await page.locator('#tower').click();
  await status(page, 'Light on');

  // A worker that cannot load, and one that never answers, both stop with
  // a message. Run starts a fresh worker once it works again.
  const workerPath = new URL(
    await page.evaluate(() => document.body.dataset.worker!),
    learn,
  ).pathname;
  worker = path => (path === workerPath ? '' : undefined);
  await page.reload();
  await status(page, 'Stopped · edit and Run');
  assert.match(await page.locator('#message').innerText(), /could not start/);
  worker = path =>
    path === workerPath ? 'self.onmessage = () => {};' : undefined;
  await page.reload();
  await status(page, 'Stopped · edit and Run');
  assert.match(await page.locator('#message').innerText(), /too long/);
  worker = undefined;
  await page.locator('#run').click();
  await status(page, /Light on/);

  // The theme toggle overrides the preference and survives a reload.
  await page.locator('#theme').click();
  await page.reload();
  assert.equal(
    await page.evaluate(() =>
      document.documentElement.classList.contains('dark'),
    ),
    false,
  );
} finally {
  await browser.close();
}
