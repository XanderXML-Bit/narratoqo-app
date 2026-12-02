import { expect, vi } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import fixtures from './reader-wav.json';

function mono(samples: Float32Array) {
  return { length: samples.length, duration: samples.length / fixtures.rate,
    sampleRate: fixtures.rate, numberOfChannels: 1, getChannelData: () => samples };
}

export function installAudioBoundary() {
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('AudioContext', class {
    sampleRate = fixtures.rate;
    async decodeAudioData(bytes: ArrayBuffer) { return mono(new Float32Array(bytes)); }
    close() {}
  });
  vi.stubGlobal('OfflineAudioContext', class {
    samples: Float32Array;
    constructor(channels: number, frames: number, rate: number) {
      expect([channels, rate]).toEqual([1, fixtures.rate]);
      this.samples = new Float32Array(frames);
    }
    createBufferSource() {
      const source = { buffer: mono(new Float32Array()), connect() {}, start: (seconds: number) => {
        this.samples.set(source.buffer.getChannelData(), Math.round(seconds * fixtures.rate));
      } };
      return source;
    }
    async startRendering() { return mono(this.samples); }
  });
}

// Read the encoder's PCM16 WAV without using its timing map or decoder.
export async function readWav(blob: Blob) {
  const bytes = await blob.arrayBuffer();
  const view = new DataView(bytes);
  const tag = (i: number) => String.fromCharCode(...new Uint8Array(bytes, i, 4));
  expect(blob.type).toBe('audio/wav');
  expect([tag(0), tag(8), tag(12), tag(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
  expect(view.getUint32(4, true)).toBe(blob.size - 8);
  expect([20, 22, 32, 34].map(i => view.getUint16(i, true))).toEqual([1, 1, 2, 16]);
  const rate = view.getUint32(24, true);
  const size = view.getUint32(40, true);
  expect(size).toBe(blob.size - 44);
  const samples = Array.from({ length: size / 2 }, (_, i) => view.getInt16(44 + 2 * i, true));
  return { bytes: blob.size, rate, seconds: samples.length / rate, samples };
}
