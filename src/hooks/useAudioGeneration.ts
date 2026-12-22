import { useEffect, useLayoutEffect, useState, useCallback, useRef } from 'react';
import { useSettingsState, usePlayerActions, useUIActions, useProjectState } from '@/stores';
import { projectExists } from '@/db/schema';
import { getAudioCacheManager } from '@/services/audio';
import { SynthesisQueue } from '@/services/audio/SynthesisQueue';
import { useTTSProvider } from '@/hooks/useTTSProvider';
import { findNextReadableSegment, type TextSegment } from '@/services/segmentation';
import type { CachedAudio } from '@/types';

export interface UseAudioGenerationResult {
  generateSegmentAudio: (segmentIndex: number, showSpinner?: boolean) => Promise<CachedAudio | undefined>;
  preloadNextSegments: (fromIndex: number, count?: number) => Promise<void>;
  segmentAudioStatus: Record<number, 'idle' | 'generating' | 'ready'>;
  generatingSegmentIndex: number | null;
  /** Drop preloads that are queued but not yet running (the running one finishes). */
  cancelPreloads: () => void;
}

/** Manages TTS audio generation with caching and deduplication. */
export function useAudioGeneration(
  segments: TextSegment[],
  onCacheError?: () => void,
): UseAudioGenerationResult {
  const { currentProject } = useProjectState();
  const settings = useSettingsState();
  const playerActions = usePlayerActions();
  const { addToast } = useUIActions();
  const getTTSProvider = useTTSProvider();
  const audioCacheManager = getAudioCacheManager();

  const [segmentAudioStatus, setSegmentAudioStatus] = useState<Record<number, 'idle' | 'generating' | 'ready'>>({});
  const [generatingSegmentIndex, setGeneratingSegmentIndex] = useState<number | null>(null);
  const foregroundSegmentRef = useRef<number | null>(null);
  const foregroundRequestIdRef = useRef(0);
  const readerMountedRef = useRef(false);

  useLayoutEffect(() => {
    readerMountedRef.current = true;
    return () => { readerMountedRef.current = false; };
  }, []);

  const generationJobsRef = useRef(new Map<number, {
    promise: Promise<CachedAudio | undefined>;
    foreground: boolean;
  }>());
  // One synthesis at a time, the segment being waited for first (see SynthesisQueue).
  const synthesisQueueRef = useRef<SynthesisQueue | null>(null);
  if (!synthesisQueueRef.current) synthesisQueueRef.current = new SynthesisQueue();

  const projectId = currentProject?.id;
  const [statusProjectId, setStatusProjectId] = useState(projectId);
  if (statusProjectId !== projectId) {
    setStatusProjectId(projectId);
    setSegmentAudioStatus({});
  }

  const segmentCount = segments.length;
  useEffect(() => {
    if (!projectId || !segmentCount) return;
    let active = true;
    async function updateAudioStatus(id: string) {
      try {
        const cache = await audioCacheManager.prefetch(id, {
          provider: settings.defaultProvider,
          voiceId: settings.defaultVoiceId,
        });
        if (!active) return;
        setSegmentAudioStatus(prev => {
          const next: typeof prev = {};
          for (let idx = 0; idx < segmentCount; idx++) {
            next[idx] = prev[idx] === 'generating' ? 'generating' : cache.has(idx) ? 'ready' : 'idle';
          }
          return next;
        });
      } catch {
        if (!active) return;
        addToast({ type: 'error', message: 'Failed to load project' });
        onCacheError?.();
      }
    }
    void updateAudioStatus(projectId);
    return () => { active = false; };
  }, [projectId, segmentCount, settings.defaultProvider, settings.defaultVoiceId, audioCacheManager, addToast, onCacheError]);

  const generateSegmentAudio = useCallback(async (segmentIndex: number, showSpinner = true): Promise<CachedAudio | undefined> => {
    if (!currentProject || !segments[segmentIndex]) return undefined;

    const requestId = showSpinner ? ++foregroundRequestIdRef.current : null;
    if (showSpinner && foregroundSegmentRef.current !== null) {
      // A switch retires the previous spinner before the new join can fail.
      foregroundSegmentRef.current = null;
      setGeneratingSegmentIndex(null);
    }

    const existingJob = generationJobsRef.current.get(segmentIndex);
    // A shared lookup may have read the project before this caller arrived.
    if (existingJob && !(await projectExists(currentProject.id))) return undefined;

    const jobIsPending = !existingJob || generationJobsRef.current.get(segmentIndex) === existingJob;
    if (jobIsPending && requestId === foregroundRequestIdRef.current) {
      foregroundSegmentRef.current = segmentIndex;
      setGeneratingSegmentIndex(segmentIndex);
    }

    if (existingJob) {
      if (showSpinner && jobIsPending) {
        // Keep foreground priority even if the cache lookup has not reached the queue yet.
        existingJob.foreground = true;
        synthesisQueueRef.current!.promote(segmentIndex);
      }
      return existingJob.promise;
    }

    let resolvePromise!: (value: CachedAudio | undefined) => void;
    const promise = new Promise<CachedAudio | undefined>(resolve => {
      resolvePromise = resolve;
    });
    const job = { promise, foreground: showSpinner };
    generationJobsRef.current.set(segmentIndex, job);

    try {
      const cacheFilter = {
        provider: settings.defaultProvider,
        voiceId: settings.defaultVoiceId,
      };
      const cached = await audioCacheManager.get(currentProject.id, segmentIndex, cacheFilter);
      if (cached) {
        setSegmentAudioStatus(prev => ({ ...prev, [segmentIndex]: 'ready' }));
        resolvePromise(cached);
        return cached;
      }

      if (!(await projectExists(currentProject.id))) {
        setSegmentAudioStatus(prev => ({ ...prev, [segmentIndex]: 'idle' }));
        resolvePromise(undefined);
        return undefined;
      }

      const segment = segments[segmentIndex];

      setSegmentAudioStatus(prev => ({ ...prev, [segmentIndex]: 'generating' }));
      const provider = getTTSProvider();
      const projectId = currentProject.id;
      const result = await synthesisQueueRef.current!.enqueue(
        segmentIndex,
        async () => {
          // The project can be deleted while this job waits behind another synthesis.
          if (!(await projectExists(projectId))) return undefined;
          return provider.synthesize({
            text: segment.text,
            voiceId: settings.defaultVoiceId,
          });
        },
        job.foreground ? 'foreground' : 'background',
      );

      if (!result) {
        setSegmentAudioStatus(prev => ({ ...prev, [segmentIndex]: 'idle' }));
        resolvePromise(undefined);
        return undefined;
      }

      const cacheEntry: CachedAudio = {
        id: `${currentProject.id}-${segmentIndex}`,
        projectId: currentProject.id,
        chunkIndex: segmentIndex,
        blob: result.audioBlob,
        timing: result.timing,
        provider: settings.defaultProvider,
        voiceId: settings.defaultVoiceId,
        createdAt: new Date(),
        accessedAt: new Date(),
        sizeBytes: result.audioBlob.size,
      };

      const saved = await audioCacheManager.save(cacheEntry);
      const audio = saved ? cacheEntry : undefined;
      setSegmentAudioStatus(prev => ({ ...prev, [segmentIndex]: saved ? 'ready' : 'idle' }));
      resolvePromise(audio);
      return audio;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to generate audio';
      // Retired readers can finish caching but cannot report errors to the active reader.
      if (readerMountedRef.current && foregroundSegmentRef.current === segmentIndex) {
        addToast({ type: 'error', message });
        playerActions.setError(message);
      }
      setSegmentAudioStatus(prev => ({ ...prev, [segmentIndex]: 'idle' }));
      resolvePromise(undefined);
      return undefined;
    } finally {
      generationJobsRef.current.delete(segmentIndex);
      if (foregroundSegmentRef.current === segmentIndex) {
        foregroundSegmentRef.current = null;
        setGeneratingSegmentIndex(null);
      }
    }
  }, [currentProject, segments, settings.defaultVoiceId, settings.defaultProvider, getTTSProvider, addToast, playerActions, audioCacheManager]);

  const preloadNextSegments = useCallback(async (fromIndex: number, count: number = 3) => {
    if (!currentProject) return;

    let preloaded = 0;
    let index = fromIndex;

    while (preloaded < count && index < segments.length - 1) {
      const nextIndex = findNextReadableSegment(segments, index, 'forward');
      if (nextIndex === -1) break;

      generateSegmentAudio(nextIndex, false)
        .catch(error => console.warn(`Preload segment ${nextIndex} failed:`, error));

      preloaded++;
      index = nextIndex;
    }
  }, [currentProject, segments, generateSegmentAudio]);

  const cancelPreloads = useCallback(() => {
    synthesisQueueRef.current!.dropBackground();
  }, []);

  return {
    generateSegmentAudio,
    preloadNextSegments,
    cancelPreloads,
    segmentAudioStatus,
    generatingSegmentIndex,
  };
}
