import { expect, it } from 'vitest';
import { chunkTextForFullAudio } from '../segmentation/FullAudioChunker';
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

it('matches generated words only inside their original chunk ranges', () => {
  const source = '  🦉 Moss.\r\n\r\n\r\nThen.\r\n\r\nMoss returns.  ';
  const chunks = chunkTextForFullAudio(source, { maxChunkLength: 18, minChunkLength: 5 });
  expect(chunks.map(chunk => chunk.text)).toEqual(['🦉 Moss.\n\nThen.', 'Moss returns.']);

  const { segments } = buildGlobalTimingMap('chapter', source, chunks.map((chunk, index) => ({
    chunk,
    result: {
      audioBlob: new Blob(), audioUrl: '', duration: 3,
      timing: (index === 0 ? ['Then.', 'returns.'] : ['Moss', 'returns.'])
        .map((word, i) => ({ word, startTime: i, endTime: i + 0.5 })),
    },
    globalStartTime: index * 3, globalEndTime: (index + 1) * 3,
  })));
  const then = source.indexOf('Then.');
  const moss = source.lastIndexOf('Moss');
  expect(segments.flatMap(segment => segment.words).map(word => [word.globalStart, word.charStart, word.charEnd]))
    .toEqual([[0, then, then + 5], [1, undefined, undefined], [3, moss, moss + 4], [4, moss + 5, moss + 13]]);
  expect(segments.map(segment => source.slice(segment.sourceRange.startOffset, segment.sourceRange.endOffset).trim()))
    .toEqual(['🦉 Moss.\r\n\r\n\r\nThen.', 'Moss returns.']);
});
