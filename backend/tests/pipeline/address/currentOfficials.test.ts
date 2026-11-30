import { describe, expect, it, vi } from "vitest";

import { lookupBallotSummariesByDistrictIds } from "../../../src/pipeline/address/ballotLookup.js";
import {
  lookupCurrentOfficialsByDistrictIds,
  lookupOfficeOfficials,
} from "../../../src/pipeline/address/currentOfficials.js";

const now = new Date("2027-02-01T12:00:00.000Z");

const statewideId = "11111111-1111-4111-8111-111111111111";
const houseDistrictId = "22222222-2222-4222-8222-222222222222";
const cityId = "33333333-3333-4333-8333-333333333333";
const wardId = "44444444-4444-4444-8444-444444444444";
const senateOfficeId = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
const houseOfficeId = "aaaaaaaa-aaaa-4aaa-8aaa-000000000002";
const councilOfficeId = "aaaaaaaa-aaaa-4aaa-8aaa-000000000003";
const seniorSenatorId = "cccccccc-cccc-4ccc-8ccc-000000000001";
const juniorSenatorId = "cccccccc-cccc-4ccc-8ccc-000000000002";
const houseMemberId = "cccccccc-cccc-4ccc-8ccc-000000000003";

function officeIdFor(index: number): string {
  return `bbbbbbbb-bbbb-4bbb-8bbb-${index.toString().padStart(12, "0")}`;
}

// One row of the current-terms query. Defaults to a U.S. Senate seat on the
// statewide district.
function termRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    office_id: senateOfficeId,
    office_name: "U.S. Senator",
    office_scope: "statewide",
    office_summary: "Votes on federal laws.",
    discovery_contest_family: "us_senate",
    district_id: statewideId,
    district_name: "North Carolina",
    district_type: "statewide",
    geoid_compact: "37",
    state: "NC",
    state_fips: "37",
    seat_label: "",
    candidate_id: seniorSenatorId,
    name: "Alex Rivera",
    party: "Republican",
    is_vacancy: false,
    ...overrides,
  };
}

describe("lookupCurrentOfficialsByDistrictIds", () => {
  it("returns no officials without querying for an empty district ID list", async () => {
    const query = vi.fn();

    await expect(lookupCurrentOfficialsByDistrictIds({ query } as never, [], now)).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("asks only for terms current at the given time, so expired and future terms are excluded", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });

    await lookupCurrentOfficialsByDistrictIds({ query } as never, [statewideId, houseDistrictId], now);

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] ?? [];
    expect(sql).toContain("t.district_id = ANY($1::uuid[])");
    expect(sql).toContain("t.term_start <= $2::timestamptz");
    expect(sql).toContain("$2::timestamptz < t.term_end");
    expect(params).toEqual([[statewideId, houseDistrictId], "2027-02-01T12:00:00.000Z"]);
  });

  it("skips terms whose candidate is deleted or merged", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });

    await lookupCurrentOfficialsByDistrictIds({ query } as never, [statewideId], now);

    const sql = query.mock.calls[0]?.[0];
    expect(sql).toContain("c.deleted_at IS NULL");
    expect(sql).toContain("c.merged_into_candidate_id IS NULL");
    expect(sql).toContain("(t.is_vacancy OR c.id IS NOT NULL)");
  });

  it("groups by office and district, listing both senators under one office", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        termRow({ seat_label: "Class 3", candidate_id: juniorSenatorId, name: "Jordan Lee", party: "Democratic" }),
        termRow({
          office_id: houseOfficeId,
          office_name: "U.S. Representative",
          office_scope: "us_house",
          discovery_contest_family: "non_judicial_office",
          district_id: houseDistrictId,
          district_name: "Congressional District 4",
          district_type: "us_house",
          geoid_compact: "3704",
          candidate_id: houseMemberId,
          name: "Sam Carter",
          party: "Democratic",
        }),
        termRow({ seat_label: "Class 2" }),
      ],
    });

    const officials = await lookupCurrentOfficialsByDistrictIds(
      { query } as never,
      [statewideId, houseDistrictId],
      now
    );

    expect(officials).toEqual([
      {
        office_id: senateOfficeId,
        office_name: "U.S. Senator",
        district_id: statewideId,
        district_name: "North Carolina",
        district_type: "statewide",
        holders: [
          {
            seat_label: "Class 2",
            candidate_id: seniorSenatorId,
            name: "Alex Rivera",
            party: "Republican",
            vacancy: false,
          },
          {
            seat_label: "Class 3",
            candidate_id: juniorSenatorId,
            name: "Jordan Lee",
            party: "Democratic",
            vacancy: false,
          },
        ],
      },
      {
        office_id: houseOfficeId,
        office_name: "U.S. Representative",
        district_id: houseDistrictId,
        district_name: "Congressional District 4",
        district_type: "us_house",
        holders: [
          {
            seat_label: "",
            candidate_id: houseMemberId,
            name: "Sam Carter",
            party: "Democratic",
            vacancy: false,
          },
        ],
      },
    ]);
  });

  it("keeps the same office in two districts as two entries", async () => {
    const council = {
      office_id: councilOfficeId,
      office_name: "City Council Member",
      office_scope: "place",
      discovery_contest_family: null,
    };
    const query = vi.fn().mockResolvedValue({
      rows: [
        termRow({ ...council, district_id: wardId, district_name: "Ward 3", district_type: "local_special" }),
        termRow({ ...council, district_id: cityId, district_name: "Durham", district_type: "place" }),
      ],
    });

    const officials = await lookupCurrentOfficialsByDistrictIds({ query } as never, [cityId, wardId], now);

    expect(officials.map((entry) => [entry.office_name, entry.district_name])).toEqual([
      ["City Council Member", "Durham"],
      ["City Council Member", "Ward 3"],
    ]);
  });

  it("shows a vacancy as a holder with no candidate", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [termRow({ candidate_id: null, name: null, party: null, is_vacancy: true })],
    });

    const officials = await lookupCurrentOfficialsByDistrictIds({ query } as never, [statewideId], now);

    expect(officials[0]?.holders).toEqual([
      { seat_label: "", candidate_id: null, name: null, party: null, vacancy: true },
    ]);
  });

  it("sorts holders by seat label, then name", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        termRow({ seat_label: "Seat 10", name: "Ann Able" }),
        termRow({ seat_label: "Seat 2", name: "Zed Young" }),
        termRow({ seat_label: "Seat 1", name: "Max Moore" }),
        termRow({ seat_label: "Seat 2", name: "Bea Brown" }),
      ],
    });

    const officials = await lookupCurrentOfficialsByDistrictIds({ query } as never, [statewideId], now);

    expect(officials[0]?.holders.map((holder) => [holder.seat_label, holder.name])).toEqual([
      ["Seat 1", "Max Moore"],
      ["Seat 2", "Bea Brown"],
      ["Seat 2", "Zed Young"],
      ["Seat 10", "Ann Able"],
    ]);
  });

  it("orders offices the way the state's ballot orders races", async () => {
    const office = (index: number, name: string, scope: string, family: string | null = "non_judicial_office") =>
      termRow({
        office_id: officeIdFor(index),
        office_name: name,
        office_scope: scope,
        discovery_contest_family: family,
        district_type: scope,
      });
    const query = vi.fn().mockResolvedValue({
      rows: [
        office(1, "County Commissioner", "county"),
        office(2, "Supreme Court Associate Justice", "statewide", "judicial_office"),
        office(3, "Commissioner of Insurance", "statewide"),
        office(4, "School Board Member", "school_unified"),
        office(5, "U.S. Senator", "statewide", "us_senate"),
        office(6, "Mayor", "place"),
        office(7, "State Representative", "state_lower"),
        // No election on file for this office: still a statewide executive.
        office(8, "Attorney General", "statewide", null),
        office(9, "U.S. Representative", "us_house"),
        office(10, "State Senator", "state_upper"),
        office(11, "Governor", "statewide"),
        office(12, "District Court Judge", "county", "judicial_office"),
        office(13, "State Auditor", "statewide"),
      ],
    });

    const officials = await lookupCurrentOfficialsByDistrictIds({ query } as never, [statewideId], now);

    // North Carolina: the Council of State in its own order (Governor first,
    // not alphabetical), appellate courts before the legislature, trial
    // courts between the state house and the county.
    expect(officials.map((entry) => entry.office_name)).toEqual([
      "U.S. Senator",
      "U.S. Representative",
      "Governor",
      "Attorney General",
      "State Auditor",
      "Commissioner of Insurance",
      "Supreme Court Associate Justice",
      "State Senator",
      "State Representative",
      "District Court Judge",
      "County Commissioner",
      "Mayor",
      "School Board Member",
    ]);
  });
});

describe("lookupOfficeOfficials", () => {
  const officeRow = {
    office_id: senateOfficeId,
    office_name: "U.S. Senator",
    office_summary: "Votes on federal laws.",
    district_id: statewideId,
    district_name: "North Carolina",
  };

  it("returns null without loading holders when the office or district does not exist", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [] });

    await expect(lookupOfficeOfficials({ query } as never, senateOfficeId, statewideId, now)).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[1]).toEqual([senateOfficeId, statewideId]);
  });

  it("returns the office with its current holders", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [officeRow] })
      .mockResolvedValueOnce({
        rows: [
          {
            seat_label: "Class 3",
            candidate_id: juniorSenatorId,
            name: "Jordan Lee",
            party: "Democratic",
            is_vacancy: false,
          },
          {
            seat_label: "Class 2",
            candidate_id: null,
            name: null,
            party: null,
            is_vacancy: true,
          },
        ],
      });

    const result = await lookupOfficeOfficials({ query } as never, senateOfficeId, statewideId, now);

    expect(result).toEqual({
      office_id: senateOfficeId,
      office_name: "U.S. Senator",
      office_summary: "Votes on federal laws.",
      district_id: statewideId,
      district_name: "North Carolina",
      holders: [
        { seat_label: "Class 2", candidate_id: null, name: null, party: null, vacancy: true },
        {
          seat_label: "Class 3",
          candidate_id: juniorSenatorId,
          name: "Jordan Lee",
          party: "Democratic",
          vacancy: false,
        },
      ],
    });
    const [sql, params] = query.mock.calls[1] ?? [];
    expect(sql).toContain("t.term_start <= $3::timestamptz");
    expect(sql).toContain("$3::timestamptz < t.term_end");
    expect(params).toEqual([senateOfficeId, statewideId, "2027-02-01T12:00:00.000Z"]);
  });

  it("returns an empty holders list for an existing office and district with no current terms", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [officeRow] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(lookupOfficeOfficials({ query } as never, senateOfficeId, statewideId, now)).resolves.toEqual({
      office_id: senateOfficeId,
      office_name: "U.S. Senator",
      office_summary: "Votes on federal laws.",
      district_id: statewideId,
      district_name: "North Carolina",
      holders: [],
    });
  });
});

describe("lookupBallotSummariesByDistrictIds officials", () => {
  it("returns officials when no election is upcoming, as the last query", async () => {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => ({
      rows: sql.includes("public.officeholder_terms") ? [termRow()] : [],
    }));

    const summary = await lookupBallotSummariesByDistrictIds({ query } as never, [statewideId]);

    expect(summary.elections).toEqual([]);
    expect(summary.officials.map((entry) => entry.office_name)).toEqual(["U.S. Senator"]);
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[2]?.[0]).toContain("public.officeholder_terms");
    expect(query.mock.calls[2]?.[1]?.[0]).toEqual([statewideId]);
  });

  it("loads officials after every other query when the ballot has races", async () => {
    const electionRow = {
      election_id: "55555555-5555-4555-8555-555555555555",
      district_id: statewideId,
      district_type: "local_special",
      district_name: "Mountain View-Los Altos Union High School District",
      state: "CA",
      race_type: "office",
      official_ballot_title: "Governing Board Member, Trustee Area 3",
      election_date: "2026-11-03",
      election_stage: "general",
      is_partisan: false,
      sources: [],
      office_id: officeIdFor(1),
      office_scope: "local_special",
      office_canonical_name: "School Board Member",
      office_summary: "School board duties",
      candidate_count: 0,
    };
    const query = vi.fn(async (sql: string, _params?: unknown[]) => ({
      rows: sql.includes("office.scope AS office_scope")
        ? [electionRow]
        : sql.includes("public.officeholder_terms")
          ? [termRow()]
          : [],
    }));

    const summary = await lookupBallotSummariesByDistrictIds({ query } as never, [statewideId]);

    expect(summary.elections).toHaveLength(1);
    expect(summary.officials).toHaveLength(1);
    const officialsCalls = query.mock.calls.filter(([sql]) => sql.includes("public.officeholder_terms"));
    expect(officialsCalls).toHaveLength(1);
    expect(query.mock.calls.at(-1)?.[0]).toContain("public.officeholder_terms");
  });
});
