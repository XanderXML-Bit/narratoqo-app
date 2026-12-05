import { nanoid } from 'nanoid';
import type { TextChunk } from '@/types';

/**
 * Group whole sentences around a soft target of 3000 UTF-16 code units.
 * Offsets enclose the source span, including separator whitespace. The end is exclusive.
 * Chunk text trims that span.
 * Keep punctuation-only input. Whitespace alone produces no chunks.
 */
export function parseTextIntoChunks(text: string): TextChunk[] {
  const TARGET_CHUNK_SIZE = 3000;
  const chunks: TextChunk[] = [];
  let chunkStart = 0;

  function saveChunk(endOffset: number) {
    const chunkText = text.slice(chunkStart, endOffset).trim();
    if (chunkText) {
      chunks.push({
        id: nanoid(),
        index: chunks.length,
        text: chunkText,
        type: 'narration',
        startOffset: chunkStart,
        endOffset,
      });
    }
    chunkStart = endOffset;
  }

  // The second alternative keeps a run of punctuation before the first sentence.
  for (const match of text.matchAll(/[^.!?]+[.!?]*|[.!?]+/g)) {
    const sentenceEnd = match.index + match[0].length;
    if (match.index > chunkStart && sentenceEnd - chunkStart > TARGET_CHUNK_SIZE) {
      saveChunk(match.index);
    }
  }
  saveChunk(text.length);
  return chunks;
}
