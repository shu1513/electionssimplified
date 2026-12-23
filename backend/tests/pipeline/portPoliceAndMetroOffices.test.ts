import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { OfficeMatcher } from "../../src/pipeline/elections/officeMatcher.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const MIGRATION_403_SQL = read("../../../db/migrations/403_add_port_police_and_metro_offices.sql");
const SEED_OFFICES_TS = read("../../src/scripts/seedOffices.ts");
const SEED_AREAS_SQL = read("../../../db/seeds/office_research_areas_v1.sql");

const NEW_OFFICES = [
  ["county", "Port Commissioner"],
  ["local_special", "Police Commissioner"],
  ["local_special", "Metro Councilor"],
  ["local_special", "Metro Council President"],
  ["local_special", "Metro Auditor"],
] as const;

async function officeFor(scope: "county" | "local_special", state: string, title: string): Promise<string | null> {
  const offices =
    scope === "county"
      ? ["Port Commissioner", "County Commissioner"]
      : ["Police Commissioner", "Metro Councilor", "Metro Council President", "Metro Auditor", "City Council Member"];
  const aliases = scope === "county" ? ["port commissioner"] : ["police commissioner"];
  const query = vi.fn(async (sql: string) =>
    sql.includes("FROM public.office_title_aliases")
      ? { rows: aliases.map((alias) => ({ office_id: offices[0], normalized_alias: alias })) }
      : { rows: offices.map((name) => ({ id: name, canonical_name: name })) }
  );
  const result = await new OfficeMatcher({ query } as never).resolve({
    scope,
    state,
    districtName: "Test district",
    officialBallotTitle: title,
    ...(scope === "county" ? { discoveryContestFamily: "non_judicial_office" as const } : {}),
  });
  return result.officeId;
}

describe("migration 403", () => {
  it("adds offices that the seed files carry too, with the same three lines of summary", () => {
    for (const [scope, name] of NEW_OFFICES) {
      const summary = MIGRATION_403_SQL.split(`    '${scope}',\n    '${name}',\n    '`)[1]?.split("'\n  )")[0];
      const lines = summary?.replaceAll("''", "'").split("\n") ?? [];
      expect(lines).toHaveLength(3);
      expect(SEED_OFFICES_TS).toContain(
        `scope: "${scope}",\n    canonicalName: "${name}",\n    summary: [\n${lines.map((line) => `      "${line}",\n`).join("")}`
      );
      expect(SEED_AREAS_SQL).toContain(`('${scope}', '${name}', ARRAY[`);
    }
  });
});

describe("port and police commissioners", () => {
  it("match their own titles and leave county commissioners alone", async () => {
    expect(await officeFor("county", "WA", "Port of Seattle, Commissioner Position No. 2")).toBe("Port Commissioner");
    expect(await officeFor("county", "WA", "County Commissioner District 2")).toBe("County Commissioner");
    expect(await officeFor("local_special", "MI", "Board of Police Commissioners District 1")).toBe(
      "Police Commissioner"
    );
  });
});

describe("Oregon Metro offices", () => {
  it("take Oregon Metro titles only", async () => {
    expect(await officeFor("local_special", "OR", "Metro Councilor, District 1")).toBe("Metro Councilor");
    expect(await officeFor("local_special", "OR", "Metro Council President")).toBe("Metro Council President");
    expect(await officeFor("local_special", "OR", "Metro, Auditor")).toBe("Metro Auditor");
    expect(await officeFor("local_special", "OR", "City Councilor, District 1")).toBe("City Council Member");
    expect(await officeFor("local_special", "IN", "Council Member District 6")).toBe("City Council Member");
    expect(await officeFor("local_special", "KY", "Metro Council Member District 1")).toBe("City Council Member");
  });
});
