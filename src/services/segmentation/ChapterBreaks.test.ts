import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { findWordIndexAtTime } from '../audio/TimingEstimator';
import { buildWordOffsetMap, findFirstWordInSegment, findSegmentForWord, mapSegmentsToTiming } from './SegmentTimingMapper';
import { segmentText } from './TextSegmenter';
import fixture from './fixtures/chapter-breaks.json';

it('keeps segment seeks and playback on the labeled source occurrence', () => {
  const { source, timing } = fixture;
  expect(createHash('sha256').update(source).digest('hex')).toBe(fixture.sha256);
  const segments = segmentText(source, 'chapter');
  const offsets = buildWordOffsetMap(source, timing);
  const ranges = mapSegmentsToTiming(segments, offsets);
  expect(segments.map(s => [s.startOffset, s.endOffset])).toEqual(fixture.segments);
  for (const segment of segments) {
    expect(source.slice(segment.startOffset, segment.endOffset)).toBe(segment.text);
  }
  expect(offsets.map(({ wordIndex, charStart, charEnd }) => [
    wordIndex, findSegmentForWord(wordIndex, offsets, segments)?.index,
    charStart, charEnd, source.slice(charStart, charEnd),
  ])).toEqual(fixture.occurrences);

  let previousEnd = 0;
  for (const offset of offsets) {
    const { startTime, endTime } = offset.timing;
    expect(offset.timing).toEqual(timing[offset.wordIndex]);
    expect(Number.isFinite(endTime)).toBe(true);
    expect(startTime).toBeGreaterThanOrEqual(previousEnd);
    expect(endTime).toBeGreaterThan(startTime);
    previousEnd = endTime;
  }
  expect(ranges.map(r => [r.segmentIndex, r.startWordIndex, r.endWordIndex, r.startTime, r.endTime])).toEqual(fixture.ranges);
  for (const range of ranges) {
    const first = findFirstWordInSegment(segments[range.segmentIndex], offsets);
    expect(first?.wordIndex).toBe(range.startWordIndex);
    expect(first?.timing.startTime).toBe(range.startTime);
    const index = findWordIndexAtTime(timing, range.startTime);
    expect(findSegmentForWord(index, offsets, segments)?.index).toBe(range.segmentIndex);
  }
  for (const [seconds, providerIndex, segmentIndex] of fixture.seeks) {
    const index = findWordIndexAtTime(timing, seconds!);
    expect(index).toBe(providerIndex);
    expect(findSegmentForWord(index, offsets, segments)?.index ?? null).toBe(segmentIndex);
  }
  expect(findFirstWordInSegment(segments[2], offsets)).toBeNull();
});
