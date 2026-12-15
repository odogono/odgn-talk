// Serves the built site to Playwright at a fixed origin, without a server.
// The offline test needs a real server for its service worker instead.
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright';

export const origin = 'https://workshop.test';
const dist = join(import.meta.dirname, '../dist');

/** A body replaces the file at that path; an empty body is a 404. */
export type Override = (path: string) => string | undefined;

export const serveDist = (target: BrowserContext | Page, override?: Override) =>
  target.route(origin + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const body = override?.(path);
    if (body !== undefined) {
      await route.fulfill({
        contentType: 'text/javascript',
        status: body ? 200 : 404,
        body,
      });
      return;
    }
    await route.fulfill({
      path: join(dist, path.endsWith('/') ? path + 'index.html' : path),
    });
  });
