import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false,
  envFile: false,
  resolve: { alias: [
    { find: /^@\/services\/audio$/, replacement: resolve('src/services/audio/AudioCacheManager.ts') },
    { find: '@', replacement: resolve('src') },
  ] },
  optimizeDeps: {
    noDiscovery: true,
    include: ['@testing-library/react', 'react', 'dexie', 'zustand', 'zustand/middleware', 'zustand/react/shallow'],
  },
  server: { host: '127.0.0.1', port: 0, hmr: false },
});
let context;
try {
  await server.listen();
  const origin = server.resolvedUrls.local[0];
  const browser = await chromium.connectOverCDP(process.env.ZERO_MAC_CDP_URL);
  context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(origin).origin) return route.abort();
    if (url.pathname === '/probe') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Cache probe</title>' });
    if (url.pathname === '/src/hooks/useTTSProvider.ts') return route.fulfill({
      contentType: 'text/javascript',
      body: `window.providerRequests = 0;
        export const useTTSProvider = () => () => {
          window.providerRequests++;
          throw new Error('Cache miss reached provider selection');
        };`,
    });
    return route.continue();
  });
  const page = await context.newPage();
  await page.goto(new URL('probe', origin).href);
  const results = await page.evaluate(async () => (await import('/tests/cache-eviction/probe.mjs')).probe());
  await new Promise(resolve => process.stdout.write(JSON.stringify(results, null, 2) + '\n', resolve));
  const chunk = '[projectId+chunkIndex]';
  const expected = {
    cold: ['00 ff', [chunk]],
    readiness: [{ 0: 'ready', 1: 'ready' }, ['projectId']],
    'old row after eviction': ['00 ff', ['audioCache']],
    warm: ['7f ff', []],
    'known misses': [[null, null, null], []],
    evicted: ['00 ff', [chunk]],
    'playback request': [{ bytes: '00 ff', status: 'ready', providerRequests: 0 }, [chunk]],
    'other provider': [null, [chunk]],
    'other voice': [null, [chunk]],
    'other project': ['80 ff', [chunk]],
    'other project warm': ['80 ff', []],
    'saved over evicted': ['c0 ff', []],
    'saved after prefetch': ['c0 ff', []],
    'evicted before clear': ['00 ff', [chunk]],
    'cleared rows': [0, ['projectId']],
    'cleared old': [null, [chunk]],
    'cleared new': [null, [chunk]],
    'other project after clear': ['80 ff', []],
    'fully evicted': [false, []],
    'fully evicted read': ['40 ff', [chunk]],
  };
  for (const [label, [value, reads]] of Object.entries(expected)) {
    assert.deepEqual(results[label], { value, reads }, label);
  }
} finally {
  await context?.close();
  await server.close();
}
// Release this process's CDP connection and leave the shared Chromium running.
process.exit(0);
