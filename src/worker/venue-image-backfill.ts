/**
 * Venue photo backfill: mirror the provider photo of every venue game-service
 * already holds into the content bucket, under the same provider key the live
 * asset mirror writes (`media/provider/stadium/<provider>-<id>.png`).
 *
 * The live mirror only sees a venue when one of its fixtures is fetched, so the
 * 1,450 venues of past games would stay empty until each is next played. This is
 * the one-off that fills them. It is a job someone runs, never something that
 * runs on deploy, and it defaults to a DRY RUN that reads the bucket and writes
 * nothing.
 *
 * Quota: the photo is served by the provider's image CDN, not the JSON API, so
 * it spends no API-Football request quota (the plan is 150k a day, ~11k used).
 * It is still throttled (one request at a time, `delayMs` apart) so a full run
 * is a slow trickle and not a burst on the provider's CDN.
 */

import {
  mirrorObjectKey,
  providerVenueKeyId,
  venueImageSourceUrl,
  type ImageFetch,
  type MediaObjectStore,
} from './asset-mirror.js';

export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export interface VenueBackfillOptions {
  readonly store: MediaObjectStore;
  /** Provider code the ids belong to, e.g. `api-football`. */
  readonly providerId: string;
  /** Provider venue ids (`556`), not the `provider:api-football:venue:556` form. */
  readonly venueIds: readonly string[];
  /** Write to the bucket. Default false: report what would be written. */
  readonly apply: boolean;
  /** Pause after every provider request, in ms. */
  readonly delayMs: number;
  /** Stop after this many provider requests (a slice of the run). Default: no limit. */
  readonly maxFetches?: number;
  readonly imageFetch: ImageFetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
}

export interface VenueBackfillReport {
  readonly total: number;
  /** Already in the bucket, left alone. */
  readonly present: number;
  /** Absent from the bucket. In a dry run these are the ones a real run would fetch. */
  readonly missing: number;
  /** Fetched and written (apply only). */
  readonly written: number;
  /** The provider has no photo for the id (404). */
  readonly noPhoto: readonly string[];
  /** Fetch or write failed for another reason. */
  readonly failed: readonly string[];
  /** Left for a later run because `maxFetches` was reached. */
  readonly deferred: number;
}

/** Parse ids from text: one per line, `#` comments, blanks and non-numeric ids dropped, de-duplicated. */
export const parseVenueIds = (text: string): string[] => {
  const seen = new Set<string>();
  for (const raw of text.split('\n')) {
    const id = raw.split('#', 1)[0]?.trim() ?? '';
    if (/^\d+$/.test(id)) {
      seen.add(id);
    }
  }
  return [...seen];
};

export const backfillVenueImages = async (
  options: VenueBackfillOptions
): Promise<VenueBackfillReport> => {
  const log = options.log ?? (() => {});
  const noPhoto: string[] = [];
  const failed: string[] = [];
  let present = 0;
  let missing = 0;
  let written = 0;
  let deferred = 0;
  let fetches = 0;

  for (const venueId of options.venueIds) {
    const key = mirrorObjectKey('stadium', providerVenueKeyId(options.providerId, venueId), 'png');
    if (await options.store.head(key)) {
      present += 1;
      continue;
    }
    missing += 1;
    if (!options.apply) {
      continue;
    }
    if (options.maxFetches !== undefined && fetches >= options.maxFetches) {
      deferred += 1;
      continue;
    }

    fetches += 1;
    try {
      const response = await options.imageFetch(venueImageSourceUrl(venueId));
      if (response.status === 404) {
        noPhoto.push(venueId);
      } else if (!response.ok) {
        failed.push(venueId);
        log(`venue ${venueId}: provider answered ${response.status}`);
      } else {
        const body = new Uint8Array(await response.arrayBuffer());
        if (body.byteLength === 0) {
          failed.push(venueId);
          log(`venue ${venueId}: empty body`);
        } else {
          await options.store.put(key, body, {
            contentType: 'image/png',
            cacheControl: IMMUTABLE_CACHE_CONTROL,
          });
          written += 1;
        }
      }
    } catch (err) {
      failed.push(venueId);
      log(`venue ${venueId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (fetches % 50 === 0) {
      log(`...${fetches} fetched, ${written} written`);
    }
    await options.sleep(options.delayMs);
  }

  return {
    total: options.venueIds.length,
    present,
    missing,
    written,
    noPhoto,
    failed,
    deferred,
  };
};
