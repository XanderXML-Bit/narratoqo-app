import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import fixture from '../services/segmentation/fixtures/chapter-breaks.json';
import { RawTextView } from './RawTextView';

function renderAt(time: number, timing = fixture.timing) {
  const words = timing.map(({ word, startTime, endTime }) => ({ word, globalStart: startTime, globalEnd: endTime }));
  const segment = {
    segmentIndex: 0, globalStartTime: 0, globalEndTime: 4, words,
    sourceRange: { startOffset: 0, endOffset: fixture.source.length },
  };
  return renderToStaticMarkup(createElement(RawTextView, {
    originalContent: fixture.source, isFullAudioMode: true, currentGlobalTime: time,
    timingMap: { projectId: 'chapter', segments: [segment], totalDuration: 4, createdAt: new Date(0), contentHash: 'test' },
  }));
}

const textOf = (markup: string) => markup.replace(/<[^>]+>/g, '');

it('renders the source unchanged and marks the active occurrence after seeks', () => {
  for (const [time, start, end] of [[0, 0, 3], [0.999, 4, 8], [1, 28, 31], [1.35, 28, 31], [4, 68, 72], [3.7, 68, 72], [1.4, 34, 38]]) {
    const html = renderAt(time);
    expect(textOf(html)).toBe(fixture.source);
    const mark = /<span\b[^>]*aria-current="true"[^>]*>([^<]+)<\/span>/.exec(html);
    expect(mark?.[1]).toBe(fixture.source.slice(start, end));
    expect(textOf(html.slice(0, mark?.index)).length).toBe(start);
  }
});

it('leaves unmatched source visible without offering a false seek target', () => {
  for (const timings of [[], [fixture.timing[5]]]) {
    const html = renderAt(2.2, timings);
    expect(textOf(html)).toBe(fixture.source);
    expect(html).not.toContain('role="button"');
  }
  expect(renderAt(2.2)).not.toContain('aria-current="true"');
});

it('uses a stored range to choose between repeated words, and ignores an unusable one', () => {
  const source = 'Intro.\n\nMossy "Moss." Moss returns.';
  const startOffset = source.indexOf('Mossy');
  const first = source.indexOf('Moss.');
  const second = source.indexOf('Moss returns');
  const markedAt = (charStart?: number, charEnd?: number) => {
    const html = renderToStaticMarkup(createElement(RawTextView, {
      originalContent: source, isFullAudioMode: true, currentGlobalTime: 0.5,
      timingMap: {
        projectId: 'repeat', totalDuration: 1, createdAt: new Date(0), contentHash: 'test',
        segments: [{
          segmentIndex: 0, globalStartTime: 0, globalEndTime: 1,
          sourceRange: { startOffset, endOffset: source.length },
          words: [{ word: 'Moss', globalStart: 0, globalEnd: 1, charStart, charEnd }],
        }],
      },
    }));
    const mark = /<span\b[^>]*aria-current="true"[^>]*>/.exec(html);
    return textOf(html.slice(0, mark?.index)).replaceAll('&quot;', '"').length;
  };

  expect(markedAt(second, second + 4)).toBe(second);
  expect(markedAt(first, first + 4)).toBe(first);
  // Absent, stale text, inside a longer word, outside the segment, and non-integer ranges.
  for (const [charStart, charEnd] of [
    [undefined, undefined], [second + 5, second + 9], [startOffset, startOffset + 4],
    [0, 4], [second + 0.5, second + 4.5],
  ]) {
    expect(markedAt(charStart, charEnd)).toBe(first);
  }
});
