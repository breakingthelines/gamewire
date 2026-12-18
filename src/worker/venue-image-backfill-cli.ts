/**
 * Run the venue photo backfill (see `venue-image-backfill.ts`).
 *
 *   bun run src/worker/venue-image-backfill-cli.ts [--apply] [--delay-ms=500] [--max-fetches=N] < venue-ids.txt
 *
 * Venue ids come in on stdin, one provider venue id per line. Without `--apply`
 * it only reads the bucket and reports. It uses the worker's own R2 env.
 */

import { config } from './config.js';
import { createMediaObjectStoreFromConfig } from './media-store.js';
import { backfillVenueImages, parseVenueIds } from './venue-image-backfill.js';

const arg = (name: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
};

const apply = process.argv.includes('--apply');
const delayMs = Number(arg('delay-ms') ?? '500');
const maxFetchesArg = arg('max-fetches');
const maxFetches = maxFetchesArg === undefined ? undefined : Number(maxFetchesArg);

if (
  !Number.isFinite(delayMs) ||
  delayMs < 0 ||
  (maxFetches !== undefined && !Number.isFinite(maxFetches))
) {
  console.error('bad --delay-ms or --max-fetches');
  process.exit(2);
}

const store = createMediaObjectStoreFromConfig(config.assetMirror);
if (!store) {
  console.error(
    'R2 is not configured here (R2_BUCKET_CONTENT, R2_ENDPOINT and the R2 keys are needed)'
  );
  process.exit(1);
}

const venueIds = parseVenueIds(await readStdin());
if (venueIds.length === 0) {
  console.error('no venue ids on stdin');
  process.exit(2);
}
console.log(
  `${apply ? 'APPLY' : 'DRY RUN'}: ${venueIds.length} venues, ${delayMs} ms between provider requests` +
    (maxFetches !== undefined ? `, at most ${maxFetches} fetches` : '')
);

const report = await backfillVenueImages({
  store,
  providerId: 'api-football',
  venueIds,
  apply,
  delayMs,
  maxFetches,
  imageFetch: (url) => fetch(url, { signal: AbortSignal.timeout(15_000) }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (line) => console.log(line),
});

console.log(
  JSON.stringify({
    total: report.total,
    present: report.present,
    missing: report.missing,
    written: report.written,
    deferred: report.deferred,
    noPhoto: report.noPhoto.length,
    failed: report.failed.length,
  })
);
if (report.noPhoto.length > 0) console.log(`no photo at the provider: ${report.noPhoto.join(',')}`);
if (report.failed.length > 0) console.log(`failed: ${report.failed.join(',')}`);
