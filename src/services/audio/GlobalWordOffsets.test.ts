import { expect, it } from 'vitest';
import { buildGlobalTimingMap } from './FullAudioGenerator';

it('retains provider time and index when a chunk contains an unmatched word', () => {
  const source = 'Up.\n\nUp.';
  const chunks = [0, 1].map(index => ({
    chunk: { index, text: 'Up.', startOffset: index * 5, endOffset: index * 5 + 3, boundaryType: 'paragraph' as const },
    result: {
      audioBlob: new Blob(), audioUrl: '', duration: 1,
      timing: index === 0 ? [{ word: 'Up', startTime: 0, endTime: 1 }] : [
        { word: 'extra', startTime: 0, endTime: 0.25 },
        { word: 'Up', startTime: 0.25, endTime: 1 },
      ],
    },
    globalStartTime: index, globalEndTime: index + 1,
  }));
  const { segments } = buildGlobalTimingMap('chapter', source, chunks);
  expect(segments.flatMap(s => s.words).map(w => [w.word, w.globalStart, w.globalEnd, w.charStart, w.charEnd])).toEqual([
    ['Up', 0, 1, 0, 2], ['extra', 1, 1.25, undefined, undefined], ['Up', 1.25, 2, 5, 7],
  ]);
});
