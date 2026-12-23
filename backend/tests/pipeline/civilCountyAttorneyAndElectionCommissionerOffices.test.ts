import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { OfficeMatcher } from "../../src/pipeline/elections/officeMatcher.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const MIGRATION_400_SQL = read(
  "../../../db/migrations/400_add_civil_county_attorney_and_election_commissioner_offices.sql"
);
const SEED_OFFICES_TS = read("../../src/scripts/seedOffices.ts");
const SEED_AREAS_SQL = read("../../../db/seeds/office_research_areas_v1.sql");

const OFFICES = [
  { id: "office-civil", canonical_name: "County Attorney (Civil Cases)" },
  { id: "office-da", canonical_name: "District Attorney" },
  { id: "office-election", canonical_name: "Election Commissioner" },
  { id: "office-commissioner", canonical_name: "County Commissioner" },
];
const ALIASES = [
  { office_id: "office-da", normalized_alias: "county attorney" },
  { office_id: "office-election", normalized_alias: "election commissioner" },
  { office_id: "office-election", normalized_alias: "city commissioner" },
];

async function officeFor(state: string, districtName: string, officialBallotTitle: string): Promise<string | null> {
  const query = vi.fn(async (sql: string) =>
    sql.includes("FROM public.office_title_aliases") ? { rows: ALIASES } : { rows: OFFICES }
  );
  const result = await new OfficeMatcher({ query } as never).resolve({
    scope: "county",
    state,
    districtName,
    officialBallotTitle,
    discoveryContestFamily: "non_judicial_office",
  });
  return result.officeId;
}

describe("migration 400", () => {
  it("adds offices and aliases that the seed files carry too, so a reseed keeps them", () => {
    for (const name of ["County Attorney (Civil Cases)", "Election Commissioner"]) {
      expect(MIGRATION_400_SQL).toContain(`'${name}'`);
      expect(SEED_OFFICES_TS).toContain(`canonicalName: "${name}"`);
      expect(SEED_AREAS_SQL).toContain(`('county', '${name}', ARRAY[`);
    }
    for (const alias of ["Election Commissioner", "City Commissioner"]) {
      expect(SEED_OFFICES_TS).toContain(
        `scope: "county",\n    officeCanonicalName: "Election Commissioner",\n    aliasText: "${alias}",`
      );
    }
  });
});

describe("civil county attorney", () => {
  it("takes Harris County's title and leaves every other county attorney a prosecutor", async () => {
    expect(await officeFor("TX", "Harris County, Texas", "County Attorney - Unexpired Term")).toBe("office-civil");
    expect(await officeFor("TX", "Harris County, Texas", "Harris County Attorney")).toBe("office-civil");
    expect(await officeFor("TX", "Harris County, Texas", "District Attorney")).toBe("office-da");
    expect(await officeFor("TX", "Harrison County, Texas", "County Attorney")).toBe("office-da");
    expect(
      await officeFor(
        "IN",
        "Kosciusko County, Indiana",
        "Prosecuting Attorney, Kosciusko County, 54th Judicial Circuit"
      )
    ).not.toBe("office-civil");
    expect(await officeFor("MN", "Hennepin County, Minnesota", "County Attorney")).toBe("office-da");
  });
});

describe("election commissioner", () => {
  it("takes Philadelphia's City Commissioner, not County Commissioner", async () => {
    expect(await officeFor("PA", "Philadelphia County, Pennsylvania", "City Commissioner")).toBe("office-election");
    expect(await officeFor("PA", "Bucks County, Pennsylvania", "County Commissioner")).toBe("office-commissioner");
  });
});
