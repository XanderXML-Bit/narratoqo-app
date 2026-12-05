import { Blob as NodeBlob } from 'node:buffer';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getAudioCacheManager } from '@/services/audio/AudioCacheManager';
import { getAudioExporter, resetAudioExporter, type ExportProgress } from '@/services/audio/AudioExporter';
import type { TextSegment } from '@/services/segmentation';
import type { CachedAudio } from '@/types';
import { ExportModal } from './ExportModal';

const rate = 8000;
function segment(index: number, text: string, startOffset: number): TextSegment {
  return { index, id: String(index), text, startOffset, endOffset: startOffset + text.length,
    type: 'sentence', hasAudio: true, isGenerating: false };
}
const segments = [segment(12, 'First', 0), segment(5, '...', 6), segment(2, 'Last', 10)];
const filter = { provider: 'piper', voiceId: 'fixture' } as const;
const modalProps = {
  projectId: 'test', projectTitle: 'Fixture', segments, segmentAudioStatus: { 12: true, 2: true }, cacheFilter: filter,
};

function cached(chunkIndex: number, frames: number[]): CachedAudio {
  const blob = new Blob([Float32Array.from(frames).buffer]);
  return { id: String(chunkIndex), projectId: 'test', chunkIndex, blob, ...filter,
    sizeBytes: blob.size, createdAt: new Date(0), accessedAt: new Date(0) };
}

function monoBuffer(samples: Float32Array) {
  return { numberOfChannels: 1, sampleRate: rate, length: samples.length,
    duration: samples.length / rate, getChannelData: () => samples };
}
const decode = vi.fn(async (bytes: ArrayBuffer) => monoBuffer(new Float32Array(bytes)));
const start = vi.fn();

// Place each source at its requested frame, not at the end of the previous source.
class OfflineContext {
  private output: Float32Array;
  constructor(channels: number, length: number, sampleRate: number) {
    expect([channels, sampleRate]).toEqual([1, rate]);
    this.output = new Float32Array(length);
  }
  createBufferSource() {
    const source = {
      buffer: monoBuffer(new Float32Array()), connect() {},
      start: (seconds: number) => {
        start(seconds);
        const offset = Math.round(seconds * rate);
        source.buffer.getChannelData().forEach((sample, i) => { this.output[offset + i] += sample; });
      },
    };
    return source;
  }
  async startRendering() { return monoBuffer(this.output); }
}

const records = new Map<number, CachedAudio>();
const get = vi.spyOn(getAudioCacheManager(), 'get');
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('Blob', NodeBlob); // jsdom's Blob lacks arrayBuffer().
  vi.stubGlobal('AudioContext', class { sampleRate = rate; decodeAudioData = decode; close() {} });
  vi.stubGlobal('OfflineAudioContext', OfflineContext);
  records.set(2, cached(2, [-1, -0.5, -0.25, -0.125, -1]));
  records.set(12, cached(12, [1, 0.5, 0.25, 1]));
  get.mockImplementation(async (project, index, wanted) => {
    const entry = records.get(index);
    if (entry?.projectId !== project) return undefined;
    if (wanted && (wanted.provider !== entry.provider || wanted.voiceId !== entry.voiceId)) return undefined;
    return entry;
  });
});
afterEach(() => { resetAudioExporter(); vi.unstubAllGlobals(); });
afterAll(() => get.mockRestore());

async function expectOrderedWav(blob: Blob) {
  const bytes = await blob.arrayBuffer();
  const view = new DataView(bytes);
  const tag = (offset: number) => String.fromCharCode(...new Uint8Array(bytes, offset, 4));
  expect(blob.type).toBe('audio/wav');
  expect([tag(0), tag(8), tag(12), tag(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
  expect(view.getUint32(4, true)).toBe(bytes.byteLength - 8);
  expect([20, 22, 34].map(offset => view.getUint16(offset, true))).toEqual([1, 1, 16]);
  const dataSize = view.getUint32(40, true);
  const sampleRate = view.getUint32(24, true);
  expect(dataSize).toBe(bytes.byteLength - 44);
  const pcm = Array.from({ length: dataSize / 2 }, (_, i) => view.getInt16(44 + i * 2, true));
  expect(pcm).toEqual([32767, 16383, 8191, 32767, -32768, -16384, -8192, -4096, -32768]);
  expect(sampleRate).toBe(8000);
  expect(pcm.length / sampleRate).toBe(9 / 8000);
}

function exportWav(signal?: AbortSignal, onProgress?: (event: ExportProgress) => void) {
  return getAudioExporter().exportFullAudio('test', segments, { format: 'wav', cacheFilter: filter, signal, onProgress });
}

it('writes each readable segment in document order with its exact frame count', async () => {
  const result = await exportWav();
  await expectOrderedWav(result.blob);
  expect(result.duration).toBe(9 / 8000);
  expect(result.timingMap.totalDuration).toBe(9 / 8000);
  expect(result.timingMap.segments.map(s => [s.segmentIndex, s.globalStartTime, s.globalEndTime]))
    .toEqual([[12, 0, 4 / 8000], [2, 4 / 8000, 9 / 8000]]);
  expect(get.mock.calls.map(([, index]) => index)).toEqual([12, 2]);
});

it('reports missing audio when a ready segment now belongs to another voice', async () => {
  records.get(2)!.voiceId = 'other';
  using click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<ExportModal {...modalProps} isOpen onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
  await screen.findByText(/Segment 3 has no audio|Export Complete!/);
  expect(click).not.toHaveBeenCalled();
  expect(screen.getByText(/Segment 3 has no audio/)).toBeTruthy();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(decode).not.toHaveBeenCalled();
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it.each(['cache', 'decode'] as const)('stops after the pending %s step without completing', async step => {
  const entered = gate();
  const resume = gate();
  const abort = new AbortController();
  const progress = vi.fn();
  if (step === 'cache') {
    get.mockImplementationOnce(async () => { entered.release(); await resume.wait; return records.get(12); });
  } else {
    decode.mockImplementationOnce(async bytes => { entered.release(); await resume.wait; return monoBuffer(new Float32Array(bytes)); });
  }
  const pending = exportWav(abort.signal, progress);
  await entered.wait;
  abort.abort();
  progress.mockClear();
  resume.release();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(progress).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledTimes(step === 'cache' ? 1 : 2);
  expect(decode).toHaveBeenCalledTimes(step === 'cache' ? 0 : 1);
  expect(start).not.toHaveBeenCalled();
});

it('downloads only the retry when Cancel interrupts a cache read', async () => {
  const entered = gate();
  const resume = gate();
  get.mockImplementationOnce(async () => { entered.release(); await resume.wait; return records.get(12); });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const props = { ...modalProps, onClose: vi.fn() };
  const modal = render(<ExportModal {...props} isOpen />);
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    await entered.wait;
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onClose).toHaveBeenCalledOnce();
    modal.rerender(<ExportModal {...props} isOpen={false} />);
    modal.rerender(<ExportModal {...props} isOpen />);
    expect(click).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByText('Export Complete!')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    await screen.findByText('Export Complete!');
    await act(async () => { resume.release(); });
    expect(click).toHaveBeenCalledOnce();
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    await expectOrderedWav(vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob);
  } finally {
    await act(async () => { resume.release(); });
    click.mockRestore();
  }
});
