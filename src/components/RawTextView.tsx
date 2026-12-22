import { Fragment, useRef, useEffect, useMemo, memo } from 'react';
import { buildWordOffsetMap } from '@/services/segmentation/SegmentTimingMapper';
import type { GlobalTimingMap, GlobalTimingWord } from '@/services/audio/AudioExporter';

// Word component props
interface WordProps {
  text: string;
  isActive: boolean;
  isPast: boolean;
  onClick: () => void;
  onSpaceClaim?: () => void;
}

// Memoized Word component - only re-renders when isActive/isPast changes
const Word = memo(function Word({ text, isActive, isPast, onClick, onSpaceClaim }: WordProps) {
  return (
    <span
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onClick();
        } else if (e.key === ' ' && !e.repeat && !e.defaultPrevented && !e.nativeEvent.isComposing &&
          !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.currentTarget.isContentEditable) {
          e.preventDefault();
          onSpaceClaim?.();
          onClick();
        }
      }}
      className={`cursor-pointer transition-all duration-100 ${
        isActive
          ? 'bg-accent/50 text-text-primary rounded px-0.5 font-medium'
          : isPast
            ? 'text-text-muted'
            : 'text-text-primary hover:bg-surface-dark/50'
      }`}
      aria-current={isActive || undefined}
      aria-label={`Seek to word: ${text}`}
    >
      {text}
    </span>
  );
});

/**
 * Binary search to find word at given global time.
 * O(log n) instead of O(n) linear search.
 */
function findWordAtTime(words: GlobalTimingWord[], time: number): number {
  if (words.length === 0) return -1;

  let low = 0;
  let high = words.length - 1;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const word = words[mid];

    // Check if time falls within this word's range
    if (time >= word.globalStart && time < word.globalEnd) {
      return mid;
    }

    // Check if we're in a gap before next word
    if (mid < words.length - 1) {
      const nextWord = words[mid + 1];
      if (time >= word.globalEnd && time < nextWord.globalStart) {
        // In gap - return current word as "just passed"
        return mid;
      }
    }

    if (time < word.globalStart) {
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  // If time is past the last word, return last word
  if (words.length > 0 && time >= words[words.length - 1].globalEnd) {
    return words.length - 1;
  }

  return -1;
}

interface RawTextViewProps {
  /** The original text content (unsegmented) */
  originalContent: string;
  /** Timing map for word-level highlighting in full audio mode */
  timingMap?: GlobalTimingMap;
  /** Current global time in full audio playback */
  currentGlobalTime?: number;
  /** Whether full audio mode is active */
  isFullAudioMode?: boolean;
  /** Callback when user clicks a position in the text (returns approximate global time) */
  onSeek?: (globalTime: number) => void;
  onSpaceClaim?: () => void;
}

/**
 * RawTextView renders the original text content without any segment indicators.
 * Used for:
 * 1. Pure reading mode - just the text, no segment numbers
 * 2. Full audio mode - word highlighting across the entire text
 */
export function RawTextView({
  originalContent,
  timingMap,
  currentGlobalTime = 0,
  isFullAudioMode = false,
  onSeek,
  onSpaceClaim,
}: RawTextViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const currentWordRef = useRef<HTMLSpanElement>(null);

  // Auto-scroll to current word during playback
  useEffect(() => {
    if (isFullAudioMode && currentWordRef.current) {
      currentWordRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }
  }, [isFullAudioMode, currentGlobalTime]);

  // Memoize the flat word list to avoid rebuilding on every render
  const allWords = useMemo(() => timingMap?.segments.flatMap(segment => segment.words) ?? [], [timingMap]);
  // Prefer each word's stored range. The mapper checks it against this segment's source.
  const offsets = useMemo(() => {
    if (!isFullAudioMode || !timingMap) return [];
    let firstWordIndex = 0;
    return timingMap.segments.flatMap(({ sourceRange, words }) => {
      const timing = words.map(({ word, globalStart, globalEnd, charStart, charEnd }) => ({
        word, startTime: globalStart, endTime: globalEnd,
        charStart: charStart === undefined ? undefined : charStart - sourceRange.startOffset,
        charEnd: charEnd === undefined ? undefined : charEnd - sourceRange.startOffset,
      }));
      const matches = buildWordOffsetMap(originalContent, timing, sourceRange)
        .map(({ wordIndex, charStart, charEnd }) => ({ wordIndex: firstWordIndex + wordIndex, charStart, charEnd }));
      firstWordIndex += words.length;
      return matches;
    });
  }, [originalContent, timingMap, isFullAudioMode]);

  // Use binary search for O(log n) word lookup instead of O(n) linear search
  const currentWordIndex = useMemo(() => {
    if (!isFullAudioMode || allWords.length === 0) return -1;
    return findWordAtTime(allWords, currentGlobalTime);
  }, [isFullAudioMode, allWords, currentGlobalTime]);

  return (
    <div ref={containerRef} className="max-w-3xl mx-auto">
      <div className="prose prose-lg prose-invert max-w-none leading-relaxed text-text-primary whitespace-pre-wrap">
        {offsets.map(({ wordIndex, charStart, charEnd }, i) => {
          const isActive = wordIndex === currentWordIndex;

          return (
            <Fragment key={wordIndex}>
              {originalContent.slice(i === 0 ? 0 : offsets[i - 1].charEnd, charStart)}
              <span ref={isActive ? currentWordRef : null}>
                <Word
                  text={originalContent.slice(charStart, charEnd)}
                  isActive={isActive}
                  isPast={wordIndex < currentWordIndex}
                  onClick={() => onSeek?.(allWords[wordIndex].globalStart)}
                  onSpaceClaim={onSpaceClaim}
                />
              </span>
            </Fragment>
          );
        })}
        {originalContent.slice(offsets.at(-1)?.charEnd ?? 0)}
      </div>
    </div>
  );
}

export default RawTextView;
