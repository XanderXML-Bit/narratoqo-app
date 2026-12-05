# Audio Preloading and Deduplication System

This document describes how Narratoqo handles audio generation, preloading, and prevents duplicate API calls during playback.

## Overview

When playing audiobooks, Narratoqo generates audio on-demand for each text segment using TTS providers. To ensure seamless playback and avoid unnecessary API calls (which cost money and add latency), the system implements:

1. **Multi-layer caching** - IndexedDB persistence + in-memory cache
2. **Preloading** - Generate audio for upcoming segments in the background
3. **Promise deduplication** - Prevent concurrent duplicate API calls

## Architecture

[`Project.tsx`](../src/pages/Project.tsx) wires `useAudioGeneration` to `useSegmentPlayback`. Segment clicks and auto-advance use `playSegment`, which calls `generateSegmentAudio` and then starts preloading once playback begins.

```
useSegmentPlayback: playSegment
  ├─ await generateSegmentAudio (foreground)
  ├─ start playback
  └─ preloadNextSegments → generateSegmentAudio (background)

useAudioGeneration: generateSegmentAudio
  1. Find or register a promise for the segment. Check the project before reusing a promise.
  2. Look up audio in AudioCacheManager (memory and IndexedDB).
  3. On a cache miss, check the project, then queue TTS synthesis.
  4. When the queued job starts, check the project again before calling the provider.
  5. Save the result once. The save refuses the entry if the project is gone.
  6. Resolve the promise with the audio, or with undefined, and remove the job from the tracker.
```

## Key Components

### 1. Job Tracker (`generationJobsRef`)

Source: `generationJobsRef` in [`useAudioGeneration.ts`](../src/hooks/useAudioGeneration.ts).

```typescript
const generationJobsRef = useRef(new Map<number, {
  promise: Promise<CachedAudio | undefined>;
  foreground: boolean;
}>());
```

A React ref holding a Map of segment indices to their in-progress generation jobs. Each job holds the shared promise and whether a listener is waiting for it. This prevents duplicate API calls when:

- User clicks a segment while it's being preloaded
- Auto-play advances while preload is in progress
- Multiple rapid clicks on the same segment

### 2. Audio Cache Manager

Source: [`AudioCacheManager.ts`](../src/services/audio/AudioCacheManager.ts).

The manager keeps prefetched audio blobs in memory. Before serving prefetched audio, it checks the project key in IndexedDB without reading the project text. If the project is gone, the manager drops that project's memory entries. The reader checks the project key on a cache miss before queueing speech, and again when the queued job starts.

```typescript
// Prefetch all segment statuses for a project
await audioCacheManager.prefetch(projectId);

// Check/get cached audio
const cached = await audioCacheManager.get(projectId, segmentIndex);

// Save generated audio
await audioCacheManager.save(cacheEntry);
```

### 3. Generate Segment Audio Function

Source: `generateSegmentAudio` in [`useAudioGeneration.ts`](../src/hooks/useAudioGeneration.ts).

The core function handles segment audio generation using the **placeholder promise pattern**. This excerpt shows the deduplication and deletion checks. The implementation also filters cached audio by provider and voice, updates segment status, reports foreground failures, and promotes an existing queued preload when playback requests that segment.

```typescript
const generateSegmentAudio = useCallback(async (
  segmentIndex: number,
  showSpinner = true
): Promise<CachedAudio | undefined> => {

  // 1. SYNC CHECK: Is generation already in progress?
  const existingJob = generationJobsRef.current.get(segmentIndex);
  if (existingJob) {
    // The shared lookup may have read the project before this caller arrived.
    if (!(await projectExists(projectId))) return undefined;
    return existingJob.promise;
  }

  // 2. CREATE PLACEHOLDER PROMISE IMMEDIATELY (before any async!)
  // This is the key to preventing race conditions. It never rejects.
  let resolvePromise!: (value: CachedAudio | undefined) => void;
  const promise = new Promise<CachedAudio | undefined>(resolve => {
    resolvePromise = resolve;
  });
  const job = { promise, foreground: showSpinner };
  generationJobsRef.current.set(segmentIndex, job);

  try {
    // 3. Now safe to check cache - other calls will join the job
    const cached = await audioCacheManager.get(projectId, segmentIndex, cacheFilter);
    if (cached) {
      resolvePromise(cached);
      return cached;
    }
    if (!(await projectExists(projectId))) {
      resolvePromise(undefined);
      return undefined;
    }

    // 4. Generate new audio through the shared synthesis queue
    const result = await synthesisQueueRef.current!.enqueue(
      segmentIndex,
      async () => {
        // The project can be deleted while this job waits in the queue.
        if (!(await projectExists(projectId))) return undefined;
        return provider.synthesize({ text, voiceId });
      },
      job.foreground ? 'foreground' : 'background',
    );
    if (!result) {
      resolvePromise(undefined);
      return undefined;
    }

    // 5. Save once. The save checks the project and writes in one transaction,
    // and returns false if the project was deleted during synthesis.
    // ...build cacheEntry from result...
    const saved = await audioCacheManager.save(cacheEntry);
    const audio = saved ? cacheEntry : undefined;
    resolvePromise(audio);
    return audio;
  } catch {
    // ...report the error if this is the segment the listener is waiting for...
    resolvePromise(undefined);
    return undefined;
  } finally {
    generationJobsRef.current.delete(segmentIndex);
  }
}, [/* dependencies */]);
```

### 4. Preload Next Segments

Source: `preloadNextSegments` in [`useAudioGeneration.ts`](../src/hooks/useAudioGeneration.ts).

Preloads the next 3 readable segments after the current one. Only preloads segments that contain actual readable text (skips empty/whitespace segments):

```typescript
const preloadNextSegments = useCallback(async (fromIndex: number, count: number = 3) => {
  if (!currentProject) return;

  let preloaded = 0;
  let index = fromIndex;

  while (preloaded < count && index < segments.length - 1) {
    // Find next segment with readable text
    const nextIndex = findNextReadableSegment(segments, index, 'forward');
    if (nextIndex === -1) break;

    // Use generateSegmentAudio which handles cache checks and deduplication
    // Pass showSpinner=false for background preloading
    // A preload that tries to join a job can fail its own project lookup.
    generateSegmentAudio(nextIndex, false)
      .catch(error => console.warn(`Preload segment ${nextIndex} failed:`, error));

    preloaded++;
    index = nextIndex;
  }
}, [currentProject, segments, generateSegmentAudio]);
```

[`playSegment` in `useSegmentPlayback`](https://github.com/XanderXML-Bit/narratoqo-app/blob/d26be5fe548f2bdfbffe650a3609d79278d29a1a/src/hooks/useSegmentPlayback.ts#L236-L250) calls this after starting playback. Cache misses go into the [synthesis queue](../src/services/audio/SynthesisQueue.ts), which runs one synthesis at a time and prioritizes foreground requests.

The shared job promise resolves with `undefined` if generation fails or the queue drops the request. The job also resolves with `undefined` if it finds no project or the save refuses the entry.

A caller that finds an existing job first awaits its own `projectExists` lookup, outside the job’s `try` block. If the project exists, the caller shares the job result. If the project is missing, the caller gets `undefined`. If IndexedDB rejects the lookup, only that caller’s promise rejects. The original job can still return audio. Preload does not await each call, so its `.catch()` logs the rejection without interrupting playback.

## Race Condition Prevention

### The Problem

Without proper deduplication, this scenario causes duplicate API calls:

1. User clicks segment 5
2. `handleSegmentClick(5)` starts
3. Background preload fires `generateSegmentAudio(5, false)`
4. Both calls check cache (empty) - async operation
5. Both calls start TTS generation - **duplicate API call!**

### The Solution: Placeholder Promise Pattern

The key insight is to **track the promise BEFORE any async operation**:

```
┌─────────────────────────────────────────────────────────┐
│           generateSegmentAudio(segmentIndex)            │
├─────────────────────────────────────────────────────────┤
│  ① Sync check: promise tracker                          │
│     └─ If promise exists → check project, then join     │
│                                                         │
│  ② Create placeholder promise IMMEDIATELY               │
│     └─ Track it in promise tracker NOW                  │
│     └─ Other callers check the project before joining   │
│                                                         │
│  ③ Safe to do async operations now                      │
│     └─ Check cache (other calls wait on placeholder)    │
│     └─ Check project, then queue synthesis              │
│     └─ Check project again when the queued job starts   │
│     └─ Save once; the save refuses a deleted project    │
│                                                         │
│  ④ Resolve the placeholder promise (it never rejects)   │
│     └─ Callers that passed the check receive the result │
│     └─ Remove from promise tracker                      │
└─────────────────────────────────────────────────────────┘
```

**Why placeholder promises work:**

- **Sync tracking**: The promise is tracked BEFORE any async work begins
- **Single generation**: A caller checks the project key in IndexedDB before sharing the existing promise.
- **Clean resolution**: `resolvePromise(result)` notifies all waiters simultaneously
- **Error handling**: Callers that joined receive `undefined` on a handled job failure. A caller whose own project lookup rejects never joins the job.

## Configuration

### Preload Count

`preloadNextSegments` defaults to three upcoming readable segments, and `playSegment` explicitly requests three.

### Cache Limits

Set in `AudioCacheManager.ts`:

- Least-recently-accessed entries are evicted when the in-memory cache exceeds its limit.
- `pruneDatabase` can remove old IndexedDB entries when called; it is not scheduled automatically.

## Debugging

### Check Generation Status

Each segment has a status tracked in `segmentAudioStatus`:

- `'idle'` - Not generated yet
- `'generating'` - API call in progress
- `'ready'` - Cached and ready to play

### Console Logging

To debug duplicate calls, temporarily add logging:

```typescript
const generateSegmentAudio = useCallback(async (segmentIndex, showSpinner) => {
  console.log(`[Audio] generateSegmentAudio(${segmentIndex}, showSpinner=${showSpinner})`);

  const existingJob = generationJobsRef.current.get(segmentIndex);
  if (existingJob) {
    console.log(`[Audio] Segment ${segmentIndex}: joining existing job`);
    // ...keep the project check before returning existingJob.promise
  }
  // ...
});
```

## Related Files

- [`src/pages/Project.tsx`](../src/pages/Project.tsx) - Wires the generation and playback hooks
- [`src/hooks/useAudioGeneration.ts`](../src/hooks/useAudioGeneration.ts) - Segment generation, preloading, and deduplication
- [`src/hooks/useSegmentPlayback.ts`](../src/hooks/useSegmentPlayback.ts) - Segment playback and preload trigger
- `src/services/audio/AudioCacheManager.ts` - Memory cache with IndexedDB backing
- `src/services/audio/AudioPlayer.ts` - Audio playback with Howler.js
- `src/db/schema.ts` - IndexedDB operations (`saveCachedAudio`, `getCachedAudio`)
- `src/services/tts/*.ts` - TTS provider implementations
- `src/components/ErrorBoundary.tsx` - Catches rendering errors gracefully
