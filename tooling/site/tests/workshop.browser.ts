// Release checks for the built Lighthouse chapter (#2534): every lesson by
// its stable link, keyboard use, narrow screens, themes, reduced motion,
// challenge checks, Pause and recovery from a broken, runaway or unresponsive
// worker.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { origin, serveDist, type Override } from './serve-dist';

const lessonsDir = join(import.meta.dirname, '../lessons');
const manifest: { challenge?: boolean; id: string }[] = JSON.parse(
  readFileSync(join(lessonsDir, 'manifest.json'), 'utf8'),
);
const challenges = manifest.filter(item => item.challenge).map(item => item.id);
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
  let worker: Override | undefined;
  await serveDist(context, path => worker?.(path));
  const page = await context.newPage();

  // A first visit follows the reader's dark preference and the map, starting
  // paused for reduced motion, reports the light in text.
  await page.goto(learn);
  assert.ok(
    await page.evaluate(() =>
      document.documentElement.classList.contains('dark'),
    ),
  );
  // It keeps following the preference while the page is open.
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(
    () => !document.documentElement.classList.contains('dark'),
  );
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() =>
    document.documentElement.classList.contains('dark'),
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

  // Keyboard only: Tab reaches the start link, which opens lesson 1 with its
  // title focused. From there Tab reaches the lighthouse, which shows a focus
  // ring and answers Enter, then the editor, and Tab leaves the editor again.
  const tabTo = async (selector: string, limit = 40) => {
    for (let i = 0; i < limit; i++) {
      await page.keyboard.press('Tab');
      if (
        await page
          .locator(selector)
          .evaluate(
            e =>
              e === document.activeElement ||
              e.contains(document.activeElement),
          )
      ) {
        return;
      }
    }
    assert.fail(`Tab never reached ${selector}`);
  };
  await page.locator('body').focus();
  await tabTo('#begin');
  await page.keyboard.press('Enter');
  await page
    .locator('#title:focus', { hasText: 'Turn on the light' })
    .waitFor();
  await tabTo('#tower');
  assert.notEqual(
    await page
      .locator('#tower')
      .evaluate(e => getComputedStyle(e).outlineStyle),
    'none',
  );
  await page.keyboard.press('Enter');
  await status(page, 'Light on');
  await tabTo('#towerCode .cm-content');
  await page.keyboard.press('Tab');
  assert.equal(
    await page.evaluate(() =>
      Boolean(document.activeElement?.closest('.cm-content')),
    ),
    false,
    'Tab leaves the editor',
  );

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

  // Each optional challenge: the starter fails its check, the worked solution
  // passes, and the learner's draft is what gets checked.
  for (const id of challenges) {
    await page.goto(learn + '#' + id);
    await status(page, /Light|Signal|Waiting/);
    const check = page.locator('#check');
    const feedback = page.locator('#feedback');
    const { success } = JSON.parse(
      readFileSync(join(lessonsDir, id, 'check.json'), 'utf8'),
    );
    await check.click();
    await feedback
      .filter({ hasNotText: 'Checking…' })
      .filter({ hasText: /./ })
      .waitFor();
    assert.notEqual(await feedback.innerText(), success, `${id} starter`);
    if (await page.locator('#towerScript').isVisible()) {
      await page.locator('#towerScript').click();
    }
    await replaceDraft(
      page,
      readFileSync(join(lessonsDir, id, 'solution.talk'), 'utf8'),
    );
    await check.click();
    await feedback.filter({ hasText: success }).waitFor();
    await page.locator('#reset').click();
  }

  // Pause holds an active Run, refuses another click, and Resume lets it
  // finish where it left off.
  await page.goto(learn + '#flash');
  await status(page, 'Light off');
  await page.locator('#tower').click();
  await status(page, /Light on · 1 waiting/);
  await page.locator('#watch summary').click();
  await page.locator('#pause').click();
  await status(page, 'Light on · paused');
  await page.locator('#tower').click();
  await page.locator('#message', { hasText: 'Resume the Run' }).waitFor();
  await page.waitForTimeout(2500);
  await status(page, 'Light on · paused');
  await page.locator('#pause', { hasText: 'Resume' }).click();
  await status(page, /^Light off$/);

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
