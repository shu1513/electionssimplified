import { describe, expect, it, vi } from "vitest";

// Stand-in for the ward geography rules, so the test does not depend on the
// real ward geoid format: rows whose geoid starts "council:" are wards of one
// body, and the body is ambiguous when more than one of them is resolved.
vi.mock("../../../src/pipeline/address/localSpecialDistrictEligibility.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  localSpecialBodyKey: (geoidCompact: string) => (geoidCompact.startsWith("council:") ? "council" : null),
  ambiguousLocalSpecialBodies: (rows: readonly { geoid_compact: string }[]) =>
    new Set(rows.filter((row) => row.geoid_compact.startsWith("council:")).length > 1 ? ["council"] : []),
}));

import { lookupBallotSummariesByDistrictIds } from "../../../src/pipeline/address/ballotLookup.js";

const cityId = "33333333-3333-4333-8333-333333333333";
const wardOneId = "44444444-4444-4444-8444-000000000001";
const wardTwoId = "44444444-4444-4444-8444-000000000002";

function districtRow(id: string, districtType: string, geoidCompact: string, name: string) {
  return {
    id,
    district_type: districtType,
    geoid_compact: geoidCompact,
    name,
    state: "NC",
    state_fips: "37",
    representation_power_score: null,
  };
}

const city = districtRow(cityId, "place", "3719000", "Durham");
const wardOne = districtRow(wardOneId, "local_special", "council:1", "Ward 1");
const wardTwo = districtRow(wardTwoId, "local_special", "council:2", "Ward 2");

// First query = the resolved district rows; every later query answers empty,
// so the lookup takes the no-elections path and the officials query is third.
function queryWithDistricts(rows: unknown[]) {
  return vi.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce({ rows });
}

describe("lookupBallotSummariesByDistrictIds officials on a shared ward line", () => {
  it("leaves out both sibling wards when the address resolves to both", async () => {
    const query = queryWithDistricts([city, wardOne, wardTwo]);

    await lookupBallotSummariesByDistrictIds({ query } as never, [cityId, wardOneId, wardTwoId]);

    expect(query.mock.calls[2]?.[0]).toContain("public.officeholder_terms");
    expect(query.mock.calls[2]?.[1]?.[0]).toEqual([cityId]);
  });

  it("keeps the ward when the address resolves to one ward only", async () => {
    const query = queryWithDistricts([city, wardOne]);

    await lookupBallotSummariesByDistrictIds({ query } as never, [cityId, wardOneId]);

    expect(query.mock.calls[2]?.[0]).toContain("public.officeholder_terms");
    expect(query.mock.calls[2]?.[1]?.[0]).toEqual([cityId, wardOneId]);
  });
});
