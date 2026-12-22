/**
 * Maps word timing from TTS to text segments.
 * This module handles the conversion between TTS word timing data
 * and the segment structure used for display.
 */

import type { WordTiming } from '@/types';
import type { TextSegment } from './TextSegmenter';

export interface SegmentTimingRange {
  segmentIndex: number;
  startWordIndex: number;
  endWordIndex: number;
  startTime: number;
  endTime: number;
}

export interface WordOffsetInfo {
  wordIndex: number;
  charStart: number;
  charEnd: number;
  timing: WordTiming;
}

// Test both sides in the original string. A boundary may contain a surrogate pair.
function insideWord(text: string, index: number): boolean {
  return /[\p{L}\p{M}\p{N}_]$/u.test(text.slice(Math.max(0, index - 2), index)) &&
    /^[\p{L}\p{M}\p{N}_]/u.test(text.slice(index, index + 2));
}

/**
 * Return only source matches. Each match retains its original provider index.
 * A word's `charStart`/`charEnd` are relative to the source range. They pick between
 * repeated words when they match the text; otherwise the next whole occurrence wins.
 */
export function buildWordOffsetMap(
  originalText: string,
  timing: WordTiming[],
  { startOffset, endOffset }: Pick<TextSegment, 'startOffset' | 'endOffset'> = {
    startOffset: 0, endOffset: originalText.length,
  },
): WordOffsetInfo[] {
  const offsets: WordOffsetInfo[] = [];
  const source = originalText.slice(startOffset, endOffset);
  let cursor = 0;
  for (const [wordIndex, word] of timing.entries()) {
    const token = word.word.trim();
    if (!token) continue;
    const leading = token.match(/^["'([“‘]+/)?.[0] ?? '';
    const trailing = token.slice(leading.length).match(/[.,!?;:'")\]”’]+$/)?.[0] ?? '';
    const core = token.slice(leading.length, token.length - trailing.length) || token;
    const isWhole = (at: number) =>
      !insideWord(originalText, startOffset + at) && !insideWord(originalText, startOffset + at + core.length);
    let start = -1;
    const { charStart, charEnd } = word;
    if (charStart !== undefined && charEnd !== undefined && Number.isInteger(charStart) &&
      Number.isInteger(charEnd) && charStart >= cursor && charEnd > charStart &&
      charEnd <= source.length) {
      const stored = source.slice(charStart, charEnd);
      const at = stored === core ? charStart : stored === token ? charStart + leading.length : -1;
      if (at !== -1 && isWhole(at)) start = at;
    }
    if (start === -1) {
      // Match the first whole occurrence, even if a later one matches the punctuation exactly.
      start = source.indexOf(core, cursor);
      while (start !== -1 && !isWhole(start)) start = source.indexOf(core, start + 1);
    }
    if (start === -1) continue;
    let end = start + core.length;
    if (core !== token) {
      const quotedStart = start - leading.length;
      if (quotedStart >= cursor && source.startsWith(leading, quotedStart)) start = quotedStart;
      if (source.startsWith(trailing, end)) end += trailing.length;
    }
    offsets.push({ wordIndex, charStart: startOffset + start, charEnd: startOffset + end, timing: word });
    cursor = end;
  }
  return offsets;
}

/**
 * Map segments to their corresponding word timing ranges.
 * Uses actual character positions from buildWordOffsetMap.
 */
export function mapSegmentsToTiming(
  segments: TextSegment[],
  wordOffsets: WordOffsetInfo[]
): SegmentTimingRange[] {
  const segmentRanges: SegmentTimingRange[] = [];

  for (const segment of segments) {
    // Find words that fall within this segment's character range
    const wordsInSegment = wordOffsets.filter(
      (w) => w.charStart >= segment.startOffset && w.charStart < segment.endOffset
    );

    if (wordsInSegment.length > 0) {
      segmentRanges.push({
        segmentIndex: segment.index,
        startWordIndex: wordsInSegment[0].wordIndex,
        endWordIndex: wordsInSegment[wordsInSegment.length - 1].wordIndex,
        startTime: wordsInSegment[0].timing.startTime,
        endTime: wordsInSegment[wordsInSegment.length - 1].timing.endTime,
      });
    }
  }

  return segmentRanges;
}

/**
 * Find the first word that falls within a segment's range.
 * Returns the word's timing for seeking.
 */
export function findFirstWordInSegment(
  segment: TextSegment,
  wordOffsets: WordOffsetInfo[]
): WordOffsetInfo | null {
  for (const wordInfo of wordOffsets) {
    if (wordInfo.charStart >= segment.startOffset && wordInfo.charStart < segment.endOffset) {
      return wordInfo;
    }
  }
  return null;
}

/**
 * Find which segment a word belongs to based on character position.
 */
export function findSegmentForWord(
  wordIndex: number,
  wordOffsets: WordOffsetInfo[],
  segments: TextSegment[]
): TextSegment | null {
  const wordInfo = wordOffsets.find((w) => w.wordIndex === wordIndex);
  if (!wordInfo) return null;

  for (const segment of segments) {
    if (wordInfo.charStart >= segment.startOffset && wordInfo.charStart < segment.endOffset) {
      return segment;
    }
  }
  return null;
}
