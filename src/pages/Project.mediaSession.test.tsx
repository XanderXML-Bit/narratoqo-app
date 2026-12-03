import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { HowlOptions } from 'howler';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getProject } from '@/db/schema';
import { resetAudioPlayer } from '@/services/audio/AudioPlayer';
import { useStore } from '@/stores';
import type { Project as SavedProject } from '@/types';
import { Project } from './Project';

const audio = vi.hoisted(() => ({
  tracks: new Map<string, { id: string; duration: number }>(),
  events: [] as string[],
  cached: new Map<string, Blob>(),
  getProvider: vi.fn(() => { throw Error('Unexpected synthesis'); }),
}));

vi.mock('@/db/schema', () => ({ getProject: vi.fn(), projectExists: async () => true }));
vi.mock('@/hooks/useTTSProvider', () => ({ useTTSProvider: () => audio.getProvider }));
vi.mock('@/components/FullAudioView', () => ({
  FullAudioView: ({ onClose }: { onClose: () => void }) => <button onClick={onClose}>Back to segments</button>,
}));
vi.mock('@/services/audio/AudioCacheManager', () => {
  const cache = {
    prefetch: async () => new Set([0]),
    get: async (id: string) => {
      const blob = audio.cached.get(id);
      return blob && { blob };
    },
  };
  return { getAudioCacheManager: () => cache };
});
vi.mock('howler', () => ({
  Howl: class {
    private position = 0;
    private track: { id: string; duration: number };
    constructor(private options: HowlOptions) {
      const track = audio.tracks.get(options.src[0]);
      if (!track) throw Error('Unknown audio source');
      this.track = track;
      queueMicrotask(() => this.options.onload?.(1));
    }
    private record(action: string) { audio.events.push(`${this.track.id}:${action}`); }
    duration() { return this.track.duration; }
    play() { this.record('play'); this.options.onplay?.(1); }
    pause() { this.record('pause'); this.options.onpause?.(1); }
    unload() { this.record('unload'); }
    seek(time?: number) {
      if (time === undefined) return this.position;
      this.position = time;
      this.record(`seek:${time}`);
      this.options.onseek?.(1);
    }
  },
}));

class BrowserMediaSession {
  readonly handlers = new Map<MediaSessionAction, MediaSessionActionHandler>();
  readonly writes: string[] = [];
  private title: string | null = null;
  private state: MediaSessionPlaybackState = 'none';
  position: MediaPositionState | null = null;

  set metadata(value: MediaMetadataInit | null) {
    this.title = value?.title ?? null;
    this.writes.push(`metadata:${this.title}`);
  }
  set playbackState(value: MediaSessionPlaybackState) {
    this.state = value;
    this.writes.push(`playback:${value}`);
  }
  setPositionState(value?: MediaPositionState) {
    this.position = value ? { ...value } : null;
    this.writes.push(`position:${value ? `${value.position}/${value.duration}@${value.playbackRate}` : 'clear'}`);
  }
  constructor(private unsupported?: MediaSessionAction) {}
  setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
    if (action === this.unsupported) {
      this.writes.push(`unsupported:${action}`);
      throw new DOMException('Unsupported action', 'NotSupportedError');
    }
    this.writes.push(`${action}:${handler ? 'register' : 'clear'}`);
    if (handler) this.handlers.set(action, handler);
    else this.handlers.delete(action);
  }
  dispatch(action: MediaSessionAction, seekTime?: number) {
    const handler = this.handlers.get(action);
    handler?.({ action, seekTime });
    return Boolean(handler);
  }
  snapshot() {
    return {
      actions: [...this.handlers.keys()].sort(), title: this.title,
      playback: this.state, position: this.position,
    };
  }
}

function installMediaSession(unsupported?: MediaSessionAction) {
  const session = new BrowserMediaSession(unsupported);
  Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: session });
  vi.stubGlobal('MediaMetadata', class { constructor(init: MediaMetadataInit) { Object.assign(this, init); } });
  return session;
}

const actions = ['pause', 'play', 'seekbackward', 'seekforward', 'seekto'] as const;
const retired = { actions: [], title: null, playback: 'none', position: null };
const dur = { alpha: 36, beta: 52 };
const title = { alpha: 'Alpha reader', beta: 'Beta reader' };
const pos = (id: keyof typeof dur, position: number) => ({ duration: dur[id], position, playbackRate: 1 });
const source = (id: keyof typeof dur): SavedProject => ({
  id, title: title[id], sourceType: 'text', originalContent: `${title[id]} starts here.`,
  chunks: [], defaultProvider: 'kokoro', defaultVoiceId: 'af_heart',
  lastPosition: { chunkIndex: 0, time: 0 }, createdAt: new Date(0), updatedAt: new Date(0),
});

beforeEach(() => {
  useStore.getState().resetPlayer();
  useStore.getState().setCurrentProject(null);
  audio.tracks.clear();
  audio.cached.clear();
  audio.events.length = 0;
  audio.getProvider.mockClear();
  for (const id of ['alpha', 'beta'] as const) audio.cached.set(id, new Blob([id]));
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    const id = (['alpha', 'beta'] as const).find((id) => blob === audio.cached.get(id));
    if (!id) throw Error('Unknown audio blob');
    const url = `blob:test-${id}`;
    audio.tracks.set(url, { id, duration: dur[id] });
    return url;
  });
  vi.mocked(getProject).mockImplementation(async (id) => source(id as keyof typeof dur));
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  resetAudioPlayer();
  Reflect.deleteProperty(navigator, 'mediaSession');
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(audio.getProvider).not.toHaveBeenCalled();
});

async function openReader() {
  await act(async () => {
    render(<MemoryRouter initialEntries={['/project/alpha']}>
      <Link to="/project/beta">Open beta</Link>
      <Link to="/">Leave reader</Link>
      <Routes>
        <Route path="/project/:id" element={<Project />} />
        <Route path="/" element={<h1>Library</h1>} />
      </Routes>
    </MemoryRouter>);
  });
}

async function select(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('link', { name })); });
}

async function press(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
}

async function dispatch(session: BrowserMediaSession, action: MediaSessionAction, seekTime?: number) {
  await act(async () => { expect(session.dispatch(action, seekTime), `${action} is registered`).toBe(true); });
}

function record(session: BrowserMediaSession) {
  let offset = 0;
  const rows: string[] = [];
  return {
    rows,
    mark(step: string) {
      const writes = session.writes.splice(0);
      rows.push(JSON.stringify({
        step, reader: screen.queryByRole('heading', { name: 'Library' }) ? null :
          screen.queryByRole('status', { name: 'Loading project' }) ? 'loading' : useStore.getState().currentProject?.id,
        ...session.snapshot(), audio: audio.events.slice(offset),
        updates: writes.filter((write) => /^(metadata|playback|position|unsupported):/.test(write)),
      }));
      offset = audio.events.length;
    },
  };
}

it('retires the old actions during route replacement and sends new actions to beta', async () => {
  const session = installMediaSession();
  const trace = record(session);
  await openReader();
  expect(session.snapshot()).toEqual({ actions, title: title.alpha, playback: 'paused', position: null });
  trace.mark('open alpha');
  await dispatch(session, 'play');
  expect(audio.events).toEqual(['alpha:play']);
  expect(session.snapshot().position).toEqual(pos('alpha', 0));
  trace.mark('alpha play');
  await dispatch(session, 'pause');
  await dispatch(session, 'seekto', 14);
  expect(session.snapshot().position, 'publish an absolute seek while paused').toEqual(pos('alpha', 14));
  trace.mark('alpha pause and seekto');

  const queued = new Map(session.handlers);
  let resolveBeta!: (project: SavedProject) => void;
  vi.mocked(getProject).mockReturnValueOnce(new Promise((resolve) => { resolveBeta = resolve; }));
  await select('Open beta');
  const loadingSession = session.snapshot();
  let loadingDispatch: MediaSessionAction[] = [];
  await act(async () => { loadingDispatch = actions.filter((action) => session.dispatch(action, 4)); });
  trace.mark('beta loading');
  await act(async () => { resolveBeta(source('beta')); });
  expect(session.snapshot()).toEqual({ actions, title: title.beta, playback: 'paused', position: null });
  trace.mark('open beta');
  const eventsBeforeBeta = audio.events.length;
  await dispatch(session, 'play');
  expect(audio.events.slice(eventsBeforeBeta), 'current play targets beta audio').toEqual(['beta:play']);
  expect(session.snapshot().position).toEqual(pos('beta', 0));
  trace.mark('beta play');
  await dispatch(session, 'seekforward');
  await dispatch(session, 'seekbackward');
  await dispatch(session, 'seekto', 23);
  await dispatch(session, 'seekto');
  await dispatch(session, 'play');
  expect(audio.events.slice(eventsBeforeBeta)).toEqual(['beta:play', 'beta:seek:10', 'beta:seek:0', 'beta:seek:23']);
  expect(session.snapshot().playback).toBe('playing');
  trace.mark('beta relative seeks, seekto, missing seekTime, repeated play');
  await dispatch(session, 'pause');
  trace.mark('beta pause');

  const beforeQueued = { audio: [...audio.events], media: session.snapshot() };
  await act(async () => {
    for (const [action, handler] of queued) handler({ action, seekTime: 4 });
  });
  expect({ audio: audio.events, media: session.snapshot() }, 'queued alpha actions are inert').toEqual(beforeQueued);
  trace.mark('invoke queued alpha actions');
  expect(loadingSession, 'retire alpha while beta is loading').toEqual(retired);
  expect(loadingDispatch).toEqual([]);
  expect(trace.rows).toMatchSnapshot();
});

it('clears seekto separately and retires metadata, position, and playback on exit', async () => {
  const session = installMediaSession();
  const trace = record(session);
  await openReader();
  await dispatch(session, 'play');
  await dispatch(session, 'seekto', 12);
  trace.mark('alpha playing before suspension');
  await press('Full Audio');
  expect(session.snapshot(), 'retire segment controls while suspended').toEqual(retired);
  expect(audio.events.slice(-2)).toEqual(['alpha:pause', 'alpha:unload']);
  trace.mark('suspend segment reader for Full Audio');
  await press('Back to segments');
  expect(session.snapshot()).toEqual({ actions, title: title.alpha, playback: 'paused', position: null });
  trace.mark('resume segment controls without restarting');
  await dispatch(session, 'play');
  await dispatch(session, 'seekto', 12);
  trace.mark('alpha playing before exit');
  await select('Leave reader');
  const afterExit = audio.events.length;
  const delivered: MediaSessionAction[] = [];
  await act(async () => {
    for (const action of actions) if (session.dispatch(action, 5)) delivered.push(action);
  });
  trace.mark(`library dispatch delivered: ${delivered.join(',') || 'none'}`);
  expect(delivered, 'seekto unregisters on exit').not.toContain('seekto');
  expect(delivered).toEqual([]);
  expect(session.snapshot()).toEqual(retired);
  expect(audio.events.slice(afterExit)).toEqual([]);
  expect(audio.events.at(-1)).toBe('alpha:unload');
  expect(trace.rows).toMatchSnapshot();
});

it('ignores a project lookup that finishes after its reader has closed', async () => {
  const session = installMediaSession();
  const trace = record(session);
  let resolveAlpha!: (project: SavedProject) => void;
  vi.mocked(getProject).mockReturnValueOnce(new Promise((resolve) => { resolveAlpha = resolve; }));
  await openReader();
  expect(session.snapshot()).toEqual(retired);
  trace.mark('alpha lookup pending');
  await select('Open beta');
  await dispatch(session, 'play');
  trace.mark('beta playing with alpha lookup pending');
  await act(async () => { resolveAlpha(source('alpha')); });
  expect(useStore.getState().currentProject?.id, 'late lookup cannot replace beta').toBe('beta');
  expect(session.snapshot()).toEqual({ actions, title: title.beta, playback: 'playing', position: pos('beta', 0) });
  await dispatch(session, 'seekto', 21);
  expect(audio.events).toEqual(['beta:play', 'beta:seek:21']);
  trace.mark('late alpha lookup resolves, current seekto still targets beta');
  expect(trace.rows).toMatchSnapshot();
});

it('continues to register and clear supported actions when seekforward is unsupported', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const session = installMediaSession('seekforward');
  const trace = record(session);
  await openReader();
  expect(session.writes).toContain('unsupported:seekforward');
  expect(session.snapshot().actions).toEqual(actions.filter((action) => action !== 'seekforward'));
  expect(session.dispatch('seekforward')).toBe(false);
  await dispatch(session, 'play');
  await dispatch(session, 'seekto', 9);
  expect(audio.events).toEqual(['alpha:play', 'alpha:seek:9']);
  trace.mark('unsupported seekforward, supported play and seekto');
  await select('Leave reader');
  expect(session.snapshot()).toEqual(retired);
  trace.mark('unsupported action does not block cleanup');
  expect(trace.rows).toMatchSnapshot();
});

it('plays and leaves through reader controls with no Media Session API', async () => {
  expect('mediaSession' in navigator).toBe(false);
  await openReader();
  await press('Play');
  expect(audio.events).toEqual(['alpha:play']);
  await select('Leave reader');
  expect(audio.events).toEqual(['alpha:play', 'alpha:pause', 'alpha:unload']);
  expect(screen.getByRole('heading', { name: 'Library' })).toBeInTheDocument();
  expect(audio.events).toMatchSnapshot();
});
