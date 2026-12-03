import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getProject } from '@/db/schema';
import { useStore } from '@/stores';
import type { Project as ProjectRecord } from '@/types';
import { Project } from './Project';

const io = vi.hoisted(() => ({
  prefetch: vi.fn<(id: string) => Promise<Map<number, boolean>>>(),
  getProvider: vi.fn(),
  player: { setCallbacks: vi.fn(), pause: vi.fn(), unload: vi.fn() },
}));
vi.mock('@/db/schema', () => ({ getProject: vi.fn() }));
vi.mock('@/services/audio', () => ({
  getAudioCacheManager: () => io,
  getAudioPlayer: () => io.player,
}));
vi.mock('@/hooks/useTTSProvider', () => ({ useTTSProvider: () => io.getProvider }));
vi.mock('@/services/tts/KokoroProvider', () => ({ KokoroProvider: { VOICES: [] } }));
vi.mock('@/services/tts/PiperProvider', () => ({ PiperProvider: { VOICES: [] } }));
vi.mock('@/components/common/OnDeviceNotice', () => ({ OnDeviceNotice: () => null }));
vi.mock('@/components/export', () => ({ ExportModal: () => null }));
vi.mock('@/components/FullAudioView', () => ({ FullAudioView: () => null }));
vi.mock('@/hooks', () => ({
  useDeviceDetection: () => ({ isMobile: false }), useMediaSession: vi.fn(),
  updateMediaSessionState: vi.fn(), updateMediaSessionPosition: vi.fn(),
}));

function project(id: string, count: number): ProjectRecord {
  return {
    id, title: `Notes ${id}`, sourceType: 'text',
    originalContent: Array.from({ length: count }, (_, i) => `${id} entry ${i + 1}.`).join('\n\n'),
    chunks: [], defaultVoiceId: 'fixture', defaultProvider: 'kokoro',
    lastPosition: { chunkIndex: 0, time: 0 }, createdAt: new Date(0), updatedAt: new Date(0),
  };
}

const a = project('A', 6);
const b = project('B', 2);
const cached = (index: number) => new Map([[index, true]]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function openReader() {
  const rows = { A: deferred<ProjectRecord | undefined>(), B: deferred<ProjectRecord | undefined>() };
  const cache = { A: deferred<Map<number, boolean>>(), B: deferred<Map<number, boolean>>() };
  vi.mocked(getProject).mockImplementation(id => rows[id as keyof typeof rows].promise);
  io.prefetch.mockImplementation(id => cache[id as keyof typeof cache].promise);
  render(
    <MemoryRouter initialEntries={['/project/A']}>
      <Link to="/project/B">Open B</Link>
      <Routes>
        <Route path="/project/:id" element={<Project />} />
        <Route path="/" element={<h1>Project list</h1>} />
      </Routes>
    </MemoryRouter>,
  );
  return { rows, cache, switchToB: () => fireEvent.click(screen.getByRole('link', { name: 'Open B' })) };
}

function readySegments() {
  return Array.from(document.querySelectorAll('main .text-success'), mark => mark.parentElement?.textContent);
}

function expectB() {
  expect({
    heading: screen.getByRole('heading', { level: 1 }).textContent,
    text: Array.from(document.querySelectorAll('main p:not(footer p)'), p => p.textContent),
    project: useStore.getState().currentProject?.id,
    player: useStore.getState().currentProjectId,
    ready: readySegments(),
    toasts: useStore.getState().toasts,
  }).toEqual({ heading: 'Notes B', text: ['B entry 1.', 'B entry 2.'], project: 'B', player: 'B', ready: ['#2'], toasts: [] });
}

beforeEach(() => {
  vi.clearAllMocks();
  useStore.setState(useStore.getInitialState(), true);
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  expect(io.getProvider).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('clears ready A while uncached B opens in the same reader', async () => {
  const { rows, cache, switchToB } = openReader();
  await act(async () => { rows.A.resolve(a); cache.A.resolve(cached(0)); });
  expect(readySegments()).toEqual(['#1']);
  fireEvent.click(screen.getByRole('button', { name: 'Paginated view' }));
  expect(screen.getByText(/Page 1 of 2/)).toBeInTheDocument();
  switchToB();
  expect.soft(screen.queryByRole('status', { name: 'Loading project' })).toBeInTheDocument();
  expect.soft(screen.queryByText('A entry 1.')).not.toBeInTheDocument();
  expect.soft(useStore.getState().currentProjectId).toBeNull();
  await act(async () => rows.B.resolve(b));
  expect(screen.getByText(/Page 1 of 1/)).toBeInTheDocument();
  expect.soft(readySegments(), 'before the B cache resolves').toEqual([]);
  await act(async () => cache.B.resolve(new Map()));
  expect(readySegments()).toEqual([]);
  expect(screen.getByText('B entry 1.')).toBeInTheDocument();
  expect(useStore.getState().currentProjectId).toBe('B');
  expect(useStore.getState().toasts).toEqual([]);
});

it('opens the first page of B after reading the second page of A', async () => {
  const { rows, cache, switchToB } = openReader();
  await act(async () => { rows.A.resolve(a); cache.A.resolve(new Map()); });
  fireEvent.click(screen.getByRole('button', { name: 'Paginated view' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  expect(screen.getByText('A entry 6.')).toBeInTheDocument();
  switchToB();
  await act(async () => { rows.B.resolve(b); cache.B.resolve(cached(1)); });
  expect(screen.getByRole('button', { name: 'Paginated view' })).toHaveAttribute('aria-pressed', 'true');
  expectB();
  expect(screen.getByText(/Page 1 of 1/)).toBeInTheDocument();
});

it.each(['success', 'not found', 'error'])('ignores late A lookup: %s', async outcome => {
  const { rows, cache, switchToB } = openReader();
  switchToB();
  await act(async () => { rows.B.resolve(b); cache.B.resolve(cached(1)); });
  expectB();
  await act(async () => {
    if (outcome === 'error') rows.A.reject(new Error('A read failed'));
    else rows.A.resolve(outcome === 'success' ? a : undefined);
    cache.A.resolve(cached(0));
  });
  expectB();
  expect(io.prefetch.mock.calls.some(([id]) => id === a.id)).toBe(false);
});

it('ignores late A cache hits after B marks a different segment ready', async () => {
  const { rows, cache, switchToB } = openReader();
  await act(async () => rows.A.resolve(a));
  expect(io.prefetch.mock.calls.some(([id]) => id === a.id)).toBe(true);
  switchToB();
  await act(async () => { rows.B.resolve(b); cache.B.resolve(cached(1)); });
  expectB();
  await act(async () => cache.A.resolve(cached(0)));
  expectB();
});

it.each(['A', 'B'] as const)('handles a cache read failure for %s after switching to B', async failedId => {
  const { rows, cache, switchToB } = openReader();
  const failedRead = deferred<Map<number, boolean>>();
  if (failedId === 'A') io.prefetch.mockReturnValueOnce(failedRead.promise);
  await act(async () => { rows.A.resolve(a); cache.A.resolve(new Map()); });
  switchToB();
  if (failedId === 'B') io.prefetch.mockReturnValueOnce(failedRead.promise);
  await act(async () => { rows.B.resolve(b); cache.B.resolve(cached(1)); });
  expect(screen.getByText('B entry 1.')).toBeInTheDocument();
  await act(async () => failedRead.reject(new Error('Cache read failed')));
  if (failedId === 'A') {
    expectB();
  } else {
    expect(screen.getByRole('heading', { name: 'Project list' })).toBeInTheDocument();
    expect(useStore.getState().toasts.map(toast => toast.message)).toEqual(['Failed to load project']);
  }
});

it.each(['not found', 'error'])('reports an active B lookup: %s', async outcome => {
  const { rows, cache, switchToB } = openReader();
  await act(async () => { rows.A.resolve(a); cache.A.resolve(cached(0)); });
  switchToB();
  await act(async () => {
    if (outcome === 'error') rows.B.reject(new Error('B read failed'));
    else rows.B.resolve(undefined);
  });
  expect(screen.getByRole('heading', { name: 'Project list' })).toBeInTheDocument();
  expect(useStore.getState().toasts.map(({ type, message }) => [type, message])).toEqual([
    ['error', outcome === 'error' ? 'Failed to load project' : 'Project not found'],
  ]);
});
