import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { FullAudioView } from '../../../src/components/FullAudioView';

const content = 'Amber.\n\nSable.';
const timingMap = {
  totalDuration: 8,
  segments: [
    { segmentIndex: 0, sourceRange: { startOffset: 0, endOffset: 6 }, words: [{ word: 'Amber', globalStart: 0.25, globalEnd: 1 }] },
    { segmentIndex: 1, sourceRange: { startOffset: 8, endOffset: 14 }, words: [{ word: 'Sable', globalStart: 2.625, globalEnd: 3.5 }] },
  ],
};

// Eight seconds of silent 8-bit PCM. No audio output or synthesis runs in this fixture.
function makeWave() {
  const data = new Uint8Array(44 + 64000).fill(128);
  const view = new DataView(data.buffer);
  for (const [offset, text] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']]) {
    data.set(new TextEncoder().encode(text), offset);
  }
  for (const [offset, value] of [[4, 64036], [16, 16], [24, 8000], [28, 8000], [40, 64000]]) {
    view.setUint32(offset, value, true);
  }
  for (const [offset, value] of [[20, 1], [22, 1], [32, 1], [34, 8]]) {
    view.setUint16(offset, value, true);
  }
  return new Blob([data], { type: 'audio/wav' });
}

const wave = makeWave();
const segments = [{ text: 'Amber.' }, { text: 'Sable.' }];
const events = [];
const calls = [];
let snapshot;
let unloaded = 0;
let audioLookup = Promise.resolve(true);

for (const type of ['keydown', 'keyup', 'click']) {
  window.addEventListener(type, (event) => {
    const element = event.target;
    const target = element.closest?.('[aria-label]')?.getAttribute('aria-label') || element.id || element.localName;
    events.push({ event, id: events.length + 1, target });
  }, true);
}

export function useFullAudioPlayer() {
  const [state, setState] = useState({
    isLoaded: false, isPlaying: false, currentTime: 0, duration: 8,
    volume: 1, playbackSpeed: 1, currentSegmentIndex: -1,
  });
  snapshot = state;
  return {
    state,
    actions: {
      load: async (blob, map) => {
        if (blob !== wave || map !== timingMap) throw new Error('Expected local audio and its timing map');
        setState(prev => ({ ...prev, isLoaded: true }));
      },
      play: () => setState(prev => ({ ...prev, isPlaying: true })),
      togglePlay: () => {
        calls.push({ action: 'toggle', event: events.at(-1)?.id });
        setState(prev => ({ ...prev, isPlaying: !prev.isPlaying }));
      },
      seek: (time) => {
        calls.push({ action: 'seek', time, event: events.at(-1)?.id });
        setState(prev => ({ ...prev, currentTime: time }));
      },
      setVolume: (volume) => setState(prev => ({ ...prev, volume })),
      setPlaybackRate: (playbackSpeed) => setState(prev => ({ ...prev, playbackSpeed })),
      unload: () => { unloaded += 1; },
    },
  };
}

export const getAudioExporter = () => ({
  hasAllSegmentAudio: () => audioLookup,
  exportFullAudio: async () => ({ blob: wave, timingMap }),
  generateFullAudio: () => { throw new Error('Unexpected synthesis'); },
});
export const useSettingsState = () => ({ defaultProvider: 'fixture', defaultVoiceId: 'fixture' });
export const useTTSProvider = () => () => ({});

const root = createRoot(document.querySelector('#mount'));
const open = () => flushSync(() => root.render(
  <FullAudioView projectId="local" projectTitle="Keyboard test" originalContent={content} segments={segments} onClose={close} />,
));
const close = () => root.render(null);
window.fixture = {
  open, close,
  holdAudioLookup() {
    audioLookup = new Promise((resolve, reject) => {
      window.fixture.finishAudioLookup = () => resolve(true);
      window.fixture.failAudioLookup = () => reject(new Error('Fixture audio lookup failed'));
    });
  },
  clear() { calls.length = 0; events.length = 0; },
  read() {
    return {
      ...snapshot, calls, unloaded, mounted: Boolean(document.querySelector('#mount main')),
      events: events.map(({ event, id, target }) => ({
        id, target, type: event.type, key: event.key, repeat: event.repeat, shift: event.shiftKey,
        trusted: event.isTrusted, detail: event.detail, canceled: event.defaultPrevented,
      })),
    };
  },
};
if (!new URLSearchParams(location.search).has('native')) open();
