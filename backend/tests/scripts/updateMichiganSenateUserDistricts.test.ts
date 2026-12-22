import { describe, expect, it, vi } from "vitest";

import {
  buildNewSenateIndex,
  type MichiganBlockFiles,
  parseMichiganBlockCodes,
  provenNewSenate,
  REDRAWN_SENATE_GEOIDS,
  updateMichiganSenateUserDistricts,
} from "../../src/scripts/updateMichiganSenateUserDistricts.js";

type Block = { old: string; new: string; house: string; place?: string; school?: string; county?: string };

// One block per redrawn district that changes hands, so the files pass the
// "exactly these districts changed" check; each sits in its own State House
// district, away from the blocks under test.
const FILLER: Block[] = REDRAWN_SENATE_GEOIDS.map((geoid, index) => ({
  old: geoid.slice(2),
  new: "038",
  house: String(900 + index),
}));

function blockFiles(blocks: Block[]): MichiganBlockFiles {
  const all = [...blocks, ...FILLER].map((block, index) => ({
    ...block,
    geoid: `26${block.county ?? "163"}${String(index).padStart(10, "0")}`,
  }));
  const codes = (pick: (block: Block) => string) => new Map(all.map((block) => [block.geoid, pick(block)]));
  return {
    oldSenate: codes((block) => block.old),
    newSenate: codes((block) => block.new),
    house: codes((block) => block.house),
    place: codes((block) => block.place ?? ""),
    school: codes((block) => block.school ?? ""),
  };
}

const DETROIT = { senate: "26008", house: "26008", county: "26163", place: "2622000", school: "2601103" };

describe("parseMichiganBlockCodes", () => {
  it("reads Michigan's rows from the equivalency and the assignment layouts", () => {
    const national = "GEOID,STATEFP,COUNTYFP,TRACTCE,BLOCKCE,SLDUST\r\n260010001001000,26,001,000100,1000,036\r\n270010001001000,27,001,000100,1000,010\r\n";
    expect([...parseMichiganBlockCodes(national)]).toEqual([["260010001001000", "036"]]);
    const assignments = "BLOCKID|PLACEFP\r\n260010001001000|49450\r\n260010001001001|\r\n";
    expect([...parseMichiganBlockCodes(assignments)]).toEqual([
      ["260010001001000", "49450"],
      ["260010001001001", ""],
    ]);
  });

  it("refuses a file without Michigan blocks", () => {
    expect(() => parseMichiganBlockCodes("GEOID,SLDUST\n")).toThrow("no Michigan blocks");
  });
});

describe("provenNewSenate", () => {
  const block = { old: "008", new: "003", house: "008", place: "22000", school: "01103" };

  it("names the new district when every matching block is in it", () => {
    const index = buildNewSenateIndex(blockFiles([block, block]));
    expect(provenNewSenate(index, DETROIT)).toBe("26003");
  });

  it("is unknown when one matching block is in another district", () => {
    const index = buildNewSenateIndex(blockFiles([block, { ...block, new: "010" }]));
    expect(provenNewSenate(index, DETROIT)).toBeNull();
  });

  it.each([
    ["county", { county: "125" }],
    ["city", { place: "76460" }],
    ["school district", { school: "34470" }],
    ["State House district", { house: "009" }],
  ])("uses the %s to rule blocks out", (_name, elsewhere) => {
    const index = buildNewSenateIndex(blockFiles([block, { ...block, new: "010", ...elsewhere }]));
    expect(provenNewSenate(index, DETROIT)).toBe("26003");
  });

  it("does not read a missing city or school district as proof of being outside one", () => {
    const index = buildNewSenateIndex(blockFiles([block, { ...block, place: "", school: "", new: "010" }]));
    expect(provenNewSenate(index, { ...DETROIT, place: null })).toBe("26003");
    expect(provenNewSenate(index, { ...DETROIT, place: null, school: null })).toBeNull();
  });

  it("is unknown for a combination the map does not have, or without a county or State House district", () => {
    const index = buildNewSenateIndex(blockFiles([block]));
    expect(provenNewSenate(index, { ...DETROIT, house: "26077" })).toBeNull();
    expect(provenNewSenate(index, { ...DETROIT, house: null })).toBeNull();
    expect(provenNewSenate(index, { ...DETROIT, county: null })).toBeNull();
  });
});

describe("buildNewSenateIndex", () => {
  it("refuses files that change other districts than the redrawn ones", () => {
    expect(() => buildNewSenateIndex(blockFiles([{ old: "021", new: "022", house: "077" }]))).toThrow("26021");
  });

  it("refuses files that do not cover the same blocks", () => {
    const files = blockFiles([]);
    expect(() => buildNewSenateIndex({ ...files, house: new Map() })).toThrow("missing from the house file");
  });
});

describe("updateMichiganSenateUserDistricts", () => {
  const index = buildNewSenateIndex(blockFiles([{ old: "008", new: "003", house: "008", place: "22000", school: "01103" }]));

  function client(inForce: boolean) {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("AS in_force")) {
        return { rows: [{ in_force: inForce }] };
      }
      return { rows: sql.includes("user_district_id") ? [{ ...DETROIT, user_district_id: "row-1", user_id: "user-1" }] : [] };
    });
    return { query, sql: () => query.mock.calls.map(([sql]) => sql) };
  }

  it("writes nothing in a dry run", async () => {
    const db = client(false);
    const result = await updateMichiganSenateUserDistricts({ query: db.query } as never, index, false);
    expect(result).toMatchObject({ applied: false, moved: 1, changes: [{ user_id: "user-1", from: "26008", to: "26003" }] });
    expect(db.sql().some((sql) => /INSERT|DELETE|UPDATE/.test(sql))).toBe(false);
    expect(db.sql().at(-1)).toBe("ROLLBACK");
  });

  it("refuses to apply before the new lines are in force", async () => {
    const db = client(false);
    await expect(updateMichiganSenateUserDistricts({ query: db.query } as never, index, true)).rejects.toThrow("not in force");
    expect(db.sql().at(-1)).toBe("ROLLBACK");
  });
});
