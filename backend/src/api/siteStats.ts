import type { Pool, PoolClient } from "pg";
import { isJudicialRetentionTitle } from "../ai/electionPartisanshipPolicy.js";
import { STATE_NAME_BY_ABBREVIATION } from "../constants/usStates.js";
import { effectiveSeatsToFill, isUncontestedOfficeRace } from "../pipeline/address/votePower.js";

type Queryable = Pick<Pool | PoolClient, "query">;

/**
 * Coverage statistics behind /stats (and GET /api/stats): how many races,
 * candidates, and measures the site holds, per state and in total. The
 * numbers nobody else assembles — uncontested races per state, candidates
 * by party across every level — are the kind of dated, sourced fact that
 * journalists and answer engines quote ("according to Elections
 * Simplified, N races are uncontested"). Anonymous, identical for everyone,
 * and cached like the browse catalog.
 *
 * "Upcoming" = election_date today or later. Contested / uncontested use
 * the vote-power rules (votePower.ts): a race is uncontested when every
 * non-withdrawn candidate wins a seat (candidates <= seats, seats
 * defaulting to 1), contested when there are more candidates than seats.
 * A judicial retention question (one judge, yes/no) is neither — the judge
 * can lose — so it counts as an election only, exactly as vote power gives
 * it no contested rating. A race with no known candidates is also neither.
 *
 * "Last general" = the same counts for the most recent federal general
 * election day already past. Upcoming counts drop to near zero the day
 * after a general election, so without it the page reads as if the site
 * covered nothing for the months that follow.
 */

export type SiteStatsCounts = {
  /** Districts holding at least one election (any date). */
  districts: number;
  upcoming_elections: number;
  /** Office races with more candidates than seats. */
  upcoming_contested: number;
  /** Office races where every known candidate wins a seat. */
  upcoming_uncontested: number;
  upcoming_measures: number;
  /** Distinct candidates in an upcoming race, not withdrawn. */
  upcoming_candidates: number;
  upcoming_democratic: number;
  upcoming_republican: number;
  upcoming_other: number;
  /** Soonest upcoming election date, YYYY-MM-DD; null when none. */
  next_election_date: string | null;
};

export type SiteStatsState = SiteStatsCounts & { state: string; name: string };

/** The upcoming counts, for one past election day. */
export type SiteStatsElectionDayCounts = {
  elections: number;
  contested: number;
  uncontested: number;
  measures: number;
  candidates: number;
  democratic: number;
  republican: number;
  other: number;
};

export type SiteStatsElectionDayState = SiteStatsElectionDayCounts & { state: string; name: string };

export type SiteStatsLastGeneral = {
  /** The federal general election day the counts are for, YYYY-MM-DD. */
  election_date: string;
  /** `states` counts the states with at least one election that day. */
  totals: SiteStatsElectionDayCounts & { states: number };
  states: SiteStatsElectionDayState[];
};

export type SiteStatsResult = {
  /** The date the numbers were computed, YYYY-MM-DD (UTC). */
  as_of: string;
  totals: SiteStatsCounts & { states: number; candidate_records: number };
  states: SiteStatsState[];
  /** Null when the site holds no elections for that day. */
  last_general: SiteStatsLastGeneral | null;
};

type StateRow = {
  state: string;
  districts: string | number;
  upcoming_elections: string | number;
  upcoming_measures: string | number;
  next_election_date: string | null;
};

type ElectionDayRow = {
  state: string;
  elections: string | number;
  measures: string | number;
};

type OfficeRaceRow = {
  state: string;
  official_ballot_title: string;
  seats_to_fill: number | null;
  active_count: string | number;
};

type PartyRow = {
  state: string;
  democratic: string | number;
  republican: string | number;
  other: string | number;
};

type RecordsRow = { candidate_records: string | number };

// Mirrors partyBucket in the api-client: the labels that count as the two
// major parties; everything else (independents, minor parties, nonpartisan,
// unknown) is "other".
const DEMOCRATIC_LABELS = ["democratic", "democratic-farmer-labor", "democratic-npl", "registered democrat", "dem", "democrat", "democratic party"];
const REPUBLICAN_LABELS = ["republican", "registered republican", "rep", "republican party"];

export const DEFAULT_SITE_STATS_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * Federal general election day for a year: the Tuesday after the first
 * Monday of November. Returns YYYY-MM-DD.
 */
export function federalGeneralElectionDate(year: number): string {
  const novemberFirstWeekday = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  const firstMonday = 1 + ((1 - novemberFirstWeekday + 7) % 7);
  return `${year}-11-${String(firstMonday + 1).padStart(2, "0")}`;
}

/**
 * The most recent federal general election day (even years) strictly before
 * `today` (YYYY-MM-DD). Election day itself still counts as upcoming.
 */
export function lastFederalGeneralElectionDate(today: string): string {
  const currentYear = Number(today.slice(0, 4));
  let year = currentYear % 2 === 0 ? currentYear : currentYear - 1;
  if (federalGeneralElectionDate(year) >= today) {
    year -= 2;
  }
  return federalGeneralElectionDate(year);
}

/**
 * getSiteStats behind an in-process cache, like the sitemap: the queries
 * walk every election row, so a crawler (or a bot) hitting /api/stats past
 * the 60s edge cache must not re-run them each time. One DB pass per TTL;
 * concurrent misses share one in-flight load; a failed refresh serves the
 * last good result to every waiter, not only the one that started it.
 */
export function createCachedSiteStats(options: { db: Queryable; ttlMs?: number; now?: () => Date }): () => Promise<SiteStatsResult> {
  const ttlMs = options.ttlMs ?? DEFAULT_SITE_STATS_CACHE_TTL_MS;
  const now = options.now ?? (() => new Date());
  let cached: SiteStatsResult | null = null;
  let cachedUntil = 0;
  let inFlight: Promise<SiteStatsResult> | null = null;
  return () => {
    if (cached && now().getTime() < cachedUntil) {
      return Promise.resolve(cached);
    }
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const result = await getSiteStats(options.db, now);
          cached = result;
          cachedUntil = now().getTime() + ttlMs;
          return result;
        } catch (error) {
          if (cached) {
            return cached;
          }
          throw error;
        } finally {
          inFlight = null;
        }
      })();
    }
    return inFlight;
  };
}

// Contested/uncontested per office race, in TypeScript rather than SQL so
// the seat rule and the retention exception are the vote-power code itself,
// not a second copy of it. One row per office race in scope (~30k): fine
// for an hourly pass.
function classifyOfficeRace(row: OfficeRaceRow): "contested" | "uncontested" | null {
  if (isJudicialRetentionTitle(row.official_ballot_title)) {
    return null;
  }
  const candidateCount = Number(row.active_count);
  if (isUncontestedOfficeRace({ raceType: "office", candidateCount, seatsToFill: row.seats_to_fill })) {
    return "uncontested";
  }
  return candidateCount > effectiveSeatsToFill(row.seats_to_fill) ? "contested" : null;
}

// Which elections a query counts: every upcoming one, or one election day.
// `predicate` gets the number of the first free query parameter.
type DateScope = { predicate: (param: number) => string; params: string[] };

const UPCOMING: DateScope = { predicate: () => "e.election_date >= CURRENT_DATE", params: [] };

function onElectionDay(date: string): DateScope {
  return { predicate: (param) => `e.election_date = $${param}::date`, params: [date] };
}

function loadOfficeRaces(db: Queryable, scope: DateScope) {
  return db.query<OfficeRaceRow>(
    `
      SELECT
        d.state,
        e.official_ballot_title,
        e.seats_to_fill,
        -- Same effective roster size as the election detail (ballotLookup
        -- loadElectionRowById): the larger of the linked profiles and the
        -- roster the staging row promises, minus withdrawals. Profiles
        -- link one per write, so between the first and last write a
        -- contested race shows fewer links than it has candidates —
        -- counting links alone would call it uncontested for an hour.
        GREATEST(
          (
            SELECT COUNT(*)::int
            FROM public.candidate_elections ce
            JOIN public.candidates c ON c.id = ce.candidate_id
            WHERE ce.election_id = e.id
              AND ce.status <> 'withdrawn'
              AND c.deleted_at IS NULL
              AND c.merged_into_candidate_id IS NULL
          ),
          COALESCE(
            (
              SELECT GREATEST(
                0,
                CASE
                  WHEN jsonb_typeof(s.payload->'candidates') = 'array'
                    THEN jsonb_array_length(s.payload->'candidates')
                  ELSE 0
                END
                - (
                  SELECT count(*)::int
                  FROM public.candidate_elections AS withdrawn
                  WHERE withdrawn.election_id = e.id
                    AND withdrawn.status = 'withdrawn'
                )
              )
              FROM public.staging_items AS s
              WHERE s.item_type = 'candidate_roster'
                AND s.ingest_key = 'candidate_roster:' || e.id::text
                AND s.status IN ('validated', 'written')
              LIMIT 1
            ),
            0
          )
        ) AS active_count
      FROM public.elections e
      JOIN public.districts d ON d.id = e.district_id
      WHERE ${scope.predicate(1)}
        AND e.race_type = 'office'
    `,
    scope.params
  );
}

function loadPartyCounts(db: Queryable, scope: DateScope) {
  return db.query<PartyRow>(
    `
      SELECT
        people.state,
        COUNT(*) FILTER (WHERE people.bucket = 'democratic') AS democratic,
        COUNT(*) FILTER (WHERE people.bucket = 'republican') AS republican,
        COUNT(*) FILTER (WHERE people.bucket = 'other') AS other
      FROM (
        SELECT DISTINCT
          d.state,
          c.id,
          CASE
            WHEN lower(trim(c.party)) = ANY($1) THEN 'democratic'
            WHEN lower(trim(c.party)) = ANY($2) THEN 'republican'
            ELSE 'other'
          END AS bucket
        FROM public.candidate_elections ce
        JOIN public.elections e ON e.id = ce.election_id
        JOIN public.districts d ON d.id = e.district_id
        JOIN public.candidates c ON c.id = ce.candidate_id
        WHERE ${scope.predicate(3)}
          AND ce.status <> 'withdrawn'
          AND c.deleted_at IS NULL
          AND c.merged_into_candidate_id IS NULL
      ) people
      GROUP BY people.state
    `,
    [DEMOCRATIC_LABELS, REPUBLICAN_LABELS, ...scope.params]
  );
}

type RaceCounts = { contested: number; uncontested: number };
type PartyCounts = { democratic: number; republican: number; other: number };

function contestedByState(rows: OfficeRaceRow[]): Map<string, RaceCounts> {
  const byState = new Map<string, RaceCounts>();
  for (const row of rows) {
    const kind = classifyOfficeRace(row);
    if (!kind) {
      continue;
    }
    const counts = byState.get(row.state) ?? { contested: 0, uncontested: 0 };
    counts[kind] += 1;
    byState.set(row.state, counts);
  }
  return byState;
}

function partyByState(rows: PartyRow[]): Map<string, PartyCounts> {
  return new Map(
    rows.map((row) => [
      row.state,
      { democratic: Number(row.democratic), republican: Number(row.republican), other: Number(row.other) },
    ])
  );
}

const NO_RACES: RaceCounts = { contested: 0, uncontested: 0 };
const NO_PARTIES: PartyCounts = { democratic: 0, republican: 0, other: 0 };

function buildLastGeneral(
  electionDate: string,
  electionRows: ElectionDayRow[],
  officeRows: OfficeRaceRow[],
  partyRows: PartyRow[]
): SiteStatsLastGeneral | null {
  const races = contestedByState(officeRows);
  const parties = partyByState(partyRows);
  const states: SiteStatsElectionDayState[] = [];
  for (const row of electionRows) {
    // Same rule as the browse catalog: a code we cannot name gets no row.
    const name = STATE_NAME_BY_ABBREVIATION[row.state];
    if (!name) {
      continue;
    }
    const race = races.get(row.state) ?? NO_RACES;
    const party = parties.get(row.state) ?? NO_PARTIES;
    states.push({
      state: row.state,
      name,
      elections: Number(row.elections),
      contested: race.contested,
      uncontested: race.uncontested,
      measures: Number(row.measures),
      candidates: party.democratic + party.republican + party.other,
      democratic: party.democratic,
      republican: party.republican,
      other: party.other,
    });
  }
  if (states.length === 0) {
    return null;
  }
  const sum = (key: keyof SiteStatsElectionDayCounts) => states.reduce((total, state) => total + state[key], 0);
  return {
    election_date: electionDate,
    totals: {
      states: states.length,
      elections: sum("elections"),
      contested: sum("contested"),
      uncontested: sum("uncontested"),
      measures: sum("measures"),
      candidates: sum("candidates"),
      democratic: sum("democratic"),
      republican: sum("republican"),
      other: sum("other"),
    },
    states,
  };
}

export async function getSiteStats(db: Queryable, now: () => Date = () => new Date()): Promise<SiteStatsResult> {
  const asOf = now().toISOString().slice(0, 10);
  const lastGeneralDate = lastFederalGeneralElectionDate(asOf);
  const lastGeneral = onElectionDay(lastGeneralDate);
  const [electionResult, officeResult, partyResult, recordsResult, generalElectionResult, generalOfficeResult, generalPartyResult] =
    await Promise.all([
      db.query<StateRow>(
        `
          SELECT
            d.state,
            COUNT(DISTINCT d.id) AS districts,
            COUNT(e.id) FILTER (WHERE e.election_date >= CURRENT_DATE) AS upcoming_elections,
            COUNT(e.id) FILTER (
              WHERE e.election_date >= CURRENT_DATE AND e.race_type = 'ballot_measure'
            ) AS upcoming_measures,
            (MIN(e.election_date) FILTER (WHERE e.election_date >= CURRENT_DATE))::text AS next_election_date
          FROM public.districts d
          JOIN public.elections e ON e.district_id = d.id
          GROUP BY d.state
          ORDER BY d.state ASC
        `
      ),
      loadOfficeRaces(db, UPCOMING),
      loadPartyCounts(db, UPCOMING),
      db.query<RecordsRow>(`SELECT COUNT(*) AS candidate_records FROM public.candidate_records`),
      db.query<ElectionDayRow>(
        `
          SELECT
            d.state,
            COUNT(e.id) AS elections,
            COUNT(e.id) FILTER (WHERE e.race_type = 'ballot_measure') AS measures
          FROM public.elections e
          JOIN public.districts d ON d.id = e.district_id
          WHERE ${lastGeneral.predicate(1)}
          GROUP BY d.state
          ORDER BY d.state ASC
        `,
        lastGeneral.params
      ),
      loadOfficeRaces(db, lastGeneral),
      loadPartyCounts(db, lastGeneral),
    ]);

  const races = contestedByState(officeResult.rows);
  const parties = partyByState(partyResult.rows);
  const states: SiteStatsState[] = [];
  for (const row of electionResult.rows) {
    // Same rule as the browse catalog: a code we cannot name gets no row.
    const name = STATE_NAME_BY_ABBREVIATION[row.state];
    if (!name) {
      continue;
    }
    const race = races.get(row.state) ?? NO_RACES;
    const party = parties.get(row.state) ?? NO_PARTIES;
    states.push({
      state: row.state,
      name,
      districts: Number(row.districts),
      upcoming_elections: Number(row.upcoming_elections),
      upcoming_contested: race.contested,
      upcoming_uncontested: race.uncontested,
      upcoming_measures: Number(row.upcoming_measures),
      upcoming_candidates: party.democratic + party.republican + party.other,
      upcoming_democratic: party.democratic,
      upcoming_republican: party.republican,
      upcoming_other: party.other,
      next_election_date: row.next_election_date,
    });
  }

  const sum = (key: keyof SiteStatsCounts) => states.reduce((total, state) => total + Number(state[key] ?? 0), 0);
  const nextDates = states.map((state) => state.next_election_date).filter((date): date is string => date !== null).sort();
  return {
    as_of: asOf,
    totals: {
      states: states.length,
      districts: sum("districts"),
      upcoming_elections: sum("upcoming_elections"),
      upcoming_contested: sum("upcoming_contested"),
      upcoming_uncontested: sum("upcoming_uncontested"),
      upcoming_measures: sum("upcoming_measures"),
      upcoming_candidates: sum("upcoming_candidates"),
      upcoming_democratic: sum("upcoming_democratic"),
      upcoming_republican: sum("upcoming_republican"),
      upcoming_other: sum("upcoming_other"),
      next_election_date: nextDates[0] ?? null,
      candidate_records: Number(recordsResult.rows[0]?.candidate_records ?? 0),
    },
    states,
    last_general: buildLastGeneral(lastGeneralDate, generalElectionResult.rows, generalOfficeResult.rows, generalPartyResult.rows),
  };
}
