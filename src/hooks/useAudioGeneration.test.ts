import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CachedAudio, TTSOptions, TTSProviderType, TTSResult } from '@/types';
import { useAudioGeneration } from './useAudioGeneration';
import { getAudioCacheManager, resetAudioCacheManager } from '@/services/audio/AudioCacheManager';
import { buildWordOffsetMap, findSegmentForWord } from '@/services/segmentation/SegmentTimingMapper';
import { segmentText } from '@/services/segmentation/TextSegmenter';

const mocks = vi.hoisted(() => ({
  rows: new Map<string, CachedAudio>(),
  projectState: { currentProject: { id: 'project-a' } },
  settings: { defaultProvider: 'webspeech' as TTSProviderType, defaultVoiceId: 'voice-a' },
  projectExists: vi.fn(async (_projectId: string) => true),
  synthesize: vi.fn<(options: TTSOptions) => Promise<TTSResult>>(),
  getProvider: vi.fn(),
  playerActions: { setError: vi.fn() },
  uiActions: { addToast: vi.fn() },
}));

vi.mock('@/stores', () => ({
  useProjectState: () => mocks.projectState,
  useSettingsState: () => mocks.settings,
  usePlayerActions: () => mocks.playerActions,
  useUIActions: () => mocks.uiActions,
}));

// Stop at the provider interface: no provider SDK, model, or external API is loaded.
vi.mock('@/hooks/useTTSProvider', () => ({ useTTSProvider: () => mocks.getProvider }));
vi.mock('@/services/audio', async () => import('@/services/audio/AudioCacheManager'));

// A small persistence double lets the real cache manager exercise cold and warm keys.
vi.mock('@/db/schema', () => {
  const put = vi.fn(async (audio: CachedAudio) => {
    mocks.rows.set(audio.id, audio);
    return audio.id;
  });
  return {
    projectExists: mocks.projectExists,
    saveCachedAudio: put,
    db: {
      audioCache: {
        put,
        where: vi.fn((index: string) => ({
          equals: vi.fn((value: string | [string, number]) => {
            const matching = () => [...mocks.rows.values()].filter(row => (
              index === 'projectId'
                ? row.projectId === value
                : row.projectId === value[0] && row.chunkIndex === value[1]
            ));
            return {
              first: async () => matching()[0],
              toArray: async () => matching(),
              modify: async (changes: Partial<CachedAudio>) => {
                matching().forEach(row => Object.assign(row, changes));
              },
            };
          }),
        })),
      },
      transaction: async (_mode: string, _table: unknown, callback: () => Promise<void>) => callback(),
    },
  };
});

const text = '  First paragraph.\n\n\tSecond paragraph.  ';
const segments = segmentText(text, 'project-a');
const initialStatus = {};

beforeEach(() => {
  resetAudioCacheManager();
  vi.clearAllMocks();
  mocks.projectExists.mockReset();
  mocks.synthesize.mockReset();
  mocks.getProvider.mockReset();
  mocks.rows.clear();
  mocks.projectState.currentProject = { id: 'project-a' };
  mocks.settings.defaultProvider = 'webspeech';
  mocks.settings.defaultVoiceId = 'voice-a';
  mocks.getProvider.mockReturnValue({ synthesize: mocks.synthesize });
  mocks.synthesize.mockImplementation(async options => ({
    audioBlob: new Blob([options.text], { type: 'audio/wav' }),
    audioUrl: 'blob:mock-audio',
    duration: 1,
    timing: options.text.split(/\s+/).map((word, index) => ({
      word, startTime: index * 0.5, endTime: (index + 1) * 0.5,
    })),
  }));
});

afterEach(() => {
  cleanup();
  resetAudioCacheManager();
});

describe('text → segment → audio cache', () => {
  it('synthesizes segment text and persists audio and timing under the project/segment key', async () => {
    const { result } = renderHook(() => useAudioGeneration(segments, initialStatus));
    let audio: CachedAudio | undefined;
    await act(async () => { audio = await result.current.generateSegmentAudio(1); });

    expect(mocks.synthesize).toHaveBeenCalledExactlyOnceWith({
      text: 'Second paragraph.', voiceId: 'voice-a',
    });
    expect(audio).toMatchObject({
      id: 'project-a-1', projectId: 'project-a', chunkIndex: 1,
      provider: 'webspeech', voiceId: 'voice-a', sizeBytes: audio?.blob.size,
    });
    expect(mocks.rows.get('project-a-1')).toBe(audio);
    expect(result.current.segmentAudioStatus[1]).toBe('ready');

    const offsets = buildWordOffsetMap(text, audio!.timing!);
    expect(offsets[0].charStart).toBe(text.indexOf('Second'));
    expect(findSegmentForWord(0, offsets, segments)?.index).toBe(1);
  });

  it('reuses matching audio from memory and from persistence without calling the provider', async () => {
    const { result } = renderHook(() => useAudioGeneration(segments, initialStatus));
    let first: CachedAudio | undefined;
    let warm: CachedAudio | undefined;
    let cold: CachedAudio | undefined;
    await act(async () => { first = await result.current.generateSegmentAudio(0); });
    await act(async () => { warm = await result.current.generateSegmentAudio(0); });
    getAudioCacheManager().invalidate('project-a');
    await act(async () => { cold = await result.current.generateSegmentAudio(0); });
    expect(warm).toBe(first);
    expect(cold).toBe(first);
    expect(mocks.synthesize).toHaveBeenCalledTimes(1);
  });

  it('keeps separate keys for segment indexes within one project', async () => {
    const { result } = renderHook(() => useAudioGeneration(segments, initialStatus));
    await act(async () => {
      await result.current.generateSegmentAudio(0);
      await result.current.generateSegmentAudio(1);
    });
    expect([...mocks.rows.keys()]).toEqual(['project-a-0', 'project-a-1']);
    expect(mocks.rows.get('project-a-0')?.blob).not.toBe(mocks.rows.get('project-a-1')?.blob);
    expect(mocks.synthesize).toHaveBeenCalledTimes(2);
  });

  it('keeps separate keys for the same segment index in different projects', async () => {
    const first = renderHook(() => useAudioGeneration(segments, initialStatus));
    await act(async () => { await first.result.current.generateSegmentAudio(0); });
    first.unmount();
    mocks.projectState.currentProject = { id: 'project-b' };
    const second = renderHook(() => useAudioGeneration(segmentText(text, 'project-b'), initialStatus));
    await act(async () => { await second.result.current.generateSegmentAudio(0); });
    expect([...mocks.rows.keys()]).toEqual(['project-a-0', 'project-b-0']);
    expect(mocks.synthesize).toHaveBeenCalledTimes(2);
  });

  it.each(['provider', 'voice'] as const)('regenerates when the %s changes', async field => {
    const { result, rerender } = renderHook(() => useAudioGeneration(segments, initialStatus));
    await act(async () => { await result.current.generateSegmentAudio(0); });
    if (field === 'provider') mocks.settings.defaultProvider = 'piper';
    else mocks.settings.defaultVoiceId = 'voice-b';
    rerender();
    await act(async () => { await result.current.generateSegmentAudio(0); });
    expect(mocks.synthesize).toHaveBeenCalledTimes(2);
    expect(mocks.rows.get('project-a-0')).toMatchObject({
      provider: mocks.settings.defaultProvider, voiceId: mocks.settings.defaultVoiceId,
    });
  });

  it('deduplicates concurrent requests for the same segment', async () => {
    let complete!: (result: TTSResult) => void;
    mocks.synthesize.mockReturnValue(new Promise(resolve => { complete = resolve; }));
    const { result } = renderHook(() => useAudioGeneration(segments, initialStatus));
    await act(async () => {
      const first = result.current.generateSegmentAudio(0);
      const second = result.current.generateSegmentAudio(0);
      complete({ audioBlob: new Blob(['audio']), audioUrl: 'blob:mock-audio', duration: 1 });
      const [a, b] = await Promise.all([first, second]);
      expect(a).toBe(b);
    });
    expect(mocks.synthesize).toHaveBeenCalledTimes(1);
    expect(mocks.rows.size).toBe(1);
  });

  it('checks the joining caller before accepting audio from a pre-deletion lookup', async () => {
    let release!: (audio: CachedAudio) => void;
    const pendingLookup = new Promise<CachedAudio>(resolve => { release = resolve; });
    const audio: CachedAudio = {
      id: 'project-a-0', projectId: 'project-a', chunkIndex: 0,
      provider: 'webspeech', voiceId: 'voice-a',
      blob: new Blob([new Uint8Array([19, 61, 167])]), sizeBytes: 3,
      createdAt: new Date(0), accessedAt: new Date(0),
    };
    const get = vi.spyOn(getAudioCacheManager(), 'get').mockReturnValueOnce(pendingLookup);
    try {
      const { result } = renderHook(() => useAudioGeneration(segments, initialStatus));
      await act(async () => {
        const first = result.current.generateSegmentAudio(0);
        mocks.projectExists.mockResolvedValue(false);
        const second = result.current.generateSegmentAudio(0);
        release(audio);

        expect(await first).toBe(audio);
        expect(await second).toBeUndefined();
      });
      expect(mocks.projectExists).toHaveBeenCalledExactlyOnceWith('project-a');
      expect(get).toHaveBeenCalledTimes(1);
      expect(mocks.getProvider).not.toHaveBeenCalled();
      expect(mocks.rows.size).toBe(0);
    } finally {
      get.mockRestore();
    }
  });

  it.each(['deleted project', 'database error'])('keeps a failed foreground join out of foreground state (%s)', async failure => {
    let releaseLookup!: () => void;
    const pendingLookup = new Promise<undefined>(resolve => { releaseLookup = () => resolve(undefined); });
    const get = vi.spyOn(getAudioCacheManager(), 'get').mockReturnValueOnce(pendingLookup);
    try {
      const { result } = renderHook(() => useAudioGeneration(segments, initialStatus));
      const preload = result.current.generateSegmentAudio(0, false);
      await act(async () => {
        if (failure === 'deleted project') {
          mocks.projectExists.mockResolvedValueOnce(false);
          await expect(result.current.generateSegmentAudio(0)).resolves.toBeUndefined();
        } else {
          const error = new Error('Project lookup aborted');
          mocks.projectExists.mockRejectedValueOnce(error);
          await expect(result.current.generateSegmentAudio(0)).rejects.toBe(error);
        }
      });
      expect(result.current.generatingSegmentIndex).toBeNull();
      expect(mocks.synthesize).not.toHaveBeenCalled();

      let retry!: Promise<CachedAudio | undefined>;
      await act(async () => { retry = result.current.generateSegmentAudio(0); });
      expect(result.current.generatingSegmentIndex).toBe(0);

      await act(async () => {
        releaseLookup();
        const audio = await preload;
        expect(audio).toBeDefined();
        expect(await retry).toBe(audio);
      });
      expect(result.current.generatingSegmentIndex).toBeNull();
      expect(get).toHaveBeenCalledTimes(1);
      expect(mocks.synthesize).toHaveBeenCalledTimes(1);
    } finally {
      get.mockRestore();
    }
  });

  it.each(['deleted project', 'database error'])('clears the previous spinner when a switch fails (%s)', async failure => {
    let releaseLookups!: () => void;
    const pendingLookup = new Promise<undefined>(resolve => { releaseLookups = () => resolve(undefined); });
    const get = vi.spyOn(getAudioCacheManager(), 'get').mockReturnValue(pendingLookup);
    try {
      const { result } = renderHook(() => useAudioGeneration(segments, initialStatus));
      let firstPreload!: Promise<CachedAudio | undefined>;
      let secondPreload!: Promise<CachedAudio | undefined>;
      let firstJoin!: Promise<CachedAudio | undefined>;
      await act(async () => {
        firstPreload = result.current.generateSegmentAudio(0, false);
        secondPreload = result.current.generateSegmentAudio(1, false);
        firstJoin = result.current.generateSegmentAudio(0);
      });
      expect(result.current.generatingSegmentIndex).toBe(0);

      await act(async () => {
        if (failure === 'deleted project') {
          mocks.projectExists.mockResolvedValueOnce(false);
          await expect(result.current.generateSegmentAudio(1)).resolves.toBeUndefined();
        } else {
          const error = new Error('Project lookup aborted');
          mocks.projectExists.mockRejectedValueOnce(error);
          await expect(result.current.generateSegmentAudio(1)).rejects.toBe(error);
        }
      });
      expect(result.current.generatingSegmentIndex).toBeNull();
      expect(mocks.synthesize).not.toHaveBeenCalled();

      await act(async () => {
        releaseLookups();
        const firstAudio = await firstPreload;
        expect(firstAudio).toBeDefined();
        expect(await firstJoin).toBe(firstAudio);
        expect(await secondPreload).toBeDefined();
      });
      expect(result.current.generatingSegmentIndex).toBeNull();
      expect(mocks.synthesize).toHaveBeenCalledTimes(2);
    } finally {
      get.mockRestore();
    }
  });

  it.each([
    { schedule: 'a newer request takes over', finishPreload: false, outcome: 'present' },
    { schedule: 'the preload finishes', finishPreload: true, outcome: 'present' },
    { schedule: 'a superseded lookup returns false', finishPreload: false, outcome: 'deleted' },
    { schedule: 'a superseded lookup throws', finishPreload: false, outcome: 'aborted' },
  ])('leaves foreground state alone when $schedule', async ({ finishPreload, outcome }) => {
    let releaseLookup!: () => void;
    const pendingLookup = new Promise<undefined>(resolve => { releaseLookup = () => resolve(undefined); });
    let allowJoin!: (exists: boolean) => void;
    let rejectJoin!: (error: Error) => void;
    const joinCheck = new Promise<boolean>((resolve, reject) => {
      allowJoin = resolve;
      rejectJoin = reject;
    });
    let releaseNewer!: () => void;
    const newerLookup = new Promise<undefined>(resolve => { releaseNewer = () => resolve(undefined); });
    const get = vi.spyOn(getAudioCacheManager(), 'get')
      .mockReturnValueOnce(pendingLookup)
      .mockReturnValueOnce(newerLookup);
    try {
      const { result } = renderHook(() => useAudioGeneration(segments, initialStatus));
      const preload = result.current.generateSegmentAudio(0, false);
      mocks.projectExists.mockReturnValueOnce(joinCheck);
      const older = result.current.generateSegmentAudio(0);
      let newer: Promise<CachedAudio | undefined> | undefined;
      if (finishPreload) {
        await act(async () => {
          releaseLookup();
          await preload;
        });
      } else {
        await act(async () => { newer = result.current.generateSegmentAudio(1); });
      }

      await act(async () => {
        if (outcome === 'aborted') {
          const error = new Error('Project lookup aborted');
          rejectJoin(error);
          await expect(older).rejects.toBe(error);
        } else {
          allowJoin(outcome === 'present');
          if (outcome === 'deleted') await expect(older).resolves.toBeUndefined();
        }
      });
      expect(result.current.generatingSegmentIndex).toBe(newer ? 1 : null);
      await act(async () => {
        releaseLookup();
        releaseNewer();
        const audio = await preload;
        if (outcome === 'present') expect(await older).toBe(audio);
        await newer;
      });
      expect(result.current.generatingSegmentIndex).toBeNull();
    } finally {
      get.mockRestore();
    }
  });

  describe.each([
    { schedule: 'deleted while queued', deleted: true },
    { schedule: 'live while queued', deleted: false },
  ])('checks the project when a queued segment starts ($schedule)', ({ deleted }) => {
    it(deleted ? 'settles without invoking the provider' : 'synthesizes the queued segment once', async () => {
      let releaseFirst!: () => void;
      const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve; });
      const synthesize = mocks.synthesize.getMockImplementation()!;
      mocks.synthesize.mockImplementation(async options => {
        if (options.text === 'First paragraph.') await firstHeld;
        return synthesize(options);
      });
      const { result } = renderHook(() => useAudioGeneration(segments, initialStatus));
      let first!: Promise<CachedAudio | undefined>;
      let second!: Promise<CachedAudio | undefined>;
      await act(async () => {
        first = result.current.generateSegmentAudio(0);
        await vi.waitFor(() => expect(mocks.synthesize).toHaveBeenCalledTimes(1));
        second = result.current.generateSegmentAudio(1, false);
        // Segment 1 passed its pre-queue check and waits behind segment 0.
        // The provider is read synchronously before the job enters the queue.
        await vi.waitFor(() => expect(mocks.getProvider).toHaveBeenCalledTimes(2));
      });
      if (deleted) mocks.projectExists.mockResolvedValue(false);

      let audio: CachedAudio | undefined;
      await act(async () => {
        releaseFirst();
        await first;
        audio = await second;
      });

      expect(mocks.projectExists).toHaveBeenLastCalledWith('project-a');
      expect(mocks.getProvider).toHaveBeenCalledTimes(2);
      if (deleted) {
        expect(mocks.synthesize).toHaveBeenCalledExactlyOnceWith({ text: 'First paragraph.', voiceId: 'voice-a' });
        expect(audio).toBeUndefined();
        expect(mocks.rows.has('project-a-1')).toBe(false);
        expect(result.current.segmentAudioStatus[1]).toBe('idle');
        expect(mocks.uiActions.addToast).not.toHaveBeenCalled();
        expect(mocks.playerActions.setError).not.toHaveBeenCalled();
      } else {
        expect(mocks.synthesize).toHaveBeenCalledTimes(2);
        expect(mocks.synthesize).toHaveBeenLastCalledWith({ text: 'Second paragraph.', voiceId: 'voice-a' });
        expect(audio).toBe(mocks.rows.get('project-a-1'));
        expect(result.current.segmentAudioStatus[1]).toBe('ready');
      }
    });
  });

  it('ignores invalid segment indexes without reading a provider or writing cache entries', async () => {
    const { result } = renderHook(() => useAudioGeneration(segments, initialStatus));
    await act(async () => {
      expect(await result.current.generateSegmentAudio(-1)).toBeUndefined();
      expect(await result.current.generateSegmentAudio(segments.length)).toBeUndefined();
    });
    expect(mocks.getProvider).not.toHaveBeenCalled();
    expect(mocks.rows.size).toBe(0);
  });
});
