/**
 * GW-6b provider enrichment datasets: player availability (injuries and
 * sidelined spells), transfers and trophies. GW-6c: team season stats.
 * Team coaches: `/coachs?team=`, the current manager and coach careers.
 * GW-7: `fixture-predictions` (`/predictions?fixture=`, two shots per fixture,
 * storing the pair's meetings from the same response when `head-to-head` is
 * on) and `head-to-head` (`/fixtures/headtohead`, one call per pair a week).
 * GW-8: `venue-detail` (`/venues?id=`, each venue once per 90 days, and
 * `/teams?id=`, each team's own record of its home ground) and coach
 * trophies (`coach-trophies`, inside the trophies run). The pre-match three
 * also run after every discovery sweep (`runPreMatchEnrichment`).
 *
 * They run on the GW-6a endpoint (`POST /workflows/provider-enrichment`) and
 * under the same rules as `player-season-stats`:
 * - Kill switch: a dataset runs only when `GAMEWIRE_ENRICHMENT_DATASETS` names it.
 * - Explicit scope (verdict D15): league-seasons, teams or players come from
 *   the request or from the catalogue, never from a season's end date.
 * - No bulk caching (D9): every provider call bypasses the cache and its rows
 *   go straight to the GS-2 ingest RPC. What is kept in Redis is a small
 *   "done" marker per unit and, for injuries, a digest of the player ids
 *   listed in the last 30 days (the sidelined scope).
 * - Background priority (D5) through the provider-wide limiter, the shared
 *   enrichment minute limiter in front of it, and a per-run call limit.
 *
 * Work is split into units. A unit is one league-season (injuries), one team
 * (transfers, coaches, or a squad plus its players' trophies), one team in one league
 * (team season stats) or a batch of up to 20 player or coach ids (sidelined,
 * trophies). A completed unit writes its
 * marker; a re-run inside the marker window reports it `fresh` and fetches
 * nothing, so a run stopped by the call limit resumes where it stopped.
 * Sidelined batches are cut from a scope that changes between runs, so their
 * markers are kept per player and the batches are cut from the players still due.
 */
import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';

import {
  IngestAvailabilityRequestSchema,
  IngestCoachProfilesRequestSchema,
  IngestHeadToHeadRequestSchema,
  IngestMetadataSchema,
  IngestProviderPredictionsRequestSchema,
  IngestVenuesRequestSchema,
  IngestProviderTeamSeasonStatsRequestSchema,
  IngestTransfersRequestSchema,
  IngestTrophiesRequestSchema,
} from '@breakingthelines/protos/btl/game/v1/game_service_pb';
import {
  AvailabilityReplaceScopeSchema,
  AvailabilitySource,
  type AvailabilityRow,
  type CoachProfileRow,
  type TransferRow,
  type TrophyRow,
} from '@breakingthelines/protos/btl/game/v1/types/provider_data_pb';

import { API_FOOTBALL_PROVIDER_ID } from '../adapters/api-football/index.js';
import {
  PROVIDER_MULTI_ID_MAX,
  apiFootballCoachsTeamPath,
  apiFootballHeadToHeadPath,
  apiFootballPredictionsPath,
  apiFootballVenuePath,
  apiFootballTeamPath,
  apiFootballInjuriesLeaguePath,
  apiFootballSidelinedPath,
  apiFootballSquadPath,
  apiFootballTeamStatisticsPath,
  apiFootballTransfersPath,
  apiFootballTrophiesPath,
  decodeCoachs,
  decodeHeadToHead,
  decodeInjuries,
  decodePrediction,
  decodeVenue,
  decodeTeamVenue,
  orderedTeamPair,
  decodeSidelined,
  decodeSquadPlayerIds,
  decodeTeamSeasonStats,
  decodeTransfers,
  decodeTrophies,
  parseProviderId,
  type InjuriesPlayerSighting,
} from '../adapters/api-football/enrichment-decoders.js';
import type { ProviderCache } from '../worker/cache.js';
import type { ProviderEnrichmentIngestClient } from '../worker/clients/game-service.js';
import type { IngestionWorkload } from '../worker/ingestion.js';
import { teamIdsFromFixtureListEnvelope } from './squad-sweep.js';
import {
  COACH_TROPHIES_SWITCH,
  competitionEnrichmentClass,
  type CompetitionEntry,
  type ProviderEnrichmentDataset,
  type ProviderEnrichmentInput,
  type WorkflowDeps,
  type WorkflowLogEntry,
} from './types.js';

/** The datasets this module runs. */
export type UnitEnrichmentDataset = Exclude<
  ProviderEnrichmentDataset,
  'player-season-stats' | 'coach-photos'
>;

export const UNIT_ENRICHMENT_DATASETS: readonly UnitEnrichmentDataset[] = [
  'injuries-league',
  'player-sidelined',
  'team-transfers',
  'trophies',
  'team-season-stats',
  'team-coaches',
  'fixture-predictions',
  'head-to-head',
  'venue-detail',
];

/**
 * GW-7 and GW-8 pre-match datasets. Besides the endpoint, the worker runs them
 * after every `fixtures-next-7d` discovery sweep, in this order, so the
 * predictions run can store each pair's meetings before the head-to-head run
 * plans its calls.
 */
export const PRE_MATCH_ENRICHMENT_DATASETS = [
  'fixture-predictions',
  'head-to-head',
  'venue-detail',
] as const satisfies readonly UnitEnrichmentDataset[];

export const isUnitEnrichmentDataset = (
  dataset: ProviderEnrichmentDataset
): dataset is UnitEnrichmentDataset =>
  (UNIT_ENRICHMENT_DATASETS as readonly string[]).includes(dataset);

/**
 * Leagues whose current season has `coverage.injuries` (API-Football
 * `/leagues?current=true`, 2026-11-04): 15 of the 40 Mega leagues. The
 * injuries default scope is this set intersected with the catalogue. A
 * league-coverage dataset (spec GW-6) would replace this snapshot; until then
 * a league that gains coverage is added here or named in `leagueIds`.
 */
export const INJURIES_COVERED_LEAGUE_IDS: ReadonlySet<number> = new Set([
  1, 2, 3, 31, 32, 39, 40, 61, 71, 78, 88, 135, 140, 203, 253,
]);

/** Catalogue tiers whose teams make up the transfers, coaches and trophies team scope. */
const TEAM_SCOPE_TIERS: ReadonlySet<CompetitionEntry['tier']> = new Set([
  'domestic-top-five',
  'domestic-league',
]);

/**
 * The coaches scope adds the national teams of the international
 * competitions. A national team's page needs its own `/coachs?team=` list:
 * without it the only evidence is club coaches' careers, whose latest spell
 * there can be years old (England read "vacant since Sept 2016" from
 * Allardyce's career), and game-service answers only for a pulled team.
 */
const COACH_SCOPE_TIERS: ReadonlySet<CompetitionEntry['tier']> = new Set([
  ...TEAM_SCOPE_TIERS,
  'international',
]);

/**
 * Default provider calls per run, sized to one scheduled run of each dataset
 * at the Mega catalogue (see `call-budget.ts`): injuries 15 league-seasons,
 * sidelined about 60 batches, transfers about 415 teams, trophies a quarter
 * of the teams (about 104 squads plus about 160 trophy batches), team season
 * stats every team on a Monday (about 415), coaches every club and national
 * team daily (about 415 plus about 210).
 */
export const DEFAULT_UNIT_MAX_CALLS_PER_RUN: Readonly<Record<UnitEnrichmentDataset, number>> = {
  'injuries-league': 60,
  'player-sidelined': 300,
  'team-transfers': 500,
  trophies: 600,
  'team-season-stats': 500,
  'team-coaches': 700,
  // One shot per fixture inside 48h of kickoff; the busiest 48h holds about
  // 150 catalogue fixtures, which the first run after a deploy all plans.
  'fixture-predictions': 200,
  // One call per team pair a week, and none for a pair the predictions run
  // already stored.
  'head-to-head': 200,
  // New venues and teams, and the 90-day refresh. The first runs after a
  // deploy work through the catalogue's teams (about 700) and venues (about
  // 300) 150 at a time, teams first.
  'venue-detail': 150,
};

/**
 * How long a completed unit counts as fresh. Injuries are pulled every 3h by
 * the K-2 schedule, so 2.5h keeps a retry from repeating a pull without
 * blocking the next scheduled one. The weekly datasets use 6 days. A `full`
 * injuries run (history) keeps its league-seasons for 30 days. Team season
 * stats and team coaches run nightly, so 20h, like the player-season-stats
 * cursor: a retry the same day fetches nothing, the next day's run fetches
 * every team again.
 */
export const UNIT_MARKER_WINDOW_SECONDS: Readonly<
  Record<UnitEnrichmentDataset, { readonly nightly: number; readonly full: number }>
> = {
  'injuries-league': { nightly: 2.5 * 60 * 60, full: 30 * 24 * 60 * 60 },
  'player-sidelined': { nightly: 6 * 24 * 60 * 60, full: 6 * 24 * 60 * 60 },
  'team-transfers': { nightly: 6 * 24 * 60 * 60, full: 6 * 24 * 60 * 60 },
  trophies: { nightly: 6 * 24 * 60 * 60, full: 6 * 24 * 60 * 60 },
  'team-season-stats': { nightly: 20 * 60 * 60, full: 20 * 60 * 60 },
  'team-coaches': { nightly: 20 * 60 * 60, full: 20 * 60 * 60 },
  // A shot's marker outlives the 48h window, so each shot fires once.
  'fixture-predictions': { nightly: 3 * 24 * 60 * 60, full: 3 * 24 * 60 * 60 },
  'head-to-head': { nightly: 7 * 24 * 60 * 60, full: 7 * 24 * 60 * 60 },
  'venue-detail': { nightly: 90 * 24 * 60 * 60, full: 90 * 24 * 60 * 60 },
};

/** A team pair's stored meetings count as fresh for 7 days (the head-to-head marker window). */
export const HEAD_TO_HEAD_WINDOW_SECONDS = 7 * 24 * 60 * 60;
/** Predictions and head-to-head cover fixtures kicking off within 48h. */
export const PRE_MATCH_WINDOW_MS = 48 * 60 * 60 * 1_000;
/**
 * Inside 3h of kickoff a fixture gets its second (and last) prediction call:
 * the "TTL 3h" refresh, as two explicit shots (verdict D17) instead of a
 * fetch on every expiry.
 */
export const PREDICTION_FINAL_SHOT_MS = 3 * 60 * 60 * 1_000;
/** Provider statuses of a fixture that has not kicked off and is not called off. */
const PRE_MATCH_STATUSES: ReadonlySet<string> = new Set(['NS', 'TBD']);
/** The team-coaches run's list of a team's coach ids, read by coach trophies and coach-photos. */
const TEAM_COACHS_DIGEST_TTL_SECONDS = 8 * 24 * 60 * 60;

export const teamCoachsDigestKey = (teamId: string): string =>
  `enrich:team-coaches:coachs:${teamId}`;

/** Coach ids from a team's last `/coachs?team=` pull. */
export interface TeamCoachsDigest {
  readonly coachIds: readonly string[];
}

/** Players listed in an injuries pull this recently are in the sidelined scope. */
export const SIDELINED_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1_000;
/** The injuries player digest outlives the lookback by a day. */
const INJURY_DIGEST_TTL_SECONDS = 31 * 24 * 60 * 60;
/** Trophies partitions: every team comes round once every four weeks. */
export const TROPHIES_PARTITIONS = 4;

/** Rows per ingest call (GS-2 rejects larger batches). */
export const UNIT_INGEST_BATCH_SIZE = 500;
/**
 * Trophies per `IngestTrophies` call, summed over every row of the request.
 * game-service rejects a request whose nested trophies exceed
 * `MaxProviderIngestRows` (500) with InvalidArgument.
 */
export const MAX_TROPHIES_PER_INGEST = 500;

const DAY_MS = 24 * 60 * 60 * 1_000;

export const unitMarkerKey = (dataset: UnitEnrichmentDataset, unit: string): string =>
  `enrich:${dataset}:done:${unit}`;

/** Small digest written by each injuries pull: provider player id to latest kickoff (ms). */
export interface InjuryPlayerDigest {
  readonly players: Readonly<Record<string, number>>;
}

export const injuryDigestKey = (leagueId: number, season: number): string =>
  `enrich:injuries-league:players:${leagueId}:${season}`;

/** The marker a completed unit leaves. */
export interface UnitMarker {
  readonly completedAtMs: number;
}

/** The ingest method each dataset writes through. */
export const UNIT_DATASET_NEEDS: Readonly<Record<UnitEnrichmentDataset, UnitPlan['needs']>> = {
  'injuries-league': 'ingestAvailability',
  'player-sidelined': 'ingestAvailability',
  'team-transfers': 'ingestTransfers',
  trophies: 'ingestTrophies',
  'team-season-stats': 'ingestProviderTeamSeasonStats',
  'team-coaches': 'ingestCoachProfiles',
  'fixture-predictions': 'ingestProviderPredictions',
  'head-to-head': 'ingestHeadToHead',
  'venue-detail': 'ingestVenues',
};

/** What a provider call gave back to a unit. */
export type UnitFetch =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly stopped: true }
  | { readonly ok: false; readonly stopped: false; readonly message: string };

export interface UnitContext {
  /** One provider call at background priority with the cache bypassed. */
  readonly fetch: (args: {
    readonly workload: IngestionWorkload;
    readonly resourceId: string;
    readonly path: string;
  }) => Promise<UnitFetch>;
  readonly ingest: ProviderEnrichmentIngestClient;
  readonly cache: ProviderCache;
  /**
   * State that must outlive the pod: the workflow state store (Redis in
   * production), else `cache`. Holds the team coach lists, which coach
   * trophies and `coach-photos` read on later runs.
   */
  readonly state?: ProviderCache;
  readonly clockMs: () => number;
  readonly nowMs: number;
  readonly log: (entry: Omit<WorkflowLogEntry, 'workflow'>) => void;
}

export interface UnitOutcome {
  /**
   * - `complete`: every call of the unit succeeded and its rows were written.
   * - `partial`: the run stopped (limit, quota, minute limiter) inside the unit.
   * - `failed`: a call or an ingest failed; the unit is retried next run.
   */
  readonly status: 'complete' | 'partial' | 'failed';
  /** Provider calls the unit made. */
  readonly calls: number;
  /** Provider calls the unit needed, as far as it got. */
  readonly callsPlanned: number;
  readonly rowsIngested: number;
  readonly rowsDropped: number;
  readonly errors: readonly string[];
}

export interface EnrichmentUnit {
  /** Stable name, used for the marker and the in-flight guard. */
  readonly key: string;
  /**
   * Marker names written on completion in place of `key`'s, one per member
   * (sidelined: one per player), so the next plan can leave them out however
   * it cuts its batches.
   */
  readonly memberKeys?: readonly string[];
  readonly leagueId: number;
  readonly season: number;
  readonly run: (ctx: UnitContext) => Promise<UnitOutcome>;
}

/** A league whose teams are missing from the team scope this run. */
export interface ScopeGap {
  readonly leagueId: number;
  readonly season: number;
  readonly reason: string;
}

export interface UnitPlan {
  readonly units: readonly EnrichmentUnit[];
  /** Why there is nothing to do, when `units` is empty. */
  readonly emptyReason?: string;
  /** Ingest method the dataset needs. */
  readonly needs:
    | 'ingestAvailability'
    | 'ingestTransfers'
    | 'ingestTrophies'
    | 'ingestProviderTeamSeasonStats'
    | 'ingestCoachProfiles'
    | 'ingestProviderPredictions'
    | 'ingestHeadToHead'
    | 'ingestVenues';
  /** Team scope: leagues whose fixture list could not be read or fetched. */
  readonly gaps?: readonly ScopeGap[];
  /** Sidelined: players left out because their marker is still fresh. */
  readonly freshMembers?: number;
}

/**
 * Fetch one league's `/fixtures?league&season` list through the loop's normal
 * cached path, under the same key discovery writes (no new cache entry).
 */
export type FixtureListLoader = (entry: CompetitionEntry) => Promise<UnitFetch>;

/**
 * Fetch a named league-season's `/fixtures?league&season` list outside the
 * ingest bridge (`provider-fixture-results`, cache bypassed), so reading a
 * past season's teams mints no games. One call each time.
 */
export type SeasonFixtureListLoader = (leagueId: number, season: number) => Promise<UnitFetch>;

export interface PlanOptions {
  /** Absent on a dry run: a missing fixture list is then reported, not fetched. */
  readonly loadFixtureList?: FixtureListLoader;
  /** `team-season-stats` `full` with `seasons`. Absent on a dry run. */
  readonly loadSeasonFixtureList?: SeasonFixtureListLoader;
}

/**
 * Build the units for a dataset from the catalogue, the cached fixture lists
 * (team scope), the injuries digest and per-player markers (sidelined scope).
 * The only provider call is `loadFixtureList` for a league whose list is not
 * cached.
 */
export const planUnitDataset = async (
  dataset: UnitEnrichmentDataset,
  input: ProviderEnrichmentInput,
  deps: WorkflowDeps,
  nowMs: number,
  options: PlanOptions = {}
): Promise<UnitPlan> => {
  switch (dataset) {
    case 'injuries-league':
      return planInjuries(input, deps.competitions);
    case 'player-sidelined':
      return planSidelined(input, deps, nowMs);
    case 'team-transfers':
      return planTransfers(input, deps, options);
    case 'trophies':
      return planTrophies(input, deps, nowMs, options);
    case 'team-season-stats':
      return planTeamSeasonStats(input, deps, nowMs, options);
    case 'team-coaches':
      return planCoaches(input, deps, options);
    case 'fixture-predictions':
      return planPredictions(input, deps, nowMs, options);
    case 'head-to-head':
      return planHeadToHead(input, deps, nowMs, options);
    case 'venue-detail':
      return planVenues(input, deps, options);
  }
};

// ── scope ─────────────────────────────────────────────────────────────────

interface LeagueSeason {
  readonly leagueId: number;
  readonly season: number;
}

/**
 * Injuries league-seasons. `full` takes `leagueIds` x `seasons` as given.
 * `nightly` covers `leagueIds` (default: catalogue leagues with injuries
 * coverage) at `seasons` (default: each league's catalogue season).
 *
 * Named leagues must be in the catalogue unless `allowUncatalogued` is set:
 * rows for a league identity does not know yet would bind under a sentinel.
 */
export const resolveInjuriesTargets = (
  input: Pick<ProviderEnrichmentInput, 'mode' | 'leagueIds' | 'seasons' | 'allowUncatalogued'>,
  competitions: readonly CompetitionEntry[]
): readonly LeagueSeason[] => {
  const catalogued = new Set(competitions.map((entry) => entry.apiFootballLeagueId));
  const leagueIds = uniquePositiveInts(input.leagueIds ?? []).filter(
    (id) => input.allowUncatalogued === true || catalogued.has(id)
  );
  const seasons = uniquePositiveInts(input.seasons ?? []).sort((a, b) => b - a);
  if (input.mode === 'full') {
    return seasons.flatMap((season) => leagueIds.map((leagueId) => ({ leagueId, season })));
  }
  const catalogue = new Map(competitions.map((entry) => [entry.apiFootballLeagueId, entry]));
  const leagues =
    (input.leagueIds?.length ?? 0) > 0
      ? leagueIds
      : competitions
          .map((entry) => entry.apiFootballLeagueId)
          .filter((id) => INJURIES_COVERED_LEAGUE_IDS.has(id));
  const targets: LeagueSeason[] = [];
  for (const leagueId of uniquePositiveInts(leagues)) {
    if (seasons.length > 0) {
      targets.push(...seasons.map((season) => ({ leagueId, season })));
      continue;
    }
    const entry = catalogue.get(leagueId);
    if (entry) {
      targets.push({ leagueId, season: entry.season });
    }
  }
  return targets;
};

export interface TeamScope {
  readonly teamIds: readonly string[];
  readonly gaps: readonly ScopeGap[];
}

/**
 * Team scope for transfers, coaches and trophies: `teamIds` when given, else every
 * team in the fixture lists of the catalogue's domestic leagues (or of
 * `leagueIds`, catalogue leagues only). A list is read from the key the live
 * loop's discovery writes (`fixtures-next-7d`, 6h). That entry is missing for
 * about an hour in every seven, and for a league whose discovery fetch
 * failed, so a missing list is fetched through `loadFixtureList` under the
 * same key. A league still without teams is returned as a gap. Sorted
 * numerically.
 */
export const resolveTeamScope = async (
  input: Pick<ProviderEnrichmentInput, 'teamIds' | 'leagueIds'>,
  deps: WorkflowDeps,
  loadFixtureList?: FixtureListLoader,
  scope: 'domestic' | 'coaches' | 'enriched' = 'domestic'
): Promise<TeamScope> => {
  if (input.teamIds && input.teamIds.length > 0) {
    return { teamIds: sortIds(input.teamIds), gaps: [] };
  }
  const { lists, gaps } = await readLeagueFixtureLists(input, deps, loadFixtureList, scope);
  const seen = new Set<string>();
  for (const { teams } of lists) {
    for (const id of teams) {
      seen.add(id);
    }
  }
  return { teamIds: sortIds([...seen]), gaps };
};

/** One catalogue league's fixture list and the teams in it. */
export interface LeagueFixtureList {
  readonly entry: CompetitionEntry;
  readonly list: unknown;
  readonly teams: readonly string[];
}

/**
 * The fixture lists of the catalogue's domestic leagues (or of `leagueIds`,
 * catalogue leagues only), read as {@link resolveTeamScope} describes. A
 * league with no list, or a list with no teams, is returned as a gap.
 */
export const readLeagueFixtureLists = async (
  input: Pick<ProviderEnrichmentInput, 'leagueIds'>,
  deps: WorkflowDeps,
  loadFixtureList?: FixtureListLoader,
  scope: 'domestic' | 'coaches' | 'enriched' = 'domestic'
): Promise<{
  readonly lists: readonly LeagueFixtureList[];
  readonly gaps: readonly ScopeGap[];
}> => {
  const leagueFilter = new Set(uniquePositiveInts(input.leagueIds ?? []));
  // `enriched` (the pre-match datasets) is every catalogue competition whose
  // enrichment class is not `none`; `domestic` is the team scope's tiers;
  // `coaches` adds the international tier (class not `none`).
  const entries = deps.competitions.filter((entry) =>
    scope === 'enriched'
      ? competitionEnrichmentClass(entry) !== 'none' &&
        (leagueFilter.size === 0 || leagueFilter.has(entry.apiFootballLeagueId))
      : leagueFilter.size > 0
        ? leagueFilter.has(entry.apiFootballLeagueId)
        : scope === 'coaches'
          ? COACH_SCOPE_TIERS.has(entry.tier) && competitionEnrichmentClass(entry) !== 'none'
          : TEAM_SCOPE_TIERS.has(entry.tier)
  );
  const lists: LeagueFixtureList[] = [];
  const gaps: ScopeGap[] = [];
  for (const entry of entries) {
    const gap = (reason: string) =>
      gaps.push({ leagueId: entry.apiFootballLeagueId, season: entry.season, reason });
    const key = deps.ingestion.cacheKeyFor('fixtures-next-7d', fixtureListResourceId(entry));
    let list = await deps.ingestion.cache.get<unknown>(key);
    if (list === undefined) {
      if (!loadFixtureList) {
        gap('fixture list not cached; a run fetches it');
        continue;
      }
      const fetched = await loadFixtureList(entry);
      if (!fetched.ok) {
        gap(fetched.stopped ? 'fixture list not fetched: run stopped' : fetched.message);
        continue;
      }
      list = fetched.data;
    }
    const teams = teamIdsFromFixtureListEnvelope(list);
    if (teams.length === 0) {
      gap('fixture list has no teams');
      continue;
    }
    lists.push({ entry, list, teams });
  }
  return { lists, gaps };
};

/** The resource id the live loop's discovery caches a league's fixture list under. */
export const fixtureListResourceId = (entry: CompetitionEntry): string =>
  `league-${entry.apiFootballLeagueId}-season-${entry.season}`;

/**
 * A continuous week counter: whole weeks since the Monday before the epoch
 * (1970-01-01 was a Thursday), so it steps every Monday 00:00 UTC and never
 * repeats a value across a year end, unlike an ISO week number (2026 has 53).
 */
export const trophiesWeek = (ms: number): number => Math.floor((Math.floor(ms / DAY_MS) + 3) / 7);

/** The trophies partition for a run: the request's, else the week counter mod 4. */
export const trophiesPartition = (partition: number | undefined, nowMs: number): number =>
  partition !== undefined ? partition : trophiesWeek(nowMs) % TROPHIES_PARTITIONS;

/**
 * The partition a team belongs to, from its provider id, so membership does
 * not move when the team list changes (a cold league, promotion).
 */
export const teamTrophiesPartition = (teamId: string): number =>
  Number(teamId) % TROPHIES_PARTITIONS;

/** Players listed in the injuries digests within the lookback, sorted. */
export const sidelinedScopeFromDigests = async (
  cache: ProviderCache,
  targets: readonly LeagueSeason[],
  nowMs: number
): Promise<readonly string[]> => {
  const since = nowMs - SIDELINED_LOOKBACK_MS;
  const ids = new Set<string>();
  for (const target of targets) {
    const digest = await cache.get<InjuryPlayerDigest>(
      injuryDigestKey(target.leagueId, target.season)
    );
    for (const [id, lastMs] of Object.entries(digest?.players ?? {})) {
      if (typeof lastMs === 'number' && lastMs >= since) {
        ids.add(id);
      }
    }
  }
  return sortIds([...ids]);
};

/** Merge one pull's sightings into the stored digest, dropping players past the lookback. */
export const mergeInjuryDigest = (
  previous: InjuryPlayerDigest | undefined,
  sightings: readonly InjuriesPlayerSighting[],
  nowMs: number
): InjuryPlayerDigest => {
  const since = nowMs - SIDELINED_LOOKBACK_MS;
  const players: Record<string, number> = {};
  const put = (id: string, ms: number) => {
    if (ms >= since && (players[id] === undefined || players[id] < ms)) {
      players[id] = ms;
    }
  };
  for (const [id, ms] of Object.entries(previous?.players ?? {})) {
    if (typeof ms === 'number') {
      put(id, ms);
    }
  }
  for (const sighting of sightings) {
    put(sighting.providerPlayerId, sighting.fixtureAtMs);
  }
  return { players };
};

/** A team's final whistle counts for the nightly team season stats scope this long. */
export const TEAM_SEASON_STATS_RECENT_MS = 36 * 60 * 60 * 1_000;
/**
 * A fixture whose kickoff is this far back is treated as played even when the
 * cached list (up to 6h old) still shows it not started or in play.
 */
const ASSUME_PLAYED_AFTER_KICKOFF_MS = 2 * 60 * 60 * 1_000;
/** Provider statuses of a finished fixture. */
const FINISHED_STATUSES: ReadonlySet<string> = new Set(['FT', 'AET', 'PEN', 'AWD', 'WO']);
/** Provider statuses of a fixture that was not played (or not finished) at its kickoff. */
const NOT_PLAYED_STATUSES: ReadonlySet<string> = new Set([
  'TBD',
  'PST',
  'CANC',
  'ABD',
  'SUSP',
  'INT',
]);

/**
 * Teams with a final whistle in the last 36 hours, read from a cached
 * `/fixtures?league&season` list (no provider call): a fixture whose kickoff
 * is in the window and whose status is finished, or which kicked off more
 * than two hours ago and is not postponed, cancelled, abandoned or suspended
 * (the list can be six hours old). Sorted numerically.
 */
export const teamsWithRecentFinalWhistle = (
  list: unknown,
  nowMs: number,
  windowMs: number = TEAM_SEASON_STATS_RECENT_MS
): readonly string[] => {
  if (!isPlainRecord(list) || !Array.isArray(list.response)) {
    return [];
  }
  const teams = new Set<string>();
  for (const item of list.response) {
    if (!isPlainRecord(item) || !isPlainRecord(item.fixture)) {
      continue;
    }
    const fixture = item.fixture;
    const kickoffMs = fixtureKickoffMsOf(fixture);
    if (kickoffMs === undefined || kickoffMs > nowMs || kickoffMs < nowMs - windowMs) {
      continue;
    }
    const status = isPlainRecord(fixture.status)
      ? String(fixture.status.short ?? '')
          .trim()
          .toUpperCase()
      : '';
    const played =
      FINISHED_STATUSES.has(status) ||
      (!NOT_PLAYED_STATUSES.has(status) && kickoffMs <= nowMs - ASSUME_PLAYED_AFTER_KICKOFF_MS);
    if (!played) {
      continue;
    }
    for (const id of teamIdsFromFixtureListEnvelope({ response: [item] })) {
      teams.add(id);
    }
  }
  return sortIds([...teams]);
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fixtureKickoffMsOf = (fixture: Record<string, unknown>): number | undefined => {
  const seconds = typeof fixture.timestamp === 'number' ? fixture.timestamp : Number.NaN;
  if (Number.isFinite(seconds) && seconds > 0) {
    return seconds * 1_000;
  }
  const parsed = typeof fixture.date === 'string' ? Date.parse(fixture.date) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
};

/**
 * Whether a team season stats run covers every team in scope: `full`, or a
 * `nightly` run on a Monday (UTC), the spec's "full on Monday" for the K-2
 * `auto` body. Other nights cover the teams with a final whistle in 36h.
 */
export const teamSeasonStatsCoversAll = (
  mode: ProviderEnrichmentInput['mode'],
  nowMs: number
): boolean => mode === 'full' || new Date(nowMs).getUTCDay() === 1;

// ── plans ─────────────────────────────────────────────────────────────────

const planInjuries = (
  input: ProviderEnrichmentInput,
  competitions: readonly CompetitionEntry[]
): UnitPlan => {
  const targets = resolveInjuriesTargets(input, competitions);
  const catalogued = new Set(competitions.map((entry) => entry.apiFootballLeagueId));
  const refused = uniquePositiveInts(input.leagueIds ?? []).filter(
    (id) => input.allowUncatalogued !== true && !catalogued.has(id)
  );
  return {
    needs: 'ingestAvailability',
    units: targets.map((target) => injuriesUnit(target)),
    gaps: refused.map((leagueId) => ({
      leagueId,
      season: 0,
      reason: 'league not in the catalogue; pass allowUncatalogued to fetch it',
    })),
    emptyReason: 'no league-seasons with injuries coverage',
  };
};

const planSidelined = async (
  input: ProviderEnrichmentInput,
  deps: WorkflowDeps,
  nowMs: number
): Promise<UnitPlan> => {
  const playerIds =
    input.playerIds && input.playerIds.length > 0
      ? sortIds(input.playerIds)
      : await sidelinedScopeFromDigests(
          deps.stateStore ?? deps.ingestion.cache,
          resolveInjuriesTargets({ ...input, mode: 'nightly' }, deps.competitions),
          nowMs
        );
  const windowMs = UNIT_MARKER_WINDOW_SECONDS['player-sidelined'][input.mode] * 1_000;
  const due: string[] = [];
  let fresh = 0;
  for (const ids of chunk(playerIds, MARKER_READ_CONCURRENCY)) {
    const markers = input.reset
      ? ids.map(() => undefined)
      : await Promise.all(
          ids.map((id) =>
            (deps.stateStore ?? deps.ingestion.cache).get<UnitMarker>(
              unitMarkerKey('player-sidelined', sidelinedMemberKey(id))
            )
          )
        );
    ids.forEach((id, index) => {
      const marker = markers[index];
      if (marker && nowMs - marker.completedAtMs <= windowMs) {
        fresh += 1;
      } else {
        due.push(id);
      }
    });
  }
  return {
    needs: 'ingestAvailability',
    units: chunk(due, PROVIDER_MULTI_ID_MAX).map((ids) => sidelinedUnit(ids)),
    freshMembers: fresh,
    emptyReason:
      fresh > 0
        ? `all ${fresh} players in scope are fresh`
        : 'no players listed by injuries-league in the last 30 days; run injuries-league or pass playerIds',
  };
};

const planTransfers = async (
  input: ProviderEnrichmentInput,
  deps: WorkflowDeps,
  options: PlanOptions
): Promise<UnitPlan> => {
  const scope = await resolveTeamScope(input, deps, options.loadFixtureList);
  return {
    needs: 'ingestTransfers',
    units: scope.teamIds.map((teamId) => transfersUnit(teamId)),
    gaps: scope.gaps,
    emptyReason: 'no teams in the catalogue fixture lists; pass teamIds',
  };
};

const planCoaches = async (
  input: ProviderEnrichmentInput,
  deps: WorkflowDeps,
  options: PlanOptions
): Promise<UnitPlan> => {
  const scope = await resolveTeamScope(input, deps, options.loadFixtureList, 'coaches');
  return {
    needs: 'ingestCoachProfiles',
    units: scope.teamIds.map((teamId) => coachesUnit(teamId)),
    gaps: scope.gaps,
    emptyReason: 'no teams in the catalogue fixture lists; pass teamIds',
  };
};

const planTrophies = async (
  input: ProviderEnrichmentInput,
  deps: WorkflowDeps,
  nowMs: number,
  options: PlanOptions
): Promise<UnitPlan> => {
  const units: EnrichmentUnit[] = [];
  const explicitPlayers = sortIds(input.playerIds ?? []);
  const explicitCoaches = sortIds(input.coachIds ?? []);
  for (const ids of chunk(explicitPlayers, PROVIDER_MULTI_ID_MAX)) {
    units.push(trophiesUnit('player', ids));
  }
  for (const ids of chunk(explicitCoaches, PROVIDER_MULTI_ID_MAX)) {
    units.push(trophiesUnit('coach', ids));
  }
  if (explicitPlayers.length > 0 || explicitCoaches.length > 0) {
    return { needs: 'ingestTrophies', units };
  }
  const scope = await resolveTeamScope(input, deps, options.loadFixtureList);
  const partition = trophiesPartition(input.partition, nowMs);
  const selected =
    input.teamIds && input.teamIds.length > 0
      ? scope.teamIds
      : scope.teamIds.filter((teamId) => teamTrophiesPartition(teamId) === partition);
  const withCoaches = (deps.enrichment?.enabledDatasets ?? []).includes(COACH_TROPHIES_SWITCH);
  units.push(...selected.map((teamId) => squadTrophiesUnit(teamId, withCoaches)));
  let gaps = scope.gaps;
  if (withCoaches && !(input.teamIds && input.teamIds.length > 0)) {
    // National teams are in the coaches scope only. Their coaches get a
    // profile from team-coaches, so they get trophies too, in the same
    // partition by team id; their squads are club players, already covered.
    const domestic = new Set(scope.teamIds);
    const coaches = await resolveTeamScope(input, deps, options.loadFixtureList, 'coaches');
    for (const teamId of coaches.teamIds) {
      if (!domestic.has(teamId) && teamTrophiesPartition(teamId) === partition) {
        units.push(teamCoachTrophiesUnit(teamId));
      }
    }
    const seen = new Set(gaps.map((gap) => gap.leagueId));
    gaps = [...gaps, ...coaches.gaps.filter((gap) => !seen.has(gap.leagueId))];
  }
  return {
    needs: 'ingestTrophies',
    units,
    gaps,
    emptyReason: `no teams in partition ${partition} of the catalogue fixture lists; pass teamIds or playerIds`,
  };
};

/**
 * `team-season-stats` `full` with `seasons`: the domestic catalogue leagues
 * (or `leagueIds`, catalogue leagues only) at each named season, each list
 * read through {@link SeasonFixtureListLoader} (one uncached call, outside the
 * ingest bridge). Each returned entry carries the named season, so its units
 * pull `/teams/statistics?league&season&team` for that season.
 */
const readNamedSeasonFixtureLists = async (
  input: Pick<ProviderEnrichmentInput, 'leagueIds'>,
  deps: WorkflowDeps,
  seasons: readonly number[],
  loadSeasonFixtureList?: SeasonFixtureListLoader
): Promise<{
  readonly lists: readonly LeagueFixtureList[];
  readonly gaps: readonly ScopeGap[];
}> => {
  const leagueFilter = new Set(uniquePositiveInts(input.leagueIds ?? []));
  const entries = deps.competitions.filter((entry) =>
    leagueFilter.size > 0
      ? leagueFilter.has(entry.apiFootballLeagueId)
      : TEAM_SCOPE_TIERS.has(entry.tier)
  );
  const lists: LeagueFixtureList[] = [];
  const gaps: ScopeGap[] = [];
  for (const season of [...seasons].sort((a, b) => b - a)) {
    for (const catalogueEntry of entries) {
      const leagueId = catalogueEntry.apiFootballLeagueId;
      const gap = (reason: string) => gaps.push({ leagueId, season, reason });
      if (!loadSeasonFixtureList) {
        gap('fixture list of a named season is fetched by a run, not a dry run');
        continue;
      }
      const fetched = await loadSeasonFixtureList(leagueId, season);
      if (!fetched.ok) {
        gap(fetched.stopped ? 'fixture list not fetched: run stopped' : fetched.message);
        continue;
      }
      const teams = teamIdsFromFixtureListEnvelope(fetched.data);
      if (teams.length === 0) {
        gap('fixture list has no teams');
        continue;
      }
      lists.push({ entry: { ...catalogueEntry, season }, list: fetched.data, teams });
    }
  }
  return { lists, gaps };
};

const planTeamSeasonStats = async (
  input: ProviderEnrichmentInput,
  deps: WorkflowDeps,
  nowMs: number,
  options: PlanOptions
): Promise<UnitPlan> => {
  const catalogued = new Set(deps.competitions.map((entry) => entry.apiFootballLeagueId));
  const refused = uniquePositiveInts(input.leagueIds ?? []).filter((id) => !catalogued.has(id));
  const named = input.mode === 'full' ? uniquePositiveInts(input.seasons ?? []) : [];
  const { lists, gaps } =
    named.length > 0
      ? await readNamedSeasonFixtureLists(input, deps, named, options.loadSeasonFixtureList)
      : await readLeagueFixtureLists(input, deps, options.loadFixtureList);
  const namedTeams = new Set(sortIds(input.teamIds ?? []));
  const all = namedTeams.size > 0 || teamSeasonStatsCoversAll(input.mode, nowMs);
  const units: EnrichmentUnit[] = [];
  for (const { entry, list, teams } of lists) {
    const selected = all ? sortIds(teams) : teamsWithRecentFinalWhistle(list, nowMs);
    for (const teamId of selected) {
      if (namedTeams.size === 0 || namedTeams.has(teamId)) {
        units.push(teamSeasonStatsUnit(entry.apiFootballLeagueId, entry.season, teamId));
      }
    }
  }
  return {
    needs: 'ingestProviderTeamSeasonStats',
    units,
    gaps: [
      ...refused.map((leagueId) => ({
        leagueId,
        season: 0,
        reason: 'league not in the catalogue; its teams are not known',
      })),
      ...gaps,
    ],
    emptyReason: all
      ? 'no teams in the catalogue fixture lists'
      : 'no team in the catalogue fixture lists has a final whistle in the last 36 hours',
  };
};

// ── units ─────────────────────────────────────────────────────────────────

const injuriesUnit = (target: LeagueSeason): EnrichmentUnit => ({
  key: `league-${target.leagueId}-season-${target.season}`,
  leagueId: target.leagueId,
  season: target.season,
  run: async (ctx) => {
    const path = apiFootballInjuriesLeaguePath(target.leagueId, target.season);
    // Taken before the provider call: game-service deletes rows in scope that
    // were last written before this instant (less its clock slack).
    const syncStartedAtMs = ctx.clockMs();
    const result = await ctx.fetch({
      workload: 'injuries-league',
      resourceId: `injuries-${target.leagueId}-${target.season}`,
      path,
    });
    if (!result.ok) {
      return fetchFailure(result, 1);
    }
    const fetchedAtMs = ctx.clockMs();
    const decoded = decodeInjuries(result.data, { ...target, fetchedAtMs });
    if (decoded.providerErrors !== undefined && decoded.rows.length === 0) {
      return failed(1, 1, `provider errors ${decoded.providerErrors}`, decoded.dropped);
    }
    const ingest = ctx.ingest.ingestAvailability!;
    const rows = decoded.rows;
    const resource = `injuries-${target.leagueId}-${target.season}`;
    // A pull the provider flagged with errors upserts what it has but never
    // finalises: without final_batch game-service deletes nothing.
    const replace = decoded.providerErrors === undefined;
    let accepted = 0;
    try {
      for (const [index, batch] of chunk(rows, UNIT_INGEST_BATCH_SIZE).entries()) {
        const start = index * UNIT_INGEST_BATCH_SIZE;
        const response = await ingest(
          create(IngestAvailabilityRequestSchema, {
            metadata: metadata('injuries-league', resource, path, fetchedAtMs, start),
            rows: batch as AvailabilityRow[],
            ...(replace
              ? {
                  replaceScope: create(AvailabilityReplaceScopeSchema, {
                    providerCompetitionId: String(target.leagueId),
                    seasonYear: target.season,
                    source: AvailabilitySource.INJURIES,
                  }),
                  syncId: `injuries-league:${target.leagueId}:${target.season}:${syncStartedAtMs}`,
                  syncStartedAt: timestampFromMs(syncStartedAtMs),
                  finalBatch: start + UNIT_INGEST_BATCH_SIZE >= rows.length,
                }
              : {}),
          })
        );
        accepted += response.acceptedCount;
      }
    } catch (error) {
      return failed(1, 1, `ingest failed: ${errorMessage(error)}`, decoded.dropped, accepted);
    }
    if (rows.length === 0) {
      // An empty list is not proof that nobody is out (the provider answers
      // some failures that way), so nothing is sent and nothing is deleted.
      ctx.log({
        event: 'provider_enrichment.empty_response',
        leagueId: target.leagueId,
        season: target.season,
        reason: 'no injury rows; stored rows kept',
      });
    }
    const digestKey = injuryDigestKey(target.leagueId, target.season);
    const digest = mergeInjuryDigest(
      await ctx.cache.get<InjuryPlayerDigest>(digestKey),
      decoded.sightings,
      ctx.nowMs
    );
    await ctx.cache.set(digestKey, digest, INJURY_DIGEST_TTL_SECONDS);
    if (!replace) {
      return failed(1, 1, `provider errors ${decoded.providerErrors}`, decoded.dropped, accepted);
    }
    return complete(1, 1, accepted, decoded.dropped);
  },
});

/** Sidelined markers are kept per player. */
export const sidelinedMemberKey = (playerId: string): string => `player-${playerId}`;

/** Marker reads in flight at once while planning the sidelined scope. */
const MARKER_READ_CONCURRENCY = 100;

const sidelinedUnit = (playerIds: readonly string[]): EnrichmentUnit => ({
  key: `players-${playerIds.join('-')}`,
  memberKeys: playerIds.map(sidelinedMemberKey),
  leagueId: 0,
  season: 0,
  run: async (ctx) => {
    const path = apiFootballSidelinedPath(playerIds);
    const result = await ctx.fetch({
      workload: 'player-sidelined',
      resourceId: playerIds.join('-'),
      path,
    });
    if (!result.ok) {
      return fetchFailure(result, 1);
    }
    const fetchedAtMs = ctx.clockMs();
    const decoded = decodeSidelined(result.data, { fetchedAtMs });
    if (decoded.providerErrors !== undefined && decoded.entries === 0) {
      return failed(1, 1, `provider errors ${decoded.providerErrors}`, decoded.dropped);
    }
    try {
      const accepted = await ingestInBatches(decoded.rows, async (batch, start) =>
        ctx.ingest.ingestAvailability!(
          create(IngestAvailabilityRequestSchema, {
            metadata: metadata(
              'player-sidelined',
              `sidelined-${playerIds[0]}-${playerIds.length}`,
              path,
              fetchedAtMs,
              start
            ),
            rows: batch,
          })
        )
      );
      return complete(1, 1, accepted, decoded.dropped);
    } catch (error) {
      return failed(1, 1, `ingest failed: ${errorMessage(error)}`, decoded.dropped);
    }
  },
});

const transfersUnit = (teamId: string): EnrichmentUnit => ({
  key: `team-${teamId}`,
  leagueId: 0,
  season: 0,
  run: async (ctx) => {
    const path = apiFootballTransfersPath(teamId);
    const result = await ctx.fetch({ workload: 'team-transfers', resourceId: teamId, path });
    if (!result.ok) {
      return fetchFailure(result, 1);
    }
    const fetchedAtMs = ctx.clockMs();
    const decoded = decodeTransfers(result.data, { fetchedAtMs });
    if (decoded.providerErrors !== undefined && decoded.entries === 0) {
      return failed(1, 1, `provider errors ${decoded.providerErrors}`, decoded.dropped);
    }
    try {
      const accepted = await ingestInBatches(decoded.rows, async (batch, start) =>
        ctx.ingest.ingestTransfers!(
          create(IngestTransfersRequestSchema, {
            metadata: metadata('team-transfers', `team-${teamId}`, path, fetchedAtMs, start),
            rows: batch as TransferRow[],
          })
        )
      );
      return complete(1, 1, accepted, decoded.dropped);
    } catch (error) {
      return failed(1, 1, `ingest failed: ${errorMessage(error)}`, decoded.dropped);
    }
  },
});

/**
 * One team's coaches, current and former, each with a full career. A coach
 * the provider leaves out keeps the stored profile: an omission is not
 * evidence that a spell ended, and game-service skips a row older than the
 * stored one.
 */
const coachesUnit = (teamId: string): EnrichmentUnit => ({
  key: `team-${teamId}`,
  leagueId: 0,
  season: 0,
  run: async (ctx) => {
    const path = apiFootballCoachsTeamPath(teamId);
    const resource = `coachs-${teamId}`;
    const result = await ctx.fetch({ workload: 'team-coaches', resourceId: resource, path });
    if (!result.ok) {
      return fetchFailure(result, 1);
    }
    const fetchedAtMs = ctx.clockMs();
    const decoded = decodeCoachs(result.data, { fetchedAtMs });
    if (decoded.providerErrors !== undefined && decoded.entries === 0) {
      return failed(1, 1, `provider errors ${decoded.providerErrors}`, decoded.dropped);
    }
    if (decoded.rows.length === 0) {
      ctx.log({
        event: 'provider_enrichment.empty_response',
        leagueId: 0,
        season: 0,
        reason: `no coaches for team ${teamId}; stored profiles kept`,
      });
      return complete(1, 1, 0, decoded.dropped);
    }
    // The coach trophies pull (`coach-trophies`) reads this list, so it asks
    // for exactly the coaches game-service holds profiles for; `coach-photos`
    // reads it for the coaches whose headshots to copy.
    await (ctx.state ?? ctx.cache).set<TeamCoachsDigest>(
      teamCoachsDigestKey(teamId),
      { coachIds: sortIds(decoded.rows.map((row) => row.providerCoachId)) },
      TEAM_COACHS_DIGEST_TTL_SECONDS
    );
    try {
      const accepted = await ingestInBatches(decoded.rows, async (batch, start) =>
        ctx.ingest.ingestCoachProfiles!(
          create(IngestCoachProfilesRequestSchema, {
            metadata: metadata('team-coaches', `team-${teamId}`, path, fetchedAtMs, start),
            rows: batch as CoachProfileRow[],
            // The rows are this team's whole list: game-service records the
            // pull and answers the team's manager only from a recent one.
            providerTeamId: teamId,
          })
        )
      );
      return complete(1, 1, accepted, decoded.dropped);
    } catch (error) {
      return failed(1, 1, `ingest failed: ${errorMessage(error)}`, decoded.dropped);
    }
  },
});

/** Fetch trophies for up to 20 ids and write them. */
const fetchAndIngestTrophies = async (
  ctx: UnitContext,
  subject: 'player' | 'coach',
  ids: readonly string[],
  names?: ReadonlyMap<string, string>
): Promise<
  | { readonly ok: true; readonly accepted: number; readonly dropped: number }
  | { readonly ok: false; readonly stopped: boolean; readonly message: string }
> => {
  const path = apiFootballTrophiesPath(subject, ids);
  const result = await ctx.fetch({ workload: 'trophies', resourceId: ids.join('-'), path });
  if (!result.ok) {
    return result.stopped
      ? { ok: false, stopped: true, message: '' }
      : { ok: false, stopped: false, message: result.message };
  }
  const fetchedAtMs = ctx.clockMs();
  const decoded = decodeTrophies(result.data, { subject, fetchedAtMs, names });
  if (decoded.providerErrors !== undefined && decoded.entries === 0) {
    return { ok: false, stopped: false, message: `provider errors ${decoded.providerErrors}` };
  }
  const packed = packTrophyRows(decoded.rows);
  if (packed.trimmed > 0) {
    ctx.log({
      event: 'provider_enrichment.trophies_trimmed',
      status: `${subject}-${ids[0]}-${ids.length}`,
      reason: `${packed.trimmed} trophies over ${MAX_TROPHIES_PER_INGEST} for one subject; runner-up and other places dropped first`,
    });
  }
  try {
    let accepted = 0;
    for (const { rows, start } of packed.batches) {
      const response = await ctx.ingest.ingestTrophies!(
        create(IngestTrophiesRequestSchema, {
          metadata: metadata(
            'trophies',
            `${subject}-${ids[0]}-${ids.length}`,
            path,
            fetchedAtMs,
            start
          ),
          rows,
        })
      );
      accepted += response.acceptedCount;
    }
    return { ok: true, accepted, dropped: decoded.dropped + packed.trimmed };
  } catch (error) {
    return { ok: false, stopped: false, message: `ingest failed: ${errorMessage(error)}` };
  }
};

const trophiesUnit = (subject: 'player' | 'coach', ids: readonly string[]): EnrichmentUnit => ({
  key: `${subject === 'player' ? 'players' : 'coachs'}-${ids.join('-')}`,
  leagueId: 0,
  season: 0,
  run: async (ctx) => {
    const outcome = await fetchAndIngestTrophies(ctx, subject, ids);
    if (!outcome.ok) {
      return outcome.stopped ? partial(0, 1, 0, 0, []) : failed(1, 1, outcome.message, 0);
    }
    return complete(1, 1, outcome.accepted, outcome.dropped);
  },
});

/**
 * One team: its current squad, then its players' trophies in batches of 20.
 * With `coach-trophies` on, then its coaches' trophies: the ids the last
 * team-coaches pull listed for the team (current and former coaches, the
 * profiles game-service stores), 20 a call. No list yet means no coach call.
 */
const squadTrophiesUnit = (teamId: string, withCoaches = false): EnrichmentUnit => ({
  key: `squad-${teamId}`,
  leagueId: 0,
  season: 0,
  run: async (ctx) => {
    const squad = await ctx.fetch({
      workload: 'trophies',
      resourceId: `squad-${teamId}`,
      path: apiFootballSquadPath(teamId),
    });
    if (!squad.ok) {
      return fetchFailure(squad, 1);
    }
    const decodedSquad = decodeSquadPlayerIds(squad.data);
    if (decodedSquad.providerErrors !== undefined && decodedSquad.playerIds.length === 0) {
      return failed(1, 1, `squad: provider errors ${decodedSquad.providerErrors}`, 0);
    }
    const batches: { readonly subject: 'player' | 'coach'; readonly ids: readonly string[] }[] =
      chunk(decodedSquad.playerIds, PROVIDER_MULTI_ID_MAX).map((ids) => ({
        subject: 'player' as const,
        ids,
      }));
    if (withCoaches) {
      const digest = await (ctx.state ?? ctx.cache).get<TeamCoachsDigest>(
        teamCoachsDigestKey(teamId)
      );
      for (const ids of chunk(sortIds(digest?.coachIds ?? []), PROVIDER_MULTI_ID_MAX)) {
        batches.push({ subject: 'coach', ids });
      }
    }
    const planned = 1 + batches.length;
    let calls = 1;
    let accepted = 0;
    let dropped = 0;
    for (const { subject, ids } of batches) {
      const outcome = await fetchAndIngestTrophies(
        ctx,
        subject,
        ids,
        subject === 'player' ? decodedSquad.names : undefined
      );
      if (!outcome.ok) {
        if (outcome.stopped) {
          return partial(calls, planned, accepted, dropped, []);
        }
        return failed(calls + 1, planned, outcome.message, dropped, accepted);
      }
      calls += 1;
      accepted += outcome.accepted;
      dropped += outcome.dropped;
    }
    return complete(calls, planned, accepted, dropped);
  },
});

/**
 * One national team: its coaches' trophies only, 20 a call, from the ids the
 * last team-coaches pull listed for it. No list yet means no call.
 */
const teamCoachTrophiesUnit = (teamId: string): EnrichmentUnit => ({
  key: `team-coachs-${teamId}`,
  leagueId: 0,
  season: 0,
  run: async (ctx) => {
    const digest = await (ctx.state ?? ctx.cache).get<TeamCoachsDigest>(
      teamCoachsDigestKey(teamId)
    );
    const batches = chunk(sortIds(digest?.coachIds ?? []), PROVIDER_MULTI_ID_MAX);
    let calls = 0;
    let accepted = 0;
    let dropped = 0;
    for (const ids of batches) {
      const outcome = await fetchAndIngestTrophies(ctx, 'coach', ids);
      if (!outcome.ok) {
        if (outcome.stopped) {
          return partial(calls, batches.length, accepted, dropped, []);
        }
        return failed(calls + 1, batches.length, outcome.message, dropped, accepted);
      }
      calls += 1;
      accepted += outcome.accepted;
      dropped += outcome.dropped;
    }
    return complete(calls, batches.length, accepted, dropped);
  },
});

const teamSeasonStatsUnit = (leagueId: number, season: number, teamId: string): EnrichmentUnit => ({
  key: `league-${leagueId}-season-${season}-team-${teamId}`,
  leagueId,
  season,
  run: async (ctx) => {
    const path = apiFootballTeamStatisticsPath(leagueId, season, teamId);
    const resource = `team-stats-${leagueId}-${season}-${teamId}`;
    const result = await ctx.fetch({ workload: 'team-season-stats', resourceId: resource, path });
    if (!result.ok) {
      return fetchFailure(result, 1);
    }
    const fetchedAtMs = ctx.clockMs();
    const decoded = decodeTeamSeasonStats(result.data, { leagueId, season, teamId, fetchedAtMs });
    if (decoded.providerErrors !== undefined && decoded.rows.length === 0) {
      return failed(1, 1, `provider errors ${decoded.providerErrors}`, decoded.dropped);
    }
    if (decoded.rows.length === 0) {
      // Nothing to write; the stored row (if any) is kept.
      ctx.log({
        event: 'provider_enrichment.empty_response',
        leagueId,
        season,
        reason: `no statistics for team ${teamId}${decoded.dropped > 0 ? ' (answered for another team or league)' : ''}`,
      });
      return complete(1, 1, 0, decoded.dropped);
    }
    try {
      const response = await ctx.ingest.ingestProviderTeamSeasonStats!(
        create(IngestProviderTeamSeasonStatsRequestSchema, {
          metadata: metadata('team-season-stats', resource, path, fetchedAtMs, 0),
          rows: [...decoded.rows],
        })
      );
      return complete(1, 1, response.acceptedCount, decoded.dropped);
    } catch (error) {
      return failed(1, 1, `ingest failed: ${errorMessage(error)}`, decoded.dropped);
    }
  },
});

// ── GW-7 and GW-8: pre-match datasets ─────────────────────────────────────

/** One fixture from a cached `/fixtures?league&season` list. */
export interface ListedFixture {
  readonly fixtureId: string;
  readonly kickoffMs: number;
  readonly status: string;
  readonly homeTeamId?: string;
  readonly awayTeamId?: string;
  readonly venueId?: string;
}

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The fixtures of one cached fixture-list envelope. Entries with no id or date are skipped. */
export const fixturesFromListEnvelope = (envelope: unknown): readonly ListedFixture[] => {
  const response = recordOf(envelope)?.response;
  if (!Array.isArray(response)) {
    return [];
  }
  const out: ListedFixture[] = [];
  for (const item of response) {
    const fixture = recordOf(recordOf(item)?.fixture);
    const teams = recordOf(recordOf(item)?.teams);
    const fixtureId = fixture ? parseProviderId(fixture.id) : undefined;
    const kickoffMs = fixture ? Date.parse(String(fixture.date ?? '')) : Number.NaN;
    if (!fixture || fixtureId === undefined || !Number.isFinite(kickoffMs)) {
      continue;
    }
    out.push({
      fixtureId,
      kickoffMs,
      status: String(recordOf(fixture.status)?.short ?? '').toUpperCase(),
      homeTeamId: parseProviderId(recordOf(teams?.home)?.id),
      awayTeamId: parseProviderId(recordOf(teams?.away)?.id),
      venueId: parseProviderId(recordOf(fixture.venue)?.id),
    });
  }
  return out;
};

interface PreMatchFixture extends ListedFixture {
  readonly leagueId: number;
  readonly season: number;
}

/**
 * Catalogue fixtures (enrichment class not `none`) that have not kicked off,
 * are not called off, and kick off within 48h. `fixtureIds` narrows the set.
 */
const preMatchFixtures = async (
  input: ProviderEnrichmentInput,
  deps: WorkflowDeps,
  nowMs: number,
  options: PlanOptions
): Promise<{
  readonly fixtures: readonly PreMatchFixture[];
  readonly gaps: readonly ScopeGap[];
}> => {
  const { lists, gaps } = await readLeagueFixtureLists(
    input,
    deps,
    options.loadFixtureList,
    'enriched'
  );
  const named = new Set(sortIds(input.fixtureIds ?? []));
  const seen = new Set<string>();
  const fixtures: PreMatchFixture[] = [];
  for (const { entry, list } of lists) {
    for (const fixture of fixturesFromListEnvelope(list)) {
      const untilKickoff = fixture.kickoffMs - nowMs;
      if (
        seen.has(fixture.fixtureId) ||
        (named.size > 0 && !named.has(fixture.fixtureId)) ||
        !PRE_MATCH_STATUSES.has(fixture.status) ||
        untilKickoff <= 0 ||
        untilKickoff > PRE_MATCH_WINDOW_MS
      ) {
        continue;
      }
      seen.add(fixture.fixtureId);
      fixtures.push({ ...fixture, leagueId: entry.apiFootballLeagueId, season: entry.season });
    }
  }
  fixtures.sort((a, b) => a.kickoffMs - b.kickoffMs);
  return { fixtures, gaps };
};

/** The unit key of a pair's head-to-head pull, low id first. */
export const headToHeadUnitKey = (teamA: string, teamB: string): string => {
  const [low, high] = orderedTeamPair(teamA, teamB);
  return `pair-${low}-${high}`;
};

/**
 * Predictions: one unit per fixture shot. A fixture more than 3h out gets
 * shot 1; inside 3h it gets shot 2. Each shot's marker outlives the window,
 * so a fixture costs two calls (one when first seen inside 3h), whatever the
 * discovery cadence. With `head-to-head` on as well, each shot also stores
 * the pair's meetings from the same response.
 */
const planPredictions = async (
  input: ProviderEnrichmentInput,
  deps: WorkflowDeps,
  nowMs: number,
  options: PlanOptions
): Promise<UnitPlan> => {
  const { fixtures, gaps } = await preMatchFixtures(input, deps, nowMs, options);
  const withHeadToHead = (deps.enrichment?.enabledDatasets ?? []).includes('head-to-head');
  return {
    needs: 'ingestProviderPredictions',
    units: fixtures.map((fixture) =>
      predictionsUnit(
        fixture,
        fixture.kickoffMs - nowMs <= PREDICTION_FINAL_SHOT_MS ? 2 : 1,
        withHeadToHead
      )
    ),
    gaps,
    emptyReason: 'no catalogue fixtures kick off within 48h',
  };
};

/** Head-to-head: one unit per team pair playing within 48h. */
const planHeadToHead = async (
  input: ProviderEnrichmentInput,
  deps: WorkflowDeps,
  nowMs: number,
  options: PlanOptions
): Promise<UnitPlan> => {
  const { fixtures, gaps } = await preMatchFixtures(input, deps, nowMs, options);
  const units: EnrichmentUnit[] = [];
  const seen = new Set<string>();
  for (const fixture of fixtures) {
    if (!fixture.homeTeamId || !fixture.awayTeamId || fixture.homeTeamId === fixture.awayTeamId) {
      continue;
    }
    const key = headToHeadUnitKey(fixture.homeTeamId, fixture.awayTeamId);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    units.push(headToHeadUnit(fixture.homeTeamId, fixture.awayTeamId, fixture));
  }
  return {
    needs: 'ingestHeadToHead',
    units,
    gaps,
    emptyReason: 'no catalogue fixtures with two teams kick off within 48h',
  };
};

/**
 * Venues: `venueIds` and `teamIds` when given, else every team and every
 * venue in the catalogue fixture lists (enrichment class not `none`), past
 * and upcoming. A team unit reads the team's own record (`/teams?id=`) for
 * the home ground it names; a venue unit reads one venue record. Teams come
 * first: their records are the home venues team pages show, and carry the
 * venue record too. The 90-day marker makes this "each new team and venue
 * once, then every 90 days".
 */
const planVenues = async (
  input: ProviderEnrichmentInput,
  deps: WorkflowDeps,
  options: PlanOptions
): Promise<UnitPlan> => {
  const namedVenues = input.venueIds ?? [];
  const namedTeams = input.teamIds ?? [];
  if (namedVenues.length > 0 || namedTeams.length > 0) {
    return {
      needs: 'ingestVenues',
      units: [...sortIds(namedTeams).map(teamVenueUnit), ...sortIds(namedVenues).map(venueUnit)],
    };
  }
  const { lists, gaps } = await readLeagueFixtureLists(
    input,
    deps,
    options.loadFixtureList,
    'enriched'
  );
  const ids = new Set<string>();
  const teams = new Set<string>();
  for (const { list, teams: listTeams } of lists) {
    for (const team of listTeams) {
      teams.add(team);
    }
    for (const fixture of fixturesFromListEnvelope(list)) {
      if (fixture.venueId !== undefined) {
        ids.add(fixture.venueId);
      }
    }
  }
  return {
    needs: 'ingestVenues',
    units: [...sortIds([...teams]).map(teamVenueUnit), ...sortIds([...ids]).map(venueUnit)],
    gaps,
    emptyReason: 'no teams or venue ids in the catalogue fixture lists',
  };
};

const predictionsUnit = (
  fixture: PreMatchFixture,
  shot: 1 | 2,
  withHeadToHead: boolean
): EnrichmentUnit => ({
  key: `fixture-${fixture.fixtureId}-shot-${shot}`,
  leagueId: fixture.leagueId,
  season: fixture.season,
  run: async (ctx) => {
    const path = apiFootballPredictionsPath(fixture.fixtureId);
    const resource = `predictions-${fixture.fixtureId}`;
    const result = await ctx.fetch({ workload: 'fixture-predictions', resourceId: resource, path });
    if (!result.ok) {
      return fetchFailure(result, 1);
    }
    const fetchedAtMs = ctx.clockMs();
    const decoded = decodePrediction(result.data, { fixtureId: fixture.fixtureId, fetchedAtMs });
    if (decoded.providerErrors !== undefined && !decoded.row) {
      return failed(1, 1, `provider errors ${decoded.providerErrors}`, decoded.dropped);
    }
    let accepted = 0;
    try {
      if (decoded.row) {
        const response = await ctx.ingest.ingestProviderPredictions!(
          create(IngestProviderPredictionsRequestSchema, {
            metadata: metadata('fixture-predictions', resource, path, fetchedAtMs, 0),
            rows: [decoded.row],
          })
        );
        accepted += response.acceptedCount;
      } else {
        ctx.log({
          event: 'provider_enrichment.empty_response',
          leagueId: fixture.leagueId,
          season: fixture.season,
          reason: `no prediction for fixture ${fixture.fixtureId}`,
        });
      }
      const pair = decoded.headToHead;
      if (withHeadToHead && pair && (pair.meetings.length > 0 || pair.clearScope)) {
        const markerKey = unitMarkerKey(
          'head-to-head',
          headToHeadUnitKey(pair.providerTeamLowId, pair.providerTeamHighId)
        );
        const marker = await ctx.cache.get<UnitMarker>(markerKey);
        if (!marker || ctx.nowMs - marker.completedAtMs > HEAD_TO_HEAD_WINDOW_SECONDS * 1_000) {
          const response = await ctx.ingest.ingestHeadToHead!(
            create(IngestHeadToHeadRequestSchema, {
              metadata: metadata('head-to-head', resource, path, fetchedAtMs, 0),
              snapshots: [pair],
            })
          );
          accepted += response.acceptedCount;
          await ctx.cache.set<UnitMarker>(
            markerKey,
            { completedAtMs: ctx.clockMs() },
            HEAD_TO_HEAD_WINDOW_SECONDS
          );
        }
      }
    } catch (error) {
      return failed(1, 1, `ingest failed: ${errorMessage(error)}`, decoded.dropped, accepted);
    }
    return complete(1, 1, accepted, decoded.dropped);
  },
});

const headToHeadUnit = (
  teamA: string,
  teamB: string,
  fixture: PreMatchFixture
): EnrichmentUnit => ({
  key: headToHeadUnitKey(teamA, teamB),
  leagueId: fixture.leagueId,
  season: fixture.season,
  run: async (ctx) => {
    const [low, high] = orderedTeamPair(teamA, teamB);
    const path = apiFootballHeadToHeadPath(low, high);
    const resource = `h2h-${low}-${high}`;
    const result = await ctx.fetch({ workload: 'head-to-head', resourceId: resource, path });
    if (!result.ok) {
      return fetchFailure(result, 1);
    }
    const fetchedAtMs = ctx.clockMs();
    const decoded = decodeHeadToHead(result.data, { teamA: low, teamB: high, fetchedAtMs });
    if (!decoded.snapshot) {
      return failed(1, 1, `provider errors ${decoded.providerErrors ?? 'no response'}`, 0);
    }
    try {
      const response = await ctx.ingest.ingestHeadToHead!(
        create(IngestHeadToHeadRequestSchema, {
          metadata: metadata('head-to-head', resource, path, fetchedAtMs, 0),
          snapshots: [decoded.snapshot],
        })
      );
      return complete(1, 1, response.acceptedCount, decoded.dropped);
    } catch (error) {
      return failed(1, 1, `ingest failed: ${errorMessage(error)}`, decoded.dropped);
    }
  },
});

const venueUnit = (venueId: string): EnrichmentUnit => ({
  key: `venue-${venueId}`,
  leagueId: 0,
  season: 0,
  run: async (ctx) => {
    const path = apiFootballVenuePath(venueId);
    const resource = `venue-${venueId}`;
    const result = await ctx.fetch({ workload: 'venue-detail', resourceId: resource, path });
    if (!result.ok) {
      return fetchFailure(result, 1);
    }
    const fetchedAtMs = ctx.clockMs();
    const decoded = decodeVenue(result.data, { venueId, fetchedAtMs });
    if (!decoded.row) {
      if (decoded.providerErrors !== undefined) {
        return failed(1, 1, `provider errors ${decoded.providerErrors}`, 0);
      }
      // The provider has no record for the id; the marker keeps it from
      // being asked again for 90 days.
      ctx.log({
        event: 'provider_enrichment.empty_response',
        leagueId: 0,
        season: 0,
        reason: `no venue record for ${venueId}`,
      });
      return complete(1, 1, 0, 0);
    }
    try {
      const response = await ctx.ingest.ingestVenues!(
        create(IngestVenuesRequestSchema, {
          metadata: metadata('venue-detail', resource, path, fetchedAtMs, 0),
          rows: [decoded.row],
        })
      );
      return complete(1, 1, response.acceptedCount, 0);
    } catch (error) {
      return failed(1, 1, `ingest failed: ${errorMessage(error)}`, 0);
    }
  },
});

/**
 * One team's own record (`/teams?id=`): the venue it names as the team's home
 * ground, written as a venue row linked to the team. A record with no venue
 * id writes nothing, and the marker keeps the team from being asked again
 * for 90 days.
 */
const teamVenueUnit = (teamId: string): EnrichmentUnit => ({
  key: `team-${teamId}`,
  leagueId: 0,
  season: 0,
  run: async (ctx) => {
    const path = apiFootballTeamPath(teamId);
    const resource = `team-${teamId}`;
    const result = await ctx.fetch({ workload: 'venue-detail', resourceId: resource, path });
    if (!result.ok) {
      return fetchFailure(result, 1);
    }
    const fetchedAtMs = ctx.clockMs();
    const decoded = decodeTeamVenue(result.data, { teamId, fetchedAtMs });
    if (!decoded.row) {
      if (decoded.providerErrors !== undefined) {
        return failed(1, 1, `provider errors ${decoded.providerErrors}`, 0);
      }
      ctx.log({
        event: 'provider_enrichment.empty_response',
        leagueId: 0,
        season: 0,
        reason: `no home venue in the record of team ${teamId}`,
      });
      return complete(1, 1, 0, 0);
    }
    try {
      const response = await ctx.ingest.ingestVenues!(
        create(IngestVenuesRequestSchema, {
          metadata: metadata('venue-detail', resource, path, fetchedAtMs, 0),
          rows: [decoded.row],
        })
      );
      return complete(1, 1, response.acceptedCount, 0);
    } catch (error) {
      return failed(1, 1, `ingest failed: ${errorMessage(error)}`, 0);
    }
  },
});

// ── helpers ───────────────────────────────────────────────────────────────

const trophyIdentity = (trophy: TrophyRow['trophies'][number]): string =>
  [trophy.competitionName, trophy.country, trophy.seasonText, trophy.place]
    .map((part) => part.trim())
    .join('\u0000');

/**
 * Split trophy rows into `IngestTrophies` requests whose trophies, summed
 * over the request, stay within {@link MAX_TROPHIES_PER_INGEST}, and whose
 * rows stay within {@link UNIT_INGEST_BATCH_SIZE}. A subject is never split
 * across requests: game-service replaces a subject's whole list per row, so a
 * second part would delete the first. A subject with more trophies than one
 * request holds first loses exact repeats (game-service keeps only the first
 * anyway), then non-winner places from the end, keeping provider order.
 * `start` is the index of the request's first row.
 */
export const packTrophyRows = (
  rows: readonly TrophyRow[],
  maxTrophies = MAX_TROPHIES_PER_INGEST
): {
  readonly batches: readonly { readonly rows: TrophyRow[]; readonly start: number }[];
  readonly trimmed: number;
} => {
  const batches: { rows: TrophyRow[]; start: number }[] = [];
  let trimmed = 0;
  let current: TrophyRow[] = [];
  let currentStart = 0;
  let currentTrophies = 0;
  rows.forEach((original, index) => {
    let row = original;
    if (row.trophies.length > maxTrophies) {
      const seen = new Set<string>();
      const unique = row.trophies.filter((trophy) => {
        const identity = trophyIdentity(trophy);
        if (seen.has(identity)) {
          return false;
        }
        seen.add(identity);
        return true;
      });
      let keep = unique;
      if (keep.length > maxTrophies) {
        const winners = keep.filter((t) => t.place.trim().toLowerCase() === 'winner').length;
        let othersLeft = Math.max(0, maxTrophies - winners);
        let winnersLeft = maxTrophies;
        keep = keep.filter((t) => {
          if (t.place.trim().toLowerCase() === 'winner') {
            winnersLeft -= 1;
            return winnersLeft >= 0;
          }
          othersLeft -= 1;
          return othersLeft >= 0;
        });
      }
      trimmed += row.trophies.length - keep.length;
      row = { ...row, trophies: keep };
    }
    const size = row.trophies.length;
    if (
      current.length > 0 &&
      (currentTrophies + size > maxTrophies || current.length >= UNIT_INGEST_BATCH_SIZE)
    ) {
      batches.push({ rows: current, start: currentStart });
      current = [];
      currentTrophies = 0;
    }
    if (current.length === 0) {
      currentStart = index;
    }
    current.push(row);
    currentTrophies += size;
  });
  if (current.length > 0) {
    batches.push({ rows: current, start: currentStart });
  }
  return { batches, trimmed };
};

const ingestInBatches = async <TRow>(
  rows: readonly TRow[],
  send: (batch: TRow[], start: number) => Promise<{ readonly acceptedCount: number }>
): Promise<number> => {
  let accepted = 0;
  for (const [index, batch] of chunk(rows, UNIT_INGEST_BATCH_SIZE).entries()) {
    accepted += (await send(batch, index * UNIT_INGEST_BATCH_SIZE)).acceptedCount;
  }
  return accepted;
};

const metadata = (
  dataset: UnitEnrichmentDataset,
  resource: string,
  path: string,
  fetchedAtMs: number,
  start: number
) => {
  const provider = API_FOOTBALL_PROVIDER_ID;
  const replayId = `provider-enrichment:${dataset}:${resource}:${fetchedAtMs}:${start}`;
  return create(IngestMetadataSchema, {
    provider,
    replayId,
    rawPayloadRef: `provider://${provider}${path}`,
    normalizedBatchId: `${provider}:${dataset}:${resource}:${start}`,
    idempotencyKey: `${provider}:${dataset}:${replayId}`,
  });
};

const complete = (
  calls: number,
  callsPlanned: number,
  rowsIngested: number,
  rowsDropped: number
): UnitOutcome => ({
  status: 'complete',
  calls,
  callsPlanned,
  rowsIngested,
  rowsDropped,
  errors: [],
});

const partial = (
  calls: number,
  callsPlanned: number,
  rowsIngested: number,
  rowsDropped: number,
  errors: readonly string[]
): UnitOutcome => ({ status: 'partial', calls, callsPlanned, rowsIngested, rowsDropped, errors });

const failed = (
  calls: number,
  callsPlanned: number,
  message: string,
  rowsDropped: number,
  rowsIngested = 0
): UnitOutcome => ({
  status: 'failed',
  calls,
  callsPlanned,
  rowsIngested,
  rowsDropped,
  errors: [message],
});

const fetchFailure = (
  result: Extract<UnitFetch, { ok: false }>,
  callsPlanned: number
): UnitOutcome =>
  result.stopped ? partial(0, callsPlanned, 0, 0, []) : failed(1, callsPlanned, result.message, 0);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    out.push(items.slice(start, start + size));
  }
  return out;
};

/** Valid provider ids, de-duplicated and sorted numerically. */
export const sortIds = (ids: readonly unknown[]): string[] => {
  const seen = new Set<string>();
  for (const id of ids) {
    const parsed = parseProviderId(id);
    if (parsed !== undefined) {
      seen.add(parsed);
    }
  }
  return [...seen].sort((a, b) => Number(a) - Number(b));
};

const uniquePositiveInts = (values: readonly number[]): number[] => {
  const seen = new Set<number>();
  for (const value of values) {
    if (Number.isInteger(value) && value > 0) {
      seen.add(value);
    }
  }
  return [...seen];
};
