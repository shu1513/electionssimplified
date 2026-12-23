import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { OfficeMatcher } from "../../src/pipeline/elections/officeMatcher.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const MIGRATION_401_SQL = read("../../../db/migrations/401_add_place_tax_collector_and_jury_commissioner_offices.sql");
const SEED_OFFICES_TS = read("../../src/scripts/seedOffices.ts");
const SEED_AREAS_SQL = read("../../../db/seeds/office_research_areas_v1.sql");

async function officeFor(
  scope: "place" | "county",
  offices: { id: string; canonical_name: string }[],
  aliases: { office_id: string; normalized_alias: string }[],
  officialBallotTitle: string
): Promise<string | null> {
  const query = vi.fn(async (sql: string) =>
    sql.includes("FROM public.office_title_aliases") ? { rows: aliases } : { rows: offices }
  );
  const result = await new OfficeMatcher({ query } as never).resolve({
    scope,
    state: "PA",
    districtName: scope === "place" ? "Port Royal borough, Pennsylvania" : "Juniata County, Pennsylvania",
    officialBallotTitle,
    discoveryContestFamily: "non_judicial_office",
  });
  return result.officeId;
}

describe("migration 401", () => {
  it("adds offices and aliases that the seed files carry too, so a reseed keeps them", () => {
    for (const [scope, name] of [
      ["place", "Tax Collector"],
      ["county", "Jury Commissioner"],
    ]) {
      expect(MIGRATION_401_SQL).toContain(`('${scope}', '${name}', '${name}', '${name?.toLowerCase()}')`);
      expect(SEED_OFFICES_TS).toContain(`scope: "${scope}",\n    canonicalName: "${name}"`);
      expect(SEED_OFFICES_TS).toContain(
        `scope: "${scope}",\n    officeCanonicalName: "${name}",\n    aliasText: "${name}",`
      );
      expect(SEED_AREAS_SQL).toContain(`('${scope}', '${name}', ARRAY[`);
    }
  });

  it("keeps a town's tax collector apart from its treasurer, and jury from county commissioners", async () => {
    const place = [
      { id: "tax", canonical_name: "Tax Collector" },
      { id: "treasurer", canonical_name: "City Treasurer" },
    ];
    const placeAliases = [{ office_id: "tax", normalized_alias: "tax collector" }];
    expect(await officeFor("place", place, placeAliases, "Tax Collector")).toBe("tax");
    expect(await officeFor("place", place, placeAliases, "City Treasurer")).toBe("treasurer");

    const county = [
      { id: "jury", canonical_name: "Jury Commissioner" },
      { id: "commissioner", canonical_name: "County Commissioner" },
    ];
    const countyAliases = [{ office_id: "jury", normalized_alias: "jury commissioner" }];
    expect(await officeFor("county", county, countyAliases, "Jury Commissioner")).toBe("jury");
    expect(await officeFor("county", county, countyAliases, "County Commissioner")).toBe("commissioner");
  });
});
