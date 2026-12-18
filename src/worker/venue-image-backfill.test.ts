import { describe, expect, it, vi } from 'vitest';

import type { ImageFetch, MediaObjectStore } from './asset-mirror.js';
import { backfillVenueImages, parseVenueIds } from './venue-image-backfill.js';

const store = (present: string[] = []) => {
  const objects = new Set(present);
  const puts: string[] = [];
  const s: MediaObjectStore = {
    head: async (key) => objects.has(key),
    getText: async () => null,
    put: async (key) => {
      objects.add(key);
      puts.push(key);
    },
  };
  return { s, puts };
};

const reply =
  (status: number): ImageFetch =>
  async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  });

const base = { providerId: 'api-football', delayMs: 250, sleep: vi.fn(async () => {}) };

describe('parseVenueIds', () => {
  it('keeps numeric ids once, drops comments, blanks and junk', () => {
    expect(parseVenueIds('556\n# note\n\n556\nabc\n1393 # Tynecastle\n')).toEqual(['556', '1393']);
  });
});

describe('backfillVenueImages', () => {
  it('writes nothing in a dry run, and fetches nothing', async () => {
    const { s, puts } = store(['media/provider/stadium/api-football-1.png']);
    const imageFetch = vi.fn(reply(200));
    const report = await backfillVenueImages({
      ...base,
      store: s,
      venueIds: ['1', '2', '3'],
      apply: false,
      imageFetch,
    });
    expect(report).toMatchObject({ total: 3, present: 1, missing: 2, written: 0 });
    expect(imageFetch).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
  });

  it('writes the missing ones under the provider key, pausing after each request', async () => {
    const sleep = vi.fn(async () => {});
    const { s, puts } = store(['media/provider/stadium/api-football-1.png']);
    const report = await backfillVenueImages({
      ...base,
      sleep,
      store: s,
      venueIds: ['1', '2', '3'],
      apply: true,
      imageFetch: reply(200),
    });
    expect(puts).toEqual([
      'media/provider/stadium/api-football-2.png',
      'media/provider/stadium/api-football-3.png',
    ]);
    expect(report).toMatchObject({ present: 1, written: 2 });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(250);
  });

  it('records a 404 as no photo and other errors as failed, and keeps going', async () => {
    const { s, puts } = store();
    const responses: Record<string, number> = { '1': 404, '2': 500, '3': 200 };
    const imageFetch: ImageFetch = (url) => reply(responses[url.match(/(\d+)\.png/)![1]!]!)(url);
    const report = await backfillVenueImages({
      ...base,
      store: s,
      venueIds: ['1', '2', '3'],
      apply: true,
      imageFetch,
    });
    expect(report.noPhoto).toEqual(['1']);
    expect(report.failed).toEqual(['2']);
    expect(puts).toEqual(['media/provider/stadium/api-football-3.png']);
  });

  it('stops at maxFetches and counts the rest as deferred', async () => {
    const { s } = store();
    const imageFetch = vi.fn(reply(200));
    const report = await backfillVenueImages({
      ...base,
      store: s,
      venueIds: ['1', '2', '3', '4'],
      apply: true,
      maxFetches: 2,
      imageFetch,
    });
    expect(imageFetch).toHaveBeenCalledTimes(2);
    expect(report).toMatchObject({ written: 2, deferred: 2 });
  });
});
