import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetAudioCacheManager } from '@/services/audio/AudioCacheManager';
import { getAudioExporter, resetAudioExporter } from '@/services/audio/AudioExporter';
import { useStore } from '@/stores';
import type { CachedAudio, Project as ProjectRecord } from '@/types';
import fixtures from '@/test/reader-wav.json';
import { installAudioBoundary, readWav } from '@/test/readerWavAudio';
import { Project } from './Project';

type Book = 'A' | 'B';
type Selection = Book | 'Empty';
const boundary = vi.hoisted(() => ({
  getProject: vi.fn(), where: vi.fn(), synthesize: vi.fn(),
  player: { pause: vi.fn(), unload: vi.fn(), setCallbacks: vi.fn(), load: vi.fn(), play: vi.fn() },
}));
vi.mock('@/db/schema', () => ({ getProject: boundary.getProject,
  projectExists: async () => true,
  db: { audioCache: { where: boundary.where } } }));
vi.mock('@/hooks/useTTSProvider', () => ({ useTTSProvider: () => () => ({ synthesize: boundary.synthesize }) }));
vi.mock('@/services/tts/KokoroProvider', () => ({ KokoroProvider: { VOICES: [] } }));
vi.mock('@/services/tts/PiperProvider', () => ({ PiperProvider: { VOICES: [] } }));
vi.mock('@/services/audio/AudioPlayer', () => ({ getAudioPlayer: () => boundary.player }));
vi.mock('@/components/common/OnDeviceNotice', () => ({ OnDeviceNotice: () => null }));
vi.mock('@/components/FullAudioView', () => ({ FullAudioView: () => null }));
vi.mock('@/hooks', () => ({ useDeviceDetection: () => ({ isMobile: false }), useMediaSession: vi.fn(),
  updateMediaSessionState: vi.fn(), updateMediaSessionPosition: vi.fn() }));

function project(id: Selection): ProjectRecord {
  return { id, title: fixtures[id].title, sourceType: 'text', originalContent: fixtures[id].text,
    chunks: [], defaultProvider: 'kokoro', defaultVoiceId: 'fixture', createdAt: new Date(0),
    updatedAt: new Date(0), lastPosition: { chunkIndex: 0, time: 0 } };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { release, promise };
}

function openReader(initial: Book) {
  const exports = vi.spyOn(getAudioExporter(), 'exportFullAudio');
  const rows: CachedAudio[] = [];
  const { defaultProvider: provider, defaultVoiceId: voiceId } = useStore.getState();
  for (const id of ['A', 'B'] as const) {
    // Seed in reverse order. Oversized accounting evicts chunk zero without allocating 51 MiB.
    for (const i of [1, 0]) rows.push({ id: `${id}-${i}`, projectId: id, chunkIndex: i,
      blob: new Blob([Float32Array.from(fixtures[id].chunks[i]).buffer]), provider, voiceId,
      sizeBytes: i ? 8 : 51 * 1024 * 1024, createdAt: new Date(0), accessedAt: new Date(i) });
  }
  const reads: string[] = [];
  const onDiskRead = vi.fn<() => Promise<void>>();
  boundary.getProject.mockImplementation(async (id: Selection) => project(id));
  boundary.where.mockImplementation((index: string) => ({ equals: (key: string | [Book, number]) => ({
    toArray: async () => {
      expect(index).toBe('projectId');
      return rows.filter(row => row.projectId === key);
    },
    first: async () => {
      expect(index).toBe('[projectId+chunkIndex]');
      if (!Array.isArray(key)) throw Error(`Expected compound cache key, got ${key}`);
      const [id, i] = key;
      reads.push(`${id}:${i}`);
      await onDiskRead();
      return rows.find(row => row.projectId === id && row.chunkIndex === i);
    },
  }) }));
  const urls = new Map<string, Blob>();
  vi.mocked(URL.createObjectURL).mockImplementation(blob => {
    const url = `blob:fixture-${urls.size}`;
    urls.set(url, blob as Blob);
    return url;
  });
  const downloads: { name: string; blob: Blob }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    const blob = urls.get(this.href);
    if (!blob) throw Error(`Unknown download URL: ${this.href}`);
    downloads.push({ name: this.download, blob });
  });
  render(<MemoryRouter initialEntries={[`/project/${initial}`]}>
    {(['A', 'B', 'Empty'] as const).map(id => <Link key={id} to={`/project/${id}`}>Select {id}</Link>)}
    <Routes><Route path="/project/:id" element={<Project />} /></Routes>
  </MemoryRouter>);
  return { reads, onDiskRead, downloads, exports, holdNextRead: () => {
    const entered = gate();
    const resume = gate();
    onDiskRead.mockImplementationOnce(async () => { entered.release(); await resume.promise; });
    return { entered: entered.promise, resume: () => act(async () => resume.release()) };
  } };
}

const button = (name: string) => screen.getByRole('button', { name });
const select = (id: Selection) => fireEvent.click(screen.getByRole('link', { name: `Select ${id}` }));
async function ready(id: Book) {
  await screen.findByRole('heading', { name: fixtures[id].title });
  await waitFor(() => expect(document.querySelectorAll('main .text-success')).toHaveLength(2));
  expect(useStore.getState().currentProjectId).toBe(id);
}
function startExport() {
  if (!screen.queryByRole('dialog')) fireEvent.click(button('Export'));
  const wav = button('Export WAV');
  expect(wav).toBeEnabled();
  fireEvent.click(wav);
}
async function verifyDownload(id: Book, io: ReturnType<typeof openReader>) {
  await screen.findByText('Export Complete!');
  expect(io.downloads).toHaveLength(1);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  expect(io.downloads[0].name).toBe(`${fixtures[id].title.replace(' ', '_')}.wav`);
  const wav = await readWav(io.downloads[0].blob);
  expect([wav.bytes, wav.rate, wav.seconds]).toEqual([52, 8000, 0.0005]);
  if (process.env.READER_WAV_TRACE) process.stdout.write(`${JSON.stringify({
    selection: id, file: io.downloads[0].name, ...wav, diskReads: io.reads,
    downloads: io.downloads.length, synthesis: boundary.synthesize.mock.calls.length,
  })}\n`);
  expect(wav.samples, `PCM for selected project ${id}`).toEqual(fixtures[id].pcm16);
}

beforeEach(() => {
  vi.clearAllMocks();
  installAudioBoundary();
  Element.prototype.scrollIntoView = vi.fn();
  useStore.setState(useStore.getInitialState(), true);
});
afterEach(() => {
  cleanup();
  resetAudioCacheManager();
  resetAudioExporter();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(boundary.synthesize).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([['A', 'B'], ['B', 'A']] as const)('exports only %s → %s destination frames after a late reader lookup', async (from, to) => {
  const io = openReader(from);
  await ready(from);
  const hold = io.holdNextRead();
  fireEvent.click(screen.getByText(fixtures[from].text.split('\n')[0]));
  await hold.entered;
  expect(io.reads).toEqual([`${from}:0`]);
  select(to);
  await screen.findByRole('heading', { name: fixtures[to].title });
  await hold.resume();
  await ready(to);
  startExport();
  await verifyDownload(to, io);
  expect(io.reads).toEqual([`${from}:0`, `${to}:0`]);
  expect(boundary.player.load, 'late audio reached the new reader').not.toHaveBeenCalled();
});

it('plays the new reader while the same chunk number is still pending in the old reader', async () => {
  const io = openReader('A');
  await ready('A');
  const hold = io.holdNextRead();
  fireEvent.click(screen.getByText('Amber enters.'));
  await hold.entered;
  select('B');
  await screen.findByText('Blue enters.');
  fireEvent.click(screen.getByText('Blue enters.'));
  await hold.resume();
  await waitFor(() => expect(boundary.player.play).toHaveBeenCalledOnce());
  expect(boundary.player.load).toHaveBeenCalledOnce();
  const [blob] = boundary.player.load.mock.calls[0];
  expect(Array.from(new Float32Array(await blob.arrayBuffer()))).toEqual(fixtures.B.chunks[0]);
  expect(io.reads).toEqual(['A:0', 'B:0']);
});

it('keeps the previous download count after a failed export and a switch to an empty reader during retry', async () => {
  const io = openReader('A');
  await ready('A');
  startExport();
  await verifyDownload('A', io);
  select('B');
  await ready('B');
  io.onDiskRead.mockRejectedValueOnce(new Error('Fixture read failed'));
  startExport();
  await screen.findByText('Fixture read failed');
  expect(screen.queryByText('Export Complete!')).toBeNull();
  expect(io.downloads).toHaveLength(1);
  const hold = io.holdNextRead();
  startExport();
  await hold.entered;
  select('Empty');
  await screen.findByText('No segments found');
  await hold.resume();
  await expect(io.exports.mock.results.at(-1)!.value).rejects.toMatchObject({ name: 'AbortError' });
  expect(button('Export')).toBeDisabled();
  expect(screen.queryByText('Export Complete!')).toBeNull();
  expect(io.downloads).toHaveLength(1);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  expect(io.reads).toEqual(['A:0', 'B:0', 'B:0']);
  if (process.env.READER_WAV_TRACE) process.stdout.write(`${JSON.stringify({ selection: 'Empty',
    failed: 'Fixture read failed', retry: 'AbortError', diskReads: io.reads,
    downloads: io.downloads.length, synthesis: boundary.synthesize.mock.calls.length })}\n`);
});
