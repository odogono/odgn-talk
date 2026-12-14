// Exercise the built Workshop in a fresh browser context, including the worker.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright';

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  await page.route('https://workshop.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    await route.fulfill({
      path: join(
        import.meta.dirname,
        '../dist',
        path === '/learn/' ? 'learn/index.html' : path,
      ),
    });
  });

  const key = 'workshop-prototype:map:beacon';
  const saved = () => page.evaluate(k => localStorage.getItem(k), key);
  const click = (selector: string) => page.locator(selector).click();
  const state = (text: string) =>
    page.locator('#beaconState').filter({ hasText: text }).waitFor();
  const preview = async (colour: string) => {
    await click(`[data-colour="${colour}"]`);
    await click('#previewSignal');
    await state('Preview · Light on · ' + colour);
  };
  const apply = async (colour: string) => {
    await preview(colour);
    await click('#applySignal');
    await state('Your signal · Light on · ' + colour);
  };
  const pink = '#ff87ee';
  const green = '#61fbaa';
  await page.goto('https://workshop.test/learn/#yours');
  await apply(pink);
  await page.reload();
  await state(pink);
  const first = await saved();
  assert.ok(first);
  await click('#begin');
  await preview(green);
  await click('#previewActions a');
  assert.equal(await saved(), first);
  await page.evaluate(() =>
    localStorage.setItem('workshop-prototype:yours', 'on click {'),
  );
  await page.reload();
  await click('#previewSignal');
  await state('Stopped');
  assert.ok(await page.locator('#applySignal').isDisabled());
  await click('#previewActions a');
  await click('#reset');
  await click('#mapLink');
  await state(pink);
  assert.equal(await saved(), first);

  await click('#begin');
  await apply(green);
  await click('#previousSignal');
  await state(pink);
  await click('#previousSignal');
  await state(green);

  // A broken current Script must not displace the last working backup.
  await page.evaluate(k => {
    const versions = JSON.parse(localStorage.getItem(k)!);
    versions.current = 'on click {';
    localStorage.setItem(k, JSON.stringify(versions));
  }, key);
  await page.reload();
  await state('Stopped');
  await click('#begin');
  await apply(green);
  await click('#previousSignal');
  await state(pink);
  await click('#originalSignal');
  await state('Original · Light on');
} finally {
  await browser.close();
}
