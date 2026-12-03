import { act, renderHook, waitFor } from '@testing-library/react';
import { db, NarratoqoDB } from '@/db/schema';
import { useAudioGeneration } from '@/hooks/useAudioGeneration';
import { getAudioCacheManager, resetAudioCacheManager } from '@/services/audio/AudioCacheManager';
import { segmentText } from '@/services/segmentation';
import { useStore } from '@/stores';

const filter = { provider: 'piper', voiceId: 'fixture' };

function row(projectId, chunkIndex, byte, sizeBytes = 2) {
  const accessedAt = new Date(1000 + chunkIndex);
  return {
    ...filter, id: projectId + '-' + chunkIndex, projectId, chunkIndex,
    blob: new Blob([Uint8Array.of(byte, 255)]), sizeBytes,
    accessedAt, createdAt: accessedAt,
  };
}

async function hex(row) {
  if (!row) return null;
  return Array.from(new Uint8Array(await row.blob.arrayBuffer()),
    byte => byte.toString(16).padStart(2, '0')).join(' ');
}

export async function probe() {
  const manager = getAudioCacheManager();
  const results = {};
  const reads = [];
  // Observe native reads on this page. Each wrapper forwards the original request.
  for (const prototype of [IDBIndex.prototype, IDBObjectStore.prototype]) {
    for (const method of ['get', 'getAll', 'getKey', 'getAllKeys', 'count', 'openCursor', 'openKeyCursor', 'getAllRecords']) {
      const original = prototype[method];
      if (!original) continue;
      prototype[method] = function (...args) {
        const store = this.objectStore ?? this;
        if (store.name === 'audioCache' && store.transaction.mode === 'readonly') reads.push(this.name);
        return original.apply(this, args);
      };
    }
  }
  async function measure(label, operation) {
    const start = reads.length;
    const value = await operation();
    results[label] = { value, reads: reads.slice(start) };
  }
  const get = (project, index, selection = filter) => manager.get(project, index, selection).then(hex);
  const persisted = new NarratoqoDB();
  let hook;
  try {
    await db.audioCache.bulkPut([
      row('a', 0, 0, 30 * 1024 * 1024), row('a', 1, 127, 30 * 1024 * 1024),
      { ...row('b', 0, 128), accessedAt: new Date(2000) },
    ]);
    db.close();
    await db.open();
    await persisted.open();
    await measure('cold', () => get('a', 0));
    useStore.setState({ currentProject: { id: 'a' }, defaultProvider: filter.provider, defaultVoiceId: filter.voiceId });
    const segments = segmentText('One.\n\nTwo.', 'a');
    const initialStatus = {};
    await measure('readiness', async () => {
      hook = renderHook(() => useAudioGeneration(segments, initialStatus));
      await waitFor(() => {
        if (!hook.result.current.segmentAudioStatus[1]) throw new Error('Waiting for prefetch');
      });
      return hook.result.current.segmentAudioStatus;
    });
    await measure('old row after eviction', () => persisted.audioCache.get('a-0').then(hex));
    await measure('warm', () => get('a', 1));
    await measure('known misses', () => Promise.all([2, 3, 2].map(i => get('a', i))));
    await measure('other provider', () => get('a', 0, { ...filter, provider: 'kokoro' }));
    await measure('other voice', () => get('a', 0, { ...filter, voiceId: 'other' }));
    await measure('evicted', () => get('a', 0));
    await measure('playback request', async () => {
      let cached;
      await act(async () => { cached = await hook.result.current.generateSegmentAudio(0); });
      return { bytes: await hex(cached), status: hook.result.current.segmentAudioStatus[0], providerRequests: window.providerRequests };
    });
    await measure('other project', () => get('b', 0));
    await manager.prefetch('b');
    await measure('other project warm', () => get('b', 0));
    await manager.save(row('a', 0, 192));
    await measure('saved over evicted', () => get('a', 0));
    await manager.prefetch('a');
    await measure('saved after prefetch', () => get('a', 0));
    await manager.save(row('a', 0, 0, 30 * 1024 * 1024));
    await measure('evicted before clear', () => get('a', 0));
    await manager.clear('a');
    await measure('cleared rows', () => persisted.audioCache.where('projectId').equals('a').count());
    await measure('cleared old', () => get('a', 0));
    await measure('cleared new', () => get('a', 1));
    await measure('other project after clear', () => get('b', 0));
    const oversize = row('c', 0, 64, 51 * 1024 * 1024);
    // Make c the first eviction so b stays resident.
    oversize.accessedAt = new Date(0);
    await manager.save(oversize);
    await manager.prefetch('c');
    await measure('fully evicted', () => manager.isPrefetched('c'));
    await measure('fully evicted read', () => get('c', 0));
    return results;
  } finally {
    hook?.unmount();
    resetAudioCacheManager();
    persisted.close();
    await db.delete();
  }
}
