import { test as base } from '@playwright/test';

export const test = base.extend({
  browser: [async ({ playwright }, use) => {
    // Connect to an existing Chromium instance when a CDP endpoint is provided.
    const cdpURL = process.env.PLAYWRIGHT_CDP_URL;
    if (cdpURL) {
      await use(await playwright.chromium.connectOverCDP(cdpURL));
    } else {
      const browser = await playwright.chromium.launch();
      try {
        await use(browser);
      } finally {
        await browser.close();
      }
    }
  }, { scope: 'worker' }],
});
