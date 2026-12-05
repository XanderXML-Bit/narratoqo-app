import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { GlobalTimingMap } from '@/services/audio/AudioExporter';
import { useFullAudioPlayer, type UseFullAudioPlayerResult } from './useFullAudioPlayer';

// Keep the seek command separate from Howler's eventual clock report.
class SeekClock {
  static current: SeekClock;
  time = 0;
  targets: number[] = [];
  unload = vi.fn();

  constructor(readonly events: { onseek(): void; onload(): void }) {
    SeekClock.current = this;
  }

  duration() { return 7; }
  seek(target?: number) {
    if (target === undefined) return this.time;
    this.targets.push(target);
    return this;
  }
  report(time: number) {
    this.time = time;
    act(() => this.events.onseek());
  }
}

vi.mock('howler', () => ({ get Howl() { return SeekClock; } }));

type LocalSegment = {
  id: number;
  duration: number;
  words: [text: string, start: number, end: number][];
};
const first: LocalSegment = { id: 0, duration: 2, words: [['echo', 0, 0.75], ['ash', 1, 2]] };
const middle: LocalSegment = {
  id: 2, duration: 3.5, words: [['elm', 0.25, 0.75], ['echo', 1, 1.5], ['oak', 2, 3.5]],
};
const last: LocalSegment = {
  id: 5, duration: 1.5,
  words: [['echo', 0, 0.5], ['fir', 0.5, 0.75], ['echo', 0.875, 1], ['yew', 1.125, 1.375]],
};

// Supply the exported data format without invoking a codec or a speech provider.
function track(parts: LocalSegment[]): GlobalTimingMap {
  let offset = 0;
  let startOffset = 0;
  const segments = parts.map(({ id, duration, words }) => {
    const start = offset;
    offset += duration;
    const endOffset = startOffset + words.map(([word]) => word).join(' ').length;
    const sourceRange = { startOffset, endOffset };
    startOffset = endOffset + 2;
    return {
      segmentIndex: id, sourceRange, globalStartTime: start, globalEndTime: offset,
      words: words.map(([word, from, to]) => ({ word, globalStart: start + from, globalEnd: start + to })),
    };
  });
  return { projectId: 'coordinates', createdAt: new Date(0), contentHash: parts.map(p => p.id).join('-'), segments, totalDuration: offset };
}
const original = track([first, middle, last]);
type Player = { current: UseFullAudioPlayerResult };

async function load(player: Player, map: GlobalTimingMap) {
  await act(() => player.current.actions.load(new Blob(), map));
  const clock = SeekClock.current;
  act(() => clock.events.onload());
  expect(player.current.state.isLoaded).toBe(true);
  return clock;
}

function cursor(player: Player) {
  const { currentTime, currentSegmentIndex, currentWordIndex } = player.current.state;
  return [currentTime, currentSegmentIndex, currentWordIndex];
}

it('round-trips word and fallback seeks through the player clock', async () => {
  const { result } = renderHook(useFullAudioPlayer);
  const clock = await load(result, original);
  const seeks = [
    // Request segment, word, expected target, returned segment, returned word.
    [0, 0, 0, 0, 0], [0, 1, 1, 0, 1],
    [2, 0, 2.25, 2, 0], [2, 1, 3, 2, 1], [2, 2, 4, 2, 2],
    [5, 0, 5.5, 5, 0], [5, 1, 6, 5, 1], [5, 2, 6.375, 5, 2], [5, 3, 6.625, 5, 3],
    [2, undefined, 2, 2, -1], [2, 99, 2, 2, -1], [99, 1, 0, 0, 0],
  ] as const;
  for (const [segment, word, target, returnedSegment, returnedWord] of seeks) {
    const sent = clock.targets.length;
    act(() => result.current.actions.seekToSegment(segment, word));
    expect(clock.targets.slice(sent), `seek(${segment}, ${word})`).toEqual([target]);
    clock.report(clock.targets[sent]);
    expect(cursor(result)).toEqual([target, returnedSegment, returnedWord]);
  }
});

it('resolves reported times on both sides of joins, gaps, and the track end', async () => {
  const { result } = renderHook(useFullAudioPlayer);
  const clock = await load(result, original);
  for (const [time, segment, word] of [
    [1.999, 0, 1], [2, 2, -1], [2.001, 2, -1], [2.75, 2, -1],
    [5.499, 2, 2], [5.5, 5, 0], [5.501, 5, 0],
    [6.874, 5, 3], [6.875, 5, 3], [6.876, 5, -1],
    [2.25, 2, 0], [7, 5, -1],
  ]) {
    clock.report(time);
    expect(cursor(result), `onseek at ${time}`).toEqual([time, segment, word]);
  }
  // A player report can differ from the requested time. A user seek clamps first.
  act(() => result.current.actions.seek(20));
  expect(clock.targets).toEqual([7]);
  clock.report(6);
  expect(cursor(result)).toEqual([6, 5, 1]);
  clock.report(8);
  expect(cursor(result)).toEqual([8, 5, 1]);
});

it('resolves the same word indexes at their new time after unload and reload', async () => {
  const { result } = renderHook(useFullAudioPlayer);
  const old = await load(result, original);
  old.report(4);
  expect(cursor(result)).toEqual([4, 2, 2]);
  act(() => result.current.actions.unload());
  expect(old.unload).toHaveBeenCalledOnce();
  expect(result.current.timingMap).toBeNull();
  expect(cursor(result)).toEqual([0, 0, -1]);

  const next = await load(result, track([{ ...first, duration: 3.5 }, middle]));
  act(() => result.current.actions.seekToSegment(2, 2));
  expect(next.targets).toEqual([5.5]);
  next.report(next.targets[0]);
  expect(cursor(result)).toEqual([5.5, 2, 2]);
});
