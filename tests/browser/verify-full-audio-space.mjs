import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from '@playwright/test';
import { createServer } from 'vite';

// Run from the repository root after installing its locked dependencies.
// Usage: node tests/browser/verify-full-audio-space.mjs chromium [trace.json]
const [engine = 'chromium', output] = process.argv.slice(2);
const browserType = { chromium, firefox }[engine];
assert.ok(browserType, 'Specify chromium or firefox');
const fixture = fileURLToPath(new URL('./full-audio-space/fixture.jsx', import.meta.url));
const server = await createServer({
  configFile: false,
  envFile: false,
  esbuild: { jsx: 'automatic' },
  server: { host: '127.0.0.1', port: 0, hmr: false },
  optimizeDeps: { noDiscovery: true, include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-dev-runtime', 'lucide-react'] },
  resolve: { alias: [
    ...['hooks/useFullAudioPlayer', 'hooks/useTTSProvider', 'stores', 'services/audio/AudioExporter']
      .map(name => ({ find: `@/${name}`, replacement: fixture })),
    { find: '@', replacement: fileURLToPath(new URL('../../src', import.meta.url)) },
  ] },
  plugins: [{ name: 'full-audio-fixture', configureServer(vite) {
    vite.middlewares.use('/space', (_request, response) => {
      response.setHeader('Content-Type', 'text/html');
      response.end(`<!doctype html><meta charset="utf-8"><title>Full audio keyboard test</title>
        <div id="mount"></div><button id="native">Native reference</button>
        <span id="sink" tabindex="-1">Focus destination</span><button id="outside">Outside</button>
        <script type="module" src="/tests/browser/full-audio-space/fixture.jsx"></script>`);
    });
  } }],
});

const wordLabel = 'Seek to word: Sable';
const playLabel = /^(Play|Pause)$/;
const seek = (type = 'keydown') => ['seek', 2.625, type, wordLabel, type === 'keydown' ? false : undefined];
const toggle = (type, target) => ['toggle', undefined, type, target, type === 'keydown' ? false : undefined];
const read = page => page.evaluate(() => window.fixture.read());
const down = page => page.keyboard.down('Space');
const up = page => page.keyboard.up('Space');
const word = page => page.getByRole('button', { name: wordLabel });
const player = page => page.getByRole('button', { name: playLabel });
const outside = page => page.locator('#outside');
const background = async page => {
  await page.getByRole('heading', { name: 'Full Audio Mode' }).evaluate(el => {
    el.tabIndex = -1;
    el.focus();
  });
};

function actions(trace, expected) {
  assert.deepEqual(trace.calls.map(call => {
    const origin = trace.events.find(event => event.id === call.event);
    assert.ok(origin?.trusted, 'Expected a trusted action origin');
    return [call.action, call.time, origin.type, origin.target, origin.repeat];
  }), expected, 'ordered player actions');
}

const results = [];
let browser;
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await browserType.launch({ headless: true });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  async function run(name, playing, drive, verify, native = false) {
    await page.goto(`${origin}/space${native ? '?native' : ''}`);
    await page.waitForFunction(() => Boolean(window.fixture)).catch(error => {
      throw new Error(`Fixture did not initialize: ${pageErrors.join('; ') || error.message}`, { cause: error });
    });
    if (!native) {
      await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
      if (!playing) await player(page).click();
      await page.getByRole('button', { name: playing ? 'Pause' : 'Play', exact: true }).waitFor();
    }
    await page.evaluate(() => window.fixture.clear());
    const before = await read(page);
    const during = await drive(page);
    const trace = await read(page);
    try {
      assert.deepEqual(pageErrors, [], 'browser errors');
      if (!native) assert.equal(before.isPlaying, playing, 'starting playback');
      verify(trace, during);
      results.push({ name, playing, trace, during, passed: true });
    } catch (error) {
      results.push({ name, playing, trace, during, passed: false, reason: error.message });
    }
    // Release the driver's key even if the old view never received keyup.
    await up(page);
    return trace;
  }

  function end(trace, playing, time = 0) {
    assert.equal(trace.isPlaying, playing, 'ending playback');
    assert.equal(trace.currentTime, time, 'ending position');
  }

  const clicks = (trace, target) => trace.events.filter(event => event.type === 'click' && event.target === target);
  const nativePress = async (page, button, interruption, canMoveToWord = false) => {
    await button.focus();
    await down(page);
    if (interruption === 'move') {
      if (canMoveToWord) await word(page).focus();
      else await page.locator('#sink').focus();
    }
    if (interruption === 'remove') {
      if (await button.getAttribute('id') === 'native') await button.evaluate(el => el.remove());
      else {
        await page.evaluate(() => window.fixture.close());
        await button.waitFor({ state: 'detached' });
      }
    }
    await down(page);
    const during = await read(page);
    await up(page);
    return during;
  };

  const references = new Map();
  for (const scenario of ['hold', 'move', 'remove']) {
    references.set(scenario, await run(`standalone ${scenario}`, null,
      page => nativePress(page, page.locator('#native'), scenario), (trace, during) => {
        assert.equal(clicks(during, 'native').length, 0);
        if (scenario === 'hold') assert.equal(clicks(trace, 'native').length, 1);
      }, true));
  }

  for (const playing of [false, true]) {
    const transportLabel = playing ? 'Pause' : 'Play';
    for (const source of ['word', 'background']) {
      const fromWord = source === 'word';
      const expected = fromWord ? [seek()] : [toggle('keydown', 'h1')];
      for (const transition of ['hold', 'transfer', 'transfer with repeat']) {
        const repeat = transition !== 'transfer';
        await run(`${source} ${transition}`, playing, async page => {
          if (fromWord) await word(page).focus();
          else await background(page);
          await down(page);
          const during = await read(page);
          if (transition !== 'hold') await player(page).focus();
          if (repeat) await down(page);
          await up(page);
          return during;
        }, (trace, during) => {
          actions(trace, expected);
          actions(during, expected);
          assert.equal(trace.events.some(event => event.type === 'click'), false, 'no retargeted click');
          const keydowns = trace.events.filter(event => event.type === 'keydown');
          assert.deepEqual(keydowns.map(event => event.repeat), repeat ? [false, true] : [false]);
          assert.ok(keydowns.every(event => event.canceled), 'claimed keydowns cancel browser defaults');
          end(trace, fromWord ? playing : !playing, fromWord ? 2.625 : 0);
        });
      }
    }

    for (const transition of ['focus returns', 'word removed']) {
      await run(`word ${transition}`, playing, async page => {
        await word(page).focus();
        await down(page);
        const during = await read(page);
        if (transition === 'word removed') await word(page).evaluate(el => el.remove());
        await player(page).focus();
        await down(page);
        if (transition === 'focus returns') await word(page).focus();
        await up(page);
        return during;
      }, (trace, during) => {
        actions(during, [seek()]);
        actions(trace, [seek()]);
        assert.ok(trace.events.find(event => event.repeat)?.canceled, 'transport repeat canceled');
        assert.equal(trace.events.some(event => event.type === 'click'), false);
        end(trace, playing, 2.625);
      });
    }

    for (const scenario of ['hold', 'move', 'remove']) {
      await run(`native transport ${scenario}`, playing,
        page => nativePress(page, player(page), scenario, true), (trace, during) => {
          actions(during, []);
          const expected = clicks(references.get(scenario), 'native');
          assert.ok(expected.length <= 1);
          assert.deepEqual(clicks(trace, transportLabel).map(({ trusted, detail }) => [trusted, detail]),
            expected.map(({ trusted, detail }) => [trusted, detail]));
          assert.deepEqual(trace.events.filter(event => event.type === 'keydown').map(event => event.canceled),
            references.get(scenario).events.filter(event => event.type === 'keydown').map(event => event.canceled));
          actions(trace, expected.map(() => toggle('click', transportLabel)));
          end(trace, expected.length ? !playing : playing);
          if (scenario === 'remove') { assert.equal(trace.mounted, false); assert.equal(trace.unloaded, 1); }
        });
    }

    await run('teardown without keyup then reopen', playing, async page => {
      await word(page).focus();
      await down(page);
      const during = await read(page);
      await page.keyboard.press('Escape');
      await word(page).waitFor({ state: 'detached' });
      await page.evaluate(() => window.fixture.open());
      await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
      await background(page);
      await down(page);
      await up(page);
      const reopened = await read(page);
      await page.keyboard.press('Space');
      return { during, reopened };
    }, (trace, { during, reopened }) => {
      actions(during, [seek()]);
      end(during, playing, 2.625);
      actions(reopened, [seek()]);
      end(reopened, true);
      actions(trace, [seek(), toggle('keydown', 'h1')]);
      assert.equal(trace.unloaded, 1);
      end(trace, false);
    });

    await run('teardown without keyup then Tab to reopened transport', playing, async page => {
      await word(page).focus();
      await down(page);
      const during = await read(page);
      await page.keyboard.press('Escape');
      await word(page).waitFor({ state: 'detached' });
      await page.evaluate(() => window.fixture.open());
      await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
      const path = [];
      while (!playLabel.test(path.at(-1)) && path.length < 12) {
        await page.keyboard.press('Tab');
        path.push(await page.evaluate(() => document.activeElement.getAttribute('aria-label')));
      }
      await down(page);
      const repeated = await read(page);
      await up(page);
      const released = await read(page);
      await page.keyboard.press('Space');
      return { during, path, repeated, released };
    }, (trace, { during, path, repeated, released }) => {
      actions(during, [seek()]);
      end(during, playing, 2.625);
      assert.equal(path[0], 'Close Full Audio Mode', 'Tab starts at Close');
      assert.ok(path.includes(wordLabel), 'Tab passes Sable');
      assert.match(path.at(-2) ?? '', /^Seek backward/);
      assert.equal(path.at(-1), 'Pause', 'Tab reaches Pause');
      for (const step of [repeated, released]) {
        actions(step, [seek()]);
        assert.equal(step.events.some(event => event.type === 'click'), false, 'retained press clicks nothing');
        end(step, true);
      }
      assert.ok(repeated.events.find(event => event.repeat)?.canceled, 'retained repeat canceled on transport');
      // The fresh press must match one native button activation in this engine.
      const native = clicks(references.get('hold'), 'native');
      assert.equal(native.length, 1);
      assert.deepEqual(clicks(trace, 'Pause').map(({ trusted, detail }) => [trusted, detail]),
        native.map(({ trusted, detail }) => [trusted, detail]));
      actions(trace, [seek(), toggle('click', 'Pause')]);
      assert.equal(trace.unloaded, 1);
      end(trace, false);
    });

    for (const [phase, buttonLabel] of [
      ['loading', 'Close Full Audio Mode'], ['loading', 'Cancel'],
      ['error', 'Close Full Audio Mode'], ['error', 'Go Back'],
    ]) {
      await run(`held Space at ${phase} ${buttonLabel}`, playing, async page => {
        await word(page).focus();
        await down(page);
        await page.keyboard.press('Escape');
        await word(page).waitFor({ state: 'detached' });
        await page.evaluate(() => {
          window.fixture.holdAudioLookup();
          window.fixture.open();
        });
        await page.getByRole('status').waitFor();
        if (phase === 'error') {
          await page.evaluate(() => window.fixture.failAudioLookup());
          await page.getByText('Fixture audio lookup failed').waitFor();
        }
        const button = page.getByRole('button', { name: buttonLabel, exact: true });
        for (let tab = 0; tab < 2 && !await button.evaluate(el => el === document.activeElement); tab++) {
          await page.keyboard.press('Tab');
        }
        assert.ok(await button.evaluate(el => el === document.activeElement), 'Tab reaches the phase button');
        await down(page);
        await up(page);
        const released = await read(page);
        const stillOpen = await button.isVisible();
        if (stillOpen) {
          await down(page);
          await up(page);
          await button.waitFor({ state: 'detached' });
        }
        if (phase === 'loading') await page.evaluate(() => window.fixture.finishAudioLookup());
        return { released, stillOpen };
      }, (trace, { released, stillOpen }) => {
        actions(trace, [seek()]);
        assert.ok(released.events.find(event => event.repeat)?.canceled, 'phase button repeat canceled');
        assert.equal(released.events.some(event => event.type === 'click'), false, 'release does not activate the phase button');
        assert.equal(stillOpen, true, 'release leaves the player open');
        assert.equal(released.unloaded, 1);
        const target = buttonLabel === 'Close Full Audio Mode' ? buttonLabel : 'button';
        assert.deepEqual(clicks(trace, target).map(({ trusted, detail }) => [trusted, detail]),
          clicks(references.get('hold'), 'native').map(({ trusted, detail }) => [trusted, detail]));
        assert.equal(trace.unloaded, 2, 'fresh Space closes the reopened player once');
      });
    }

    for (const [phase, nextLabel, target] of [
      ['ready', 'Seek forward 10 seconds', transportLabel],
      ['ready', 'Seek to word: Amber', 'Close Full Audio Mode'],
      ['reopened', 'Seek forward 10 seconds', 'Pause'],
      ['loading', 'Cancel', 'Close Full Audio Mode'],
      ['error', 'Go Back', 'Close Full Audio Mode'],
    ]) {
      for (const repeat of ['none', 'plain', 'shifted']) {
        await run(`reverse Tab to ${phase} ${target}, ${repeat} repeat`, playing, async page => {
          const { keyboard } = page;
          await word(page).focus();
          await down(page);
          if (phase !== 'ready') {
            await keyboard.press('Escape');
            await word(page).waitFor({ state: 'detached' });
            await page.evaluate(() => {
              window.fixture.holdAudioLookup();
              window.fixture.open();
            });
            await page.getByRole('status').waitFor();
            if (phase === 'error') await page.evaluate(() => window.fixture.failAudioLookup());
            if (phase === 'reopened') await page.evaluate(() => window.fixture.finishAudioLookup());
          }
          const next = page.getByRole('button', { name: nextLabel, exact: true });
          await next.waitFor();
          if (phase === 'ready') await background(page);
          const focused = locator => locator.evaluate(el => el === document.activeElement);
          for (let tab = 0; tab < 12 && !await focused(next); tab++) await keyboard.press('Tab');
          assert.ok(await focused(next), 'Tab reaches the control after the destination');
          const button = page.getByRole('button', { name: target, exact: true });
          await keyboard.down('Shift');
          try {
            await keyboard.press('Tab');
            assert.ok(await focused(button), 'Shift+Tab reaches the destination');
            if (repeat === 'shifted') await down(page);
          } finally {
            await keyboard.up('Shift');
          }
          if (repeat === 'plain') await down(page);
          const beforeRelease = await read(page);
          await up(page);
          const released = await read(page);
          const stillFocused = await button.isVisible() && await focused(button);
          if (stillFocused) await keyboard.press('Space');
          if (phase === 'loading') await page.evaluate(() => window.fixture.finishAudioLookup());
          return { beforeRelease, released, stillFocused };
        }, (trace, { beforeRelease, released, stillFocused }) => {
          const isTransport = playLabel.test(target);
          const reopened = phase !== 'ready';
          const priorUnloads = Number(reopened);
          actions(beforeRelease, [seek()]);
          actions(released, [seek()]);
          assert.equal(released.events.filter(event => event.type === 'click').length, 0);
          assert.equal(released.unloaded, priorUnloads);
          assert.ok(stillFocused, 'release preserves the focused button');
          const repeats = beforeRelease.events.filter(event => event.type === 'keydown' && event.repeat);
          assert.deepEqual(repeats.map(event => [event.target, event.shift, event.canceled]),
            repeat === 'none' ? [] : [[target, repeat === 'shifted', true]]);
          assert.deepEqual(clicks(trace, target).map(({ trusted, detail }) => [trusted, detail]),
            clicks(references.get('hold'), 'native').map(({ trusted, detail }) => [trusted, detail]));
          actions(trace, isTransport ? [seek(), toggle('click', target)] : [seek()]);
          assert.equal(trace.unloaded, priorUnloads + Number(!isTransport));
          if (isTransport) end(trace, reopened ? false : !playing, reopened ? 0 : 2.625);
        });
      }
    }

    for (const gesture of ['Enter', 'pointer']) {
      await run(`word ${gesture}`, playing, async page => {
        if (gesture === 'Enter') await word(page).press('Enter');
        else await word(page).click();
      }, trace => {
        actions(trace, [seek(gesture === 'Enter' ? 'keydown' : 'click')]);
        end(trace, playing, 2.625);
      });
    }

    await run('excluded targets and shortcuts', playing, async page => {
      await page.getByRole('main').evaluate(main => {
        const editor = document.createElement('div');
        editor.contentEditable = 'true';
        editor.id = 'editor';
        editor.textContent = 'ab';
        main.prepend(editor);
        const claimed = document.createElement('div');
        claimed.tabIndex = -1;
        claimed.id = 'claimed';
        claimed.addEventListener('keydown', event => event.preventDefault());
        main.prepend(claimed);
      });
      await page.locator('#editor').focus();
      await page.keyboard.press('End');
      await down(page);
      await down(page);
      await up(page);
      const text = await page.locator('#editor').textContent();
      await page.locator('#claimed').focus();
      await page.keyboard.press('Space');
      await outside(page).focus();
      await page.keyboard.press('Space');
      await word(page).press('Control+Space');
      await background(page);
      await page.keyboard.press('Control+Space');
      const excluded = await read(page);
      await page.keyboard.press('ArrowRight');
      return { excluded, text };
    }, (trace, { excluded, text }) => {
      assert.equal(text.replaceAll('\u00a0', ' '), 'ab  ');
      actions(excluded, []);
      end(excluded, playing);
      actions(trace, [['seek', 10, 'keydown', 'h1', false]]);
      end(trace, playing, 10);
    });
  }
} finally {
  await browser?.close();
  await server.close();
}

const failed = results.filter(result => !result.passed);
if (output) await writeFile(output, JSON.stringify({ engine, version: browser.version(), results }, null, 2) + '\n');
for (const { name, playing, reason } of failed) console.error(`${name} (playing=${playing}): ${reason}`);
console.log(`${engine}: ${results.length - failed.length}/${results.length} passed`);
assert.equal(failed.length, 0, 'full audio keyboard checks');
