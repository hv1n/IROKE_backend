import { describe, expect, it, vi } from 'vitest';
import type { ClassifierRow } from './classifier.js';
import { cachedClassifiers, type ClassifierStore } from './classifierStore.js';

const row = { id: 'c1' } as unknown as ClassifierRow;

function fakeStore(results: (ClassifierRow[] | Error)[]) {
  const listActive = vi.fn(async () => {
    const r = results.shift();
    if (r instanceof Error) throw r;
    return r ?? [];
  });
  return { store: { listActive, insertFeedback: async () => {} } satisfies ClassifierStore, listActive };
}

describe('cachedClassifiers', () => {
  it('TTL 안에서는 DB를 다시 읽지 않는다', async () => {
    let t = 0;
    const { store, listActive } = fakeStore([[row], [row]]);
    const get = cachedClassifiers(store, 60_000, () => t);
    expect(await get()).toEqual([row]);
    t = 59_000;
    await get();
    expect(listActive).toHaveBeenCalledTimes(1);
    t = 60_000;
    await get();
    expect(listActive).toHaveBeenCalledTimes(2);
  });

  it('캐시가 없을 때 DB 오류: 빈 목록을 retryMs 동안 기억하고 그 뒤에 다시 읽는다', async () => {
    let t = 0;
    const { store, listActive } = fakeStore([new Error('db down'), [row]]);
    const get = cachedClassifiers(store, 60_000, () => t, 10_000);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await get()).toEqual([]);
    t = 9_000;
    expect(await get()).toEqual([]);
    expect(listActive).toHaveBeenCalledTimes(1);
    t = 10_000;
    expect(await get()).toEqual([row]);
    expect(listActive).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  it('캐시가 있을 때 DB 오류: 기존 목록을 유지하고 retryMs 뒤에 다시 읽는다', async () => {
    let t = 0;
    const { store, listActive } = fakeStore([[row], new Error('db down'), []]);
    const get = cachedClassifiers(store, 60_000, () => t, 10_000);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await get();
    t = 60_000;
    expect(await get()).toEqual([row]);
    t = 65_000;
    expect(await get()).toEqual([row]);
    expect(listActive).toHaveBeenCalledTimes(2);
    t = 70_000;
    expect(await get()).toEqual([]);
    expect(listActive).toHaveBeenCalledTimes(3);
    spy.mockRestore();
  });
});
