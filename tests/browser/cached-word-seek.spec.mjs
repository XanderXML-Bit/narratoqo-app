import { expect, test } from '@playwright/test';

const source = '...🦉 Moss lives here.\n\nMoss returns.';

test.use({ launchOptions: { executablePath: process.env.NARRATOQO_CHROME } });

/** Create a project from `text`, cache 3 s of audio per paragraph, and open paused Full Audio Mode. */
async function openCachedAudio({ page, context, baseURL, hasTouch }, text, timings) {
  const external = [];
  const errors = [];
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (/^https?:$/.test(url.protocol) && url.origin !== baseURL) {
      external.push(url.origin);
      return route.abort();
    }
    return route.continue();
  });
  page.on('pageerror', error => errors.push(String(error)));
  await page.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.src.startsWith('blob:')) window.cachedWordSeekAudio = this;
      return play.call(this);
    };
  });
  const button = name => page.getByRole('button', { name, exact: typeof name === 'string' });
  await page.goto('/');
  await button('Create new project').click();
  await page.locator('#text-input').fill(text);
  await page.locator('#project-title').fill('Cached paragraphs');
  await button('Create Project').click();
  await expect(page).toHaveURL(/\/project\//);
  await page.evaluate(async timings => {
    const projectId = location.pathname.split('/').at(-1);
    const rate = 44_100;
    const bytes = new ArrayBuffer(44 + rate * 3 * 2);
    const wav = new DataView(bytes);
    for (const [offset, tag] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']]) {
      [...tag].forEach((char, index) => wav.setUint8(offset + index, char.charCodeAt(0)));
    }
    for (const [offset, value] of [[4, bytes.byteLength - 8], [16, 16], [24, rate], [28, rate * 2], [40, bytes.byteLength - 44]]) {
      wav.setUint32(offset, value, true);
    }
    for (const [offset, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) wav.setUint16(offset, value, true);
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('narratoqo');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('audioCache', 'readwrite');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        const cache = tx.objectStore('audioCache');
        for (const [chunkIndex, words] of timings.entries()) {
          new Int16Array(bytes, 44).fill(1000 * (chunkIndex + 1));
          const blob = new Blob([bytes], { type: 'audio/wav' });
          cache.put({
            id: `${projectId}-${chunkIndex}`, projectId, chunkIndex, blob,
            timing: words,
            provider: 'kokoro', voiceId: 'af_heart', createdAt: new Date(0), accessedAt: new Date(), sizeBytes: blob.size,
          });
        }
      });
    } finally {
      db.close();
    }
  }, timings);
  await page.reload();
  await expect(page.locator('main :is(.lucide-circle-check, .lucide-circle-check-big)')).toHaveCount(2);
  if (hasTouch) await button('Open menu').tap();
  await button(/^Full Audio/).first().click();
  await button('Pause').click();
  await expect(button('Play')).toBeVisible();
  return { external, errors, button };
}

for (const [width, height, hasTouch] of [[390, 844, true], [1440, 900, false]]) {
  test.describe(`${width}px`, () => {
    test.use({ viewport: { width, height }, isMobile: hasTouch, hasTouch });

    test('cached word seeks stay in their source paragraph', async ({ page, context, baseURL }, testInfo) => {
      const { external, errors, button } = await openCachedAudio({ page, context, baseURL, hasTouch }, source,
        [[], ['Moss', 'provider-only', 'returns.'].map((word, index) => ({ word, startTime: index * 0.8, endTime: index * 0.8 + 0.7 }))]);

      const prose = page.locator('main .prose');
      const moss = button('Seek to word: Moss');
      await expect(moss).toHaveCount(1);
      const observations = [];
      async function capture(label) {
        const state = await prose.evaluate(element => {
          const controls = [...element.querySelectorAll('[role="button"]')].map(control => {
            const prefix = document.createRange();
            prefix.selectNodeContents(element);
            prefix.setEndBefore(control);
            return { word: control.textContent, offset: prefix.toString().length, active: control.hasAttribute('aria-current') };
          });
          const footer = document.querySelector('footer');
          return { text: element.textContent, controls, clock: footer.querySelector('.tabular-nums').textContent,
            audioTime: window.cachedWordSeekAudio.currentTime, paused: window.cachedWordSeekAudio.paused,
            segment: footer.innerText.match(/Segment \d+ of \d+/)?.[0] };
        });
        observations.push({ label, ...state });
        const png = await page.screenshot({ path: testInfo.outputPath(`${label}.png`) });
        await testInfo.attach(label, { body: png, contentType: 'image/png' });
        return state;
      }

      const returns = button('Seek to word: returns.');
      await (hasTouch ? returns.tap() : returns.click());
      await expect(returns).toHaveAttribute('aria-current', 'true');
      const forward = await capture('forward');
      await (hasTouch ? moss.tap() : moss.press('Enter'));
      await expect(moss).toHaveAttribute('aria-current', 'true');
      const backward = await capture('backward');
      const trace = { browser: page.context().browser().version(), width, height, hasTouch, external, errors, observations };
      await testInfo.attach('dom-ranges', { body: JSON.stringify(trace, null, 2), contentType: 'application/json' });
      expect(external).toEqual([]);
      expect(errors).toEqual([]);
      for (const state of observations) {
        expect(state.text).toBe(source);
        expect(state.segment).toBe('Segment 2 of 2');
        expect(state.paused).toBe(true);
        expect(state.controls.map(({ word, offset }) => [word, offset])).toEqual([['Moss', 24], ['returns.', 29]]);
      }
      expect(forward.clock).toBe('0:04');
      expect(forward.audioTime).toBeCloseTo(4.6, 5);
      expect(forward.controls.find(control => control.active)?.offset).toBe(29);
      expect(backward.clock).toBe('0:03');
      expect(backward.audioTime).toBeCloseTo(3, 5);
      expect(backward.controls.find(control => control.active)?.offset).toBe(24);
    });

    // Only the stored range of the second paragraph's first "Moss" differs between these rows.
    for (const [charStart, charEnd, offset] of [[0, 4, 24], [12, 16, 36]]) {
      test(`a stored range [${charStart}, ${charEnd}) places the repeated word at ${offset}`, async ({ page, context, baseURL }) => {
        const { external, errors, button } = await openCachedAudio({ page, context, baseURL, hasTouch },
          '...🦉 Moss lives here.\n\nMoss fades. Moss returns.',
          [[], [{ word: 'Moss', startTime: 1, endTime: 1.7, charStart, charEnd },
            { word: 'returns.', startTime: 2, endTime: 2.7 }]]);
        const moss = button('Seek to word: Moss');
        const returns = button('Seek to word: returns.');
        const offsetOf = locator => locator.evaluate(control => {
          const prefix = document.createRange();
          prefix.selectNodeContents(control.closest('.prose'));
          prefix.setEndBefore(control);
          return prefix.toString().length;
        });
        const audio = () => page.evaluate(() => {
          const { currentTime, paused } = window.cachedWordSeekAudio;
          return { currentTime, paused };
        });
        const press = locator => hasTouch ? locator.tap() : locator.click();
        async function expectSecondsAt(seconds) {
          await expect.poll(async () => (await audio()).currentTime).toBeCloseTo(seconds, 5);
          expect((await audio()).paused).toBe(true);
        }
        async function expectMossSelected() {
          await expectSecondsAt(4);
          await expect(moss).toHaveAttribute('aria-current', 'true');
          await expect(page.locator('main [aria-current]')).toHaveCount(1);
        }

        await press(returns);
        await expectSecondsAt(5);
        await expect(moss).toHaveCount(1);
        await button('Close Full Audio Mode').focus();
        await page.keyboard.press('Tab');
        await expect(moss).toBeFocused();
        expect(await offsetOf(moss)).toBe(offset);
        await page.keyboard.press('Enter');
        await expectMossSelected();
        await expect(moss).toBeFocused();

        await press(returns);
        await expectSecondsAt(5);
        await press(moss);
        await expectMossSelected();
        expect(external).toEqual([]);
        expect(errors).toEqual([]);
      });
    }
  });
}
