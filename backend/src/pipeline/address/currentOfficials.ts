import type { Pool, PoolClient } from "pg";

import type { ElectionContestFamily, ElectionDistrictType, OfficeScope } from "../../types/election.js";
import {
  stateBallotContestRank,
  withinTierOfficeRank,
  type StateRankableElection,
} from "./stateBallotOrderRules.js";

// Who holds each office today (docs/plans/current-officials.md). Rows come
// from public.officeholder_terms; a term is current when
// term_start <= now < term_end.

type Queryable = Pick<Pool | PoolClient, "query">;

export type CurrentOfficialHolder = {
  seat_label: string;
  // null on a vacancy.
  candidate_id: string | null;
  name: string | null;
  party: string | null;
  vacancy: boolean;
};

export type CurrentOfficialsEntry = {
  office_id: string;
  office_name: string;
  district_id: string;
  district_name: string;
  district_type: ElectionDistrictType;
  holders: CurrentOfficialHolder[];
};

export type OfficeOfficialsResult = {
  office_id: string;
  office_name: string;
  office_summary: string;
  district_id: string;
  district_name: string;
  holders: CurrentOfficialHolder[];
};

type HolderRow = {
  seat_label: string;
  candidate_id: string | null;
  name: string | null;
  party: string | null;
  is_vacancy: boolean;
};

type CurrentTermRow = HolderRow & {
  office_id: string;
  office_name: string;
  office_scope: OfficeScope;
  office_summary: string;
  discovery_contest_family: ElectionContestFamily | null;
  district_id: string;
  district_name: string;
  district_type: ElectionDistrictType;
  geoid_compact: string;
  state: string;
  state_fips: string;
};

type OfficeDistrictRow = {
  office_id: string;
  office_name: string;
  office_summary: string;
  district_id: string;
  district_name: string;
};

function toHolder(row: HolderRow): CurrentOfficialHolder {
  return {
    seat_label: row.seat_label,
    candidate_id: row.candidate_id,
    name: row.name,
    party: row.party,
    vacancy: row.is_vacancy,
  };
}

// Seat label first ("Seat 2" before "Seat 10"), then name.
function compareHolders(a: CurrentOfficialHolder, b: CurrentOfficialHolder): number {
  return (
    a.seat_label.localeCompare(b.seat_label, "en", { numeric: true }) ||
    (a.name ?? "").localeCompare(b.name ?? "", "en")
  );
}

// The office as the ballot's ordering sees a race for it. No election stands
// behind an officeholder, so it ranks as a contest on the state's general
// ballot, which is the order the state rules are written for. Whether the
// office is partisan is not known here.
function toRankableOffice(row: CurrentTermRow, today: string): StateRankableElection {
  return {
    race_type: "office",
    discovery_contest_family: row.discovery_contest_family,
    official_ballot_title: row.office_name,
    election_stage: "general",
    election_date: today,
    is_partisan: null,
    district: {
      id: row.district_id,
      district_type: row.district_type,
      geoid_compact: row.geoid_compact,
      name: row.district_name,
      state: row.state,
      state_fips: row.state_fips,
      representation_power_score: null,
      population: null,
    },
    office: {
      id: row.office_id,
      scope: row.office_scope,
      canonical_name: row.office_name,
      summary: row.office_summary,
    },
  };
}

// Current officials for an address's districts: one entry per office and
// district, in the state's ballot order, each with its holders. A confirmed
// vacancy is a holder with vacancy: true and no candidate. A term whose
// candidate was deleted or merged is skipped.
export async function lookupCurrentOfficialsByDistrictIds(
  db: Queryable,
  districtIds: readonly string[],
  now: Date = new Date()
): Promise<CurrentOfficialsEntry[]> {
  if (districtIds.length === 0) {
    return [];
  }

  const result = await db.query<CurrentTermRow>(
    `
      SELECT
        o.id AS office_id,
        o.canonical_name AS office_name,
        o.scope AS office_scope,
        o.summary AS office_summary,
        -- The contest family of this office's latest election in this
        -- district. The ballot rank reads it to put U.S. Senate with the
        -- federal offices and judges in the state's judicial slot; an office
        -- with no election on file ranks by its scope alone.
        (
          SELECT e.discovery_contest_family
          FROM public.elections AS e
          WHERE e.office_id = t.office_id
            AND e.district_id = t.district_id
            AND e.discovery_contest_family IS NOT NULL
          ORDER BY e.election_date DESC
          LIMIT 1
        ) AS discovery_contest_family,
        d.id AS district_id,
        d.name AS district_name,
        d.district_type,
        d.geoid_compact,
        d.state,
        d.state_fips,
        t.seat_label,
        c.id AS candidate_id,
        COALESCE(NULLIF(trim(c.display_name), ''), trim(c.first_name || ' ' || c.last_name)) AS name,
        c.party,
        t.is_vacancy
      FROM public.officeholder_terms AS t
      JOIN public.offices AS o
        ON o.id = t.office_id
      JOIN public.districts AS d
        ON d.id = t.district_id
      LEFT JOIN public.candidates AS c
        ON c.id = t.candidate_id
        AND c.deleted_at IS NULL
        AND c.merged_into_candidate_id IS NULL
      WHERE t.district_id = ANY($1::uuid[])
        AND t.term_start <= $2::timestamptz
        AND $2::timestamptz < t.term_end
        -- A vacancy has no candidate; any other term needs a live one.
        AND (t.is_vacancy OR c.id IS NOT NULL)
    `,
    [districtIds, now.toISOString()]
  );

  const today = now.toISOString().slice(0, 10);
  const groups = new Map<string, { rank: number; withinTierRank: number; entry: CurrentOfficialsEntry }>();
  for (const row of result.rows) {
    const key = `${row.office_id}:${row.district_id}`;
    let group = groups.get(key);
    if (!group) {
      const rankable = toRankableOffice(row, today);
      group = {
        // The same two ranks the ballot sorts races by: the state's contest
        // order, then the state's ladder inside the statewide executives
        // (Governor first). No county context is passed, so the few
        // county-specific orders do not apply.
        rank: stateBallotContestRank(rankable),
        withinTierRank: withinTierOfficeRank(rankable),
        entry: {
          office_id: row.office_id,
          office_name: row.office_name,
          district_id: row.district_id,
          district_name: row.district_name,
          district_type: row.district_type,
          holders: [],
        },
      };
      groups.set(key, group);
    }
    group.entry.holders.push(toHolder(row));
  }

  // Ballot rank, then the within-tier ladder, then office name (the ballot's
  // own title tie-break), then district name for the same office in two
  // districts.
  return [...groups.values()]
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.withinTierRank - b.withinTierRank ||
        a.entry.office_name.localeCompare(b.entry.office_name, "en") ||
        a.entry.district_name.localeCompare(b.entry.district_name, "en")
    )
    .map(({ entry }) => ({ ...entry, holders: entry.holders.sort(compareHolders) }));
}

// The office page: office name and summary plus the current official(s) of
// one office in one district. null = the office or the district does not
// exist. An existing pair with no current terms has an empty holders list.
export async function lookupOfficeOfficials(
  db: Queryable,
  officeId: string,
  districtId: string,
  now: Date = new Date()
): Promise<OfficeOfficialsResult | null> {
  const officeResult = await db.query<OfficeDistrictRow>(
    `
      SELECT
        o.id AS office_id,
        o.canonical_name AS office_name,
        o.summary AS office_summary,
        d.id AS district_id,
        d.name AS district_name
      FROM public.offices AS o
      CROSS JOIN public.districts AS d
      WHERE o.id = $1::uuid
        AND d.id = $2::uuid
    `,
    [officeId, districtId]
  );
  const office = officeResult.rows[0];
  if (!office) {
    return null;
  }

  const holderResult = await db.query<HolderRow>(
    `
      SELECT
        t.seat_label,
        c.id AS candidate_id,
        COALESCE(NULLIF(trim(c.display_name), ''), trim(c.first_name || ' ' || c.last_name)) AS name,
        c.party,
        t.is_vacancy
      FROM public.officeholder_terms AS t
      LEFT JOIN public.candidates AS c
        ON c.id = t.candidate_id
        AND c.deleted_at IS NULL
        AND c.merged_into_candidate_id IS NULL
      WHERE t.office_id = $1::uuid
        AND t.district_id = $2::uuid
        AND t.term_start <= $3::timestamptz
        AND $3::timestamptz < t.term_end
        AND (t.is_vacancy OR c.id IS NOT NULL)
    `,
    [officeId, districtId, now.toISOString()]
  );

  return {
    office_id: office.office_id,
    office_name: office.office_name,
    office_summary: office.office_summary,
    district_id: office.district_id,
    district_name: office.district_name,
    holders: holderResult.rows.map(toHolder).sort(compareHolders),
  };
}
