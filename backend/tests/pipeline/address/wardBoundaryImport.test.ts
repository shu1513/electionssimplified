import { describe, expect, it, vi } from "vitest";

import {
  fetchWardLayer,
  importWardBoundaries,
  matchSeat,
  parseWardBoundaryImport,
  planWardElections,
  seatPattern,
  wardDistrictKey,
  wardDistrictName,
} from "../../../src/pipeline/address/wardBoundaryImport.js";
import { pointInVerifiedLocalBoundary } from "../../../src/pipeline/address/localSpecialDistrictEligibility.js";

const square = (index: number) => {
  const lon = -97.8 + index * 0.02;
  return {
    type: "Polygon",
    coordinates: [[[lon, 30.2], [lon + 0.01, 30.2], [lon + 0.01, 30.21], [lon, 30.21], [lon, 30.2]]],
  };
};

const payload = (overrides: Record<string, unknown> = {}) => ({
  state: "TX",
  jurisdiction: { district_type: "place", geoid_compact: "4805000", name: "Austin city, Texas" },
  body_key: "TX:AUSTIN:CC",
  seat_name_template: "Austin City Council District {seat}",
  boundary_vintage: "2021 redistricting (2020 census)",
  eligibility_source_url: "https://www.austintexas.gov/department/city-council",
  review_note: "Official single-member district layer from the City of Austin; each district's voters elect its member.",
  source: { kind: "arcgis", url: "https://gis.example.gov/arcgis/rest/services/Council/FeatureServer/0", seat_field: "DISTRICT" },
  seats: [{ seat: "1", source_value: "1" }, { seat: "2", source_value: "2" }, { seat: "10", source_value: "10" }],
  expected_source_sha256: null,
  ...overrides,
});

const featureCollection = (values: string[]) => ({
  type: "FeatureCollection",
  features: values.map((value, index) => ({
    type: "Feature",
    properties: { DISTRICT: Number(value), OBJECTID: index },
    geometry: square(index),
  })),
});

const fetchOk = (body: unknown) => vi.fn(async () => ({ ok: true, status: 200, json: async () => body }));

describe("ward boundary payload", () => {
  it("parses seats, keys and names", () => {
    const parsed = parseWardBoundaryImport(payload());
    expect(parsed.seats).toEqual([
      { seat: "1", source_values: ["1"] },
      { seat: "2", source_values: ["2"] },
      { seat: "10", source_values: ["10"] },
    ]);
    expect(parsed.source.match).toEqual({ field: "DISTRICT", values: ["1", "2", "10"] });
    expect(parsed.edge_margin_meters).toBe(25);
    expect(parsed.from_election_date).toBe("2026-11-01");
    expect(wardDistrictKey(parsed.body_key, "10")).toBe("TX:AUSTIN:CC:10");
    expect(wardDistrictName(parsed.seat_name_template, "10")).toBe("Austin City Council District 10");
  });

  it("combines several source values into one seat as a dissolved layer", () => {
    const parsed = parseWardBoundaryImport(payload({
      seats: [{ seat: "1", source_values: ["1", "2"] }, { seat: "2", source_value: "3" }],
    }));
    expect(parsed.source.dissolve).toBe(true);
    expect(parsed.source.match.values).toEqual(["1", "2", "3"]);
  });

  it("rejects a non-government eligibility host unless flagged as the official site", () => {
    expect(() => parseWardBoundaryImport(payload({ eligibility_source_url: "https://www.tulsacouncil.org/about" })))
      .toThrow("eligibility_source_url");
    expect(parseWardBoundaryImport(payload({
      eligibility_source_url: "https://www.tulsacouncil.org/about",
      eligibility_source_is_official_site: true,
    })).eligibility_source_url).toBe("https://www.tulsacouncil.org/about");
  });

  it("rejects malformed keys, seats and margins", () => {
    expect(() => parseWardBoundaryImport(payload({ body_key: "CA:AUSTIN:CC" }))).toThrow("start with the state code");
    expect(() => parseWardBoundaryImport(payload({ seats: [{ seat: "W2", source_value: "2" }] }))).toThrow("seats[0].seat");
    expect(() => parseWardBoundaryImport(payload({ seats: [{ seat: "1", source_value: "1" }, { seat: "1", source_value: "2" }] })))
      .toThrow("repeat a seat label");
    expect(() => parseWardBoundaryImport(payload({ edge_margin_meters: 30 }))).toThrow("edge_margin_meters");
    expect(() => parseWardBoundaryImport(payload({ seat_name_template: "Austin City Council District" }))).toThrow("{seat}");
  });
});

describe("seats that go by a letter or a name", () => {
  const named = (overrides: Record<string, unknown> = {}) => payload({
    named_seats: true,
    office: "City Council Member",
    seats: [{ seat: "North", source_value: "North" }, { seat: "Northeast", source_value: "Northeast" }, { seat: "Southern Inside", source_value: "SI" }],
    ...overrides,
  });

  it("keeps the name for display and a plain key", () => {
    const parsed = parseWardBoundaryImport(named({ seat_name_template: "Austin City Council {seat} Ward" }));
    expect(parsed.seats.map((entry) => entry.seat)).toEqual(["North", "Northeast", "Southern Inside"]);
    expect(wardDistrictKey(parsed.body_key, "Southern Inside")).toBe("TX:AUSTIN:CC:SOUTHERN-INSIDE");
    expect(wardDistrictName(parsed.seat_name_template, "Northeast")).toBe("Austin City Council Northeast Ward");
  });

  it("needs an office, plain words, and distinct names", () => {
    expect(() => parseWardBoundaryImport(named({ office: undefined }))).toThrow("named_seats needs");
    expect(() => parseWardBoundaryImport(named({ seats: [{ seat: "A:1", source_value: "A" }] }))).toThrow("plain words");
    expect(() => parseWardBoundaryImport(named({ seats: [{ seat: "East", source_value: "E" }, { seat: "EAST", source_value: "F" }] })))
      .toThrow("repeat a seat label");
    expect(() => parseWardBoundaryImport(payload({ seats: [{ seat: "A", source_value: "A" }] }))).toThrow("must be a number");
  });

  it("matches a title to only its own seat", () => {
    const { seats } = parseWardBoundaryImport(named());
    expect(matchSeat("CITY COUNCIL NORTHEAST WARD", seats)?.seat).toBe("Northeast");
    expect(matchSeat("City Council Member, Ward North", seats)?.seat).toBe("North");
    expect(matchSeat("City Council Member", seats)).toBeNull();
    expect(seatPattern("A").test("COUNTY BOARD OF COMMISSIONERS DISTRICT A")).toBe(true);
    expect(seatPattern("A").test("District Attorney")).toBe(false);
    expect(seatPattern("A").test("Member of a district board")).toBe(false);
    expect(seatPattern("B").test("City Council Member, District: B")).toBe(true);
    expect(seatPattern("North").test("City Council Member, District North-East")).toBe(false);
    expect(seatPattern("North East").test("City Council Member, District North-East")).toBe(true);
  });

  it("reports a title that names a seat the payload does not list", async () => {
    const db = { query: vi.fn(async (sql: string) => ({ rows: sql.includes("FROM public.districts")
      ? [{ id: "city-1", name: "Austin city, Texas" }]
      : ["District A", "District: C", "District North-East", "At-Large"].map((name) => ({
        id: name, official_ballot_title: `City Council ${name}`, official_ballot_title_key: name, election_date: "2026-11-03",
        race_type: "office", office_canonical_name: "City Council Member",
      })) })) };
    const plan = await planWardElections(db as never, parseWardBoundaryImport(named({ seats: [{ seat: "A", source_value: "A" }] })));
    expect(plan.seats[0]?.elections.map((entry) => entry.id)).toEqual(["District A"]);
    expect(plan.unmatched.map((entry) => entry.id)).toEqual(["District: C", "District North-East"]);
  });
});

describe("seat matching", () => {
  it("reads only the exact seat, with leading zeros and letters", () => {
    expect(seatPattern("1").test("City Council Member District 1")).toBe(true);
    expect(seatPattern("1").test("City Council Member District 10")).toBe(false);
    expect(seatPattern("1").test("Board of Education Member, District 1A")).toBe(false);
    expect(seatPattern("1A").test("Board of Education Member, District 1A")).toBe(true);
    expect(seatPattern("1").test("Wake Board of Education District 01")).toBe(true);
    expect(seatPattern("2").test("Las Vegas City Council, Ward 2")).toBe(true);
    expect(seatPattern("3").test("Governing Board Member, Trustee Area 3")).toBe(true);
    expect(seatPattern("11").test("Independent School District No. 11 Board Member")).toBe(false);
  });

  it("reads a Roman numeral in the title as the same seat number", () => {
    const seats = ["1", "2", "3", "4", "5", "6", "9", "10", "14"].map((seat) => ({ seat, source_values: [seat] }));
    expect(matchSeat("Henderson City Council Ward III", seats)?.seat).toBe("3");
    expect(matchSeat("Council Member Ward IV", seats)?.seat).toBe("4");
    expect(matchSeat("Council Member Ward V", seats)?.seat).toBe("5");
    expect(matchSeat("Council Member Ward VI", seats)?.seat).toBe("6");
    expect(matchSeat("Honolulu Councilmember, Dist IX", seats)?.seat).toBe("9");
    expect(matchSeat("Alderman, District XIV", seats)?.seat).toBe("14");
    expect(matchSeat("Milton City Council Ward I Seat I", seats)?.seat).toBe("1");
    expect(matchSeat("Council Member Ward VII", seats)).toBeNull();
    expect(matchSeat("Council Member, District C", seats)).toBeNull();
    expect(seatPattern("1").test("District Attorney")).toBe(false);
    expect(seatPattern("1").test("School District I Board Member")).toBe(false);
    expect(seatPattern("1A").test("Council Member Ward I")).toBe(false);
    expect(() => matchSeat("Council Member Wards, Ward I and Ward 2", seats)).toThrow("more than one seat");
  });

  it("leaves at-large titles and unrelated titles alone", () => {
    const seats = [{ seat: "3", source_values: ["3"] }, { seat: "5", source_values: ["5"] }];
    expect(matchSeat("School Board Member District 3 - At Large", seats)).toBeNull();
    expect(matchSeat("Mayor", seats)).toBeNull();
    expect(matchSeat("City Council Member District 5", seats)?.seat).toBe("5");
    expect(() => matchSeat("Justice of the Peace Ward 3, District 5", seats)).toThrow("more than one seat");
  });
});

describe("ward layer fetch", () => {
  it("builds one boundary per seat and a layer hash", async () => {
    const parsed = parseWardBoundaryImport(payload());
    const layer = await fetchWardLayer(parsed, fetchOk(featureCollection(["1", "2", "10"])));
    expect(layer.boundaries.map((entry) => entry.district_key)).toEqual(["TX:AUSTIN:CC:1", "TX:AUSTIN:CC:2", "TX:AUSTIN:CC:10"]);
    expect(layer.boundaries[0]?.geometry).toEqual(square(0));
    expect(layer.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(layer.sourceUrl).toContain("DISTRICT+IN+%28%271%27%2C%272%27%2C%2710%27%29");
  });

  it("retries with bare numbers when the server rejects quoted values", async () => {
    const parsed = parseWardBoundaryImport(payload());
    const fetchImpl = vi.fn(async (url: URL) => ({
      ok: true,
      status: 200,
      json: async () => (url.searchParams.get("where")?.includes("'")
        ? { error: { code: 400, message: "Failed to execute query." } }
        : featureCollection(["1", "2", "10"])),
    }));
    const layer = await fetchWardLayer(parsed, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(layer.sourceUrl).toContain("DISTRICT+IN+%281%2C2%2C10%29");
    expect(layer.boundaries).toHaveLength(3);
  });

  it("refuses a layer missing a seat", async () => {
    const parsed = parseWardBoundaryImport(payload());
    await expect(fetchWardLayer(parsed, fetchOk(featureCollection(["1", "2"])))).rejects.toThrow("missing: 10");
  });
});

type Call = { sql: string; params: unknown[] };

describe("wards trimmed to another area", () => {
  const box = (west: number, south: number, east: number, north: number) =>
    [[west, south], [east, south], [east, north], [west, north], [west, south]];
  const trimTo = {
    kind: "arcgis", url: "https://gis.example.gov/arcgis/rest/services/Schools/FeatureServer/6", field: "NAME", value: "City Schools",
  };
  const fetchTrimmed = (limit: unknown) => vi.fn(async (url: URL) => ({
    ok: true,
    status: 200,
    json: async () => String(url).includes("/Schools/")
      ? { type: "FeatureCollection", features: [{ type: "Feature", properties: { NAME: "City Schools" }, geometry: limit }] }
      : featureCollection(["1", "2", "10"]),
  }));
  const layerFor = async (limit: unknown) =>
    fetchWardLayer(parseWardBoundaryImport(payload({ trim_to: trimTo })), fetchTrimmed(limit));
  // Covers the west half of ward 1 and all of the other two.
  const twoPieces = { type: "MultiPolygon", coordinates: [[box(-97.81, 30.19, -97.795, 30.22)], [box(-97.785, 30.19, -97.74, 30.22)]] };

  it("keeps only the land inside the area", async () => {
    const [first, second] = (await layerFor(twoPieces)).boundaries;
    const inFirst = (lng: number) => pointInVerifiedLocalBoundary({ lng, lat: 30.205 }, first?.geometry, first?.exclusion_geometry);
    expect(inFirst(-97.798)).toBe(true);
    expect(inFirst(-97.792)).toBe(false);
    // The trimmed line keeps the same 25 m margin as the ward's own lines.
    expect(inFirst(-97.7951)).toBe(false);
    expect(first?.kept_percent).toBe(50);
    expect(first?.geometry).toEqual(square(0));
    expect(second?.kept_percent).toBe(100);
    expect(pointInVerifiedLocalBoundary({ lng: -97.775, lat: 30.205 }, second?.geometry, second?.exclusion_geometry)).toBe(true);
  });

  it("leaves out a hole in the area but keeps an island inside that hole", async () => {
    const [first] = (await layerFor({
      type: "MultiPolygon",
      coordinates: [
        [box(-97.81, 30.19, -97.74, 30.22), box(-97.798, 30.202, -97.792, 30.208)],
        [box(-97.796, 30.204, -97.794, 30.206)],
      ],
    })).boundaries;
    const inFirst = (lng: number, lat: number) =>
      pointInVerifiedLocalBoundary({ lng, lat }, first?.geometry, first?.exclusion_geometry);
    expect(inFirst(-97.799, 30.201)).toBe(true);
    expect(inFirst(-97.797, 30.205)).toBe(false);
    expect(inFirst(-97.795, 30.205)).toBe(true);
  });

  it("changes the hash only when a map is trimmed, and stores both sources", async () => {
    const parsed = parseWardBoundaryImport(payload({ trim_to: trimTo }));
    const layer = await layerFor(twoPieces);
    const whole = await fetchWardLayer(parseWardBoundaryImport(payload()), fetchOk(featureCollection(["1", "2", "10"])));
    expect(whole.sourceSha256).toBe("8f03a2de22e3d53c63c36f0bcf147d53de6cae776a0dbd98368803af37f119e0");
    expect(layer.sourceSha256).not.toBe(whole.sourceSha256);
    const db = fakeDb();
    await importWardBoundaries(db, { ...parsed, expected_source_sha256: layer.sourceSha256 }, layer, await planWardElections(db, parsed));
    const insert = db.calls.find((call) => call.sql.includes("INSERT INTO public.local_special_boundaries"));
    expect(JSON.parse(String(insert?.params[8]))).toEqual(layer.boundaries[0]?.exclusion_geometry);
    expect(String(insert?.params[6])).toContain("Trimmed to: https://gis.example.gov/arcgis/rest/services/Schools/FeatureServer/6/query");
  });

  it("refuses an area that misses a ward, and an incomplete trim_to", async () => {
    await expect(layerFor({ type: "Polygon", coordinates: [box(-97.785, 30.19, -97.74, 30.22)] })).rejects.toThrow("no land in seat 1");
    expect(() => parseWardBoundaryImport(payload({ trim_to: { ...trimTo, value: undefined } }))).toThrow("trim_to needs");
  });
});

function fakeDb(options: { existingWard?: boolean; clash?: boolean; mixedOffices?: boolean } = {}) {
  const calls: Call[] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM public.districts WHERE district_type = $1")) return { rows: [{ id: "city-1", name: "Austin city, Texas" }] };
    if (sql.includes("WHERE e.district_id = $1 AND e.race_type = 'office'")) {
      return { rows: [
        { id: "e1", official_ballot_title: "City Council Member District 1", official_ballot_title_key: "city council member district 1", election_date: "2026-11-03", race_type: "office", office_canonical_name: "City Council Member" },
        { id: "e10", official_ballot_title: "City Council Member District 10", official_ballot_title_key: "city council member district 10", election_date: "2026-11-03", race_type: "office", office_canonical_name: "City Council Member" },
        { id: "m", official_ballot_title: "Mayor", official_ballot_title_key: "mayor", election_date: "2026-11-03", race_type: "office", office_canonical_name: "Mayor" },
        ...(options.mixedOffices ? [
          { id: "c2", official_ballot_title: "County Commissioner District 2", official_ballot_title_key: "county commissioner district 2", election_date: "2026-11-03", race_type: "office", office_canonical_name: "County Commissioner" },
        ] : []),
      ] };
    }
    if (sql.startsWith("INSERT INTO public.districts")) {
      return options.existingWard ? { rows: [] } : { rows: [{ id: `ward-${String(params[0])}` }] };
    }
    if (sql.includes("AS has_boundary")) return { rows: [{ id: `ward-${String(params[0])}`, has_boundary: true }] };
    if (sql.includes("FROM public.elections WHERE id = $1 AND district_id = $2")) {
      const id = String(params[0]);
      return { rows: [{ id, official_ballot_title: `City Council Member District ${id.slice(1)}`, official_ballot_title_key: `city council member district ${id.slice(1)}`, election_date: "2026-11-03", race_type: "office" }] };
    }
    if (sql.includes("official_ballot_title_key = $2 AND election_date")) return { rows: options.clash ? [{ id: "dup" }] : [] };
    if (sql.startsWith("DELETE FROM public.manual_research_deferrals")) {
      return { rows: String(params[0]) === "e1" ? [{ id: "d1", district_id: "city-1", election_id: "e1", stage: "roster", reason: "x" }] : [] };
    }
    if (sql.includes("INSERT INTO public.retired_election_identities")) return { rows: [{ id: "r" }] };
    return { rows: [] };
  });
  return { query, calls };
}

describe("ward election plan and import", () => {
  it("maps each jurisdiction-row election to its seat and reports uncovered designators", async () => {
    const parsed = parseWardBoundaryImport(payload({ seats: [{ seat: "1", source_value: "1" }, { seat: "2", source_value: "2" }] }));
    const db = fakeDb();
    const plan = await planWardElections(db, parsed);
    expect(plan.jurisdiction_district_id).toBe("city-1");
    expect(plan.seats.find((entry) => entry.seat === "1")?.elections.map((election) => election.id)).toEqual(["e1"]);
    expect(plan.seats.find((entry) => entry.seat === "2")?.elections).toEqual([]);
    expect(plan.unmatched.map((entry) => entry.id)).toEqual(["e10"]);
    await expect(importWardBoundaries(db, { ...parsed, expected_source_sha256: "a".repeat(64) },
      { sourceUrl: "u", trimSourceUrl: null, sourceSha256: "a".repeat(64), boundaries: [] }, plan)).rejects.toThrow("does not list");
  });

  it("leaves a numbered seat the whole jurisdiction elects on its row", async () => {
    const parsed = parseWardBoundaryImport(payload({
      office: "City Council Member",
      seats: [{ seat: "1", source_value: "1" }],
      jurisdiction_wide_seats: ["10"],
    }));
    expect(parsed.source.match.values).toEqual(["1"]);
    const plan = await planWardElections(fakeDb(), parsed);
    expect(plan.seats.flatMap((entry) => entry.elections.map((election) => election.id))).toEqual(["e1"]);
    expect(plan.jurisdiction_wide.map((entry) => entry.id)).toEqual(["e10"]);
    expect(plan.unmatched).toEqual([]);
  });

  it("still reports a seat in neither list", async () => {
    const plan = await planWardElections(fakeDb(), parseWardBoundaryImport(payload({
      office: "City Council Member",
      seats: [{ seat: "1", source_value: "1" }],
      jurisdiction_wide_seats: ["7"],
    })));
    expect(plan.jurisdiction_wide).toEqual([]);
    expect(plan.unmatched.map((entry) => entry.id)).toEqual(["e10"]);
  });

  it("refuses jurisdiction-wide seats that are also on the map, malformed, or without an office", () => {
    const parse = (overrides: Record<string, unknown>) => () =>
      parseWardBoundaryImport(payload({ office: "City Council Member", ...overrides }));
    expect(parse({ jurisdiction_wide_seats: ["2"] })).toThrow("repeat a seat label");
    expect(parse({ jurisdiction_wide_seats: ["At-Large"] })).toThrow("jurisdiction_wide_seats[0]");
    expect(parse({ jurisdiction_wide_seats: [7] })).toThrow("as strings");
    expect(parse({ jurisdiction_wide_seats: ["7"], office: null })).toThrow("needs the body's catalog office");
  });

  it("refuses a plan whose seats span two offices unless the payload names one", async () => {
    const parsed = parseWardBoundaryImport(payload());
    await expect(planWardElections(fakeDb({ mixedOffices: true }), parsed)).rejects.toThrow("several offices (City Council Member, County Commissioner)");
    const scoped = await planWardElections(fakeDb({ mixedOffices: true }), parseWardBoundaryImport(payload({ office: "City Council Member" })));
    expect(scoped.seats.flatMap((entry) => entry.elections.map((election) => election.id))).toEqual(["e1", "e10"]);
    expect(scoped.seats.find((entry) => entry.seat === "2")?.elections).toEqual([]);
  });

  it("writes districts and boundaries, moves elections with their deferrals, and records the old identity", async () => {
    const parsed = parseWardBoundaryImport(payload());
    const layer = await fetchWardLayer(parsed, fetchOk(featureCollection(["1", "2", "10"])));
    const db = fakeDb();
    const plan = await planWardElections(db, parsed);
    expect(plan.unmatched).toEqual([]);
    const result = await importWardBoundaries(db, { ...parsed, expected_source_sha256: layer.sourceSha256 }, layer, plan);
    expect(result).toEqual({ districts_inserted: 3, boundaries_attached: 0, boundaries_skipped: 0, elections_moved: 2 });
    const sqls = db.calls.map((call) => call.sql);
    expect(sqls).toContain("BEGIN");
    expect(sqls[sqls.length - 1]).toBe("COMMIT");
    expect(sqls.filter((sql) => sql.includes("INSERT INTO public.local_special_boundaries"))).toHaveLength(3);
    const boundary = db.calls.find((call) => call.sql.includes("INSERT INTO public.local_special_boundaries"));
    expect(boundary?.params[0]).toBe("ward-TX:AUSTIN:CC:1");
    expect(boundary?.sql).toContain("'verified'");
    expect(boundary?.params[7]).toBe(25);
    expect(boundary?.params[8]).toBeNull();
    const moves = db.calls.filter((call) => call.sql.startsWith("UPDATE public.elections SET district_id"));
    expect(moves.map((call) => call.params)).toEqual([["ward-TX:AUSTIN:CC:1", "e1"], ["ward-TX:AUSTIN:CC:10", "e10"]]);
    const deferral = db.calls.find((call) => call.sql.startsWith("INSERT INTO public.manual_research_deferrals"));
    expect(deferral?.params).toEqual(["d1", "e1", "roster", "x", "ward-TX:AUSTIN:CC:1"]);
    const ledger = db.calls.filter((call) => call.sql.includes("INSERT INTO public.retired_election_identities"));
    expect(ledger).toHaveLength(2);
    expect(ledger[0]?.params.slice(0, 3)).toEqual(["city-1", "2026-11-03", "city council member district 1"]);
    expect(ledger[0]?.params[6]).toBe("superseded");
  });

  it("keeps an existing reviewed boundary but still moves the seat's elections", async () => {
    const parsed = parseWardBoundaryImport(payload());
    const layer = await fetchWardLayer(parsed, fetchOk(featureCollection(["1", "2", "10"])));
    const db = fakeDb({ existingWard: true });
    const plan = await planWardElections(db, parsed);
    const result = await importWardBoundaries(db, { ...parsed, expected_source_sha256: layer.sourceSha256 }, layer, plan);
    expect(result).toEqual({ districts_inserted: 0, boundaries_attached: 0, boundaries_skipped: 3, elections_moved: 2 });
    expect(db.calls.some((call) => call.sql.includes("INSERT INTO public.local_special_boundaries"))).toBe(false);
  });

  it("rolls back on a stale hash or a title already on the ward row", async () => {
    const parsed = parseWardBoundaryImport(payload());
    const layer = await fetchWardLayer(parsed, fetchOk(featureCollection(["1", "2", "10"])));
    const stale = fakeDb();
    const plan = await planWardElections(stale, parsed);
    await expect(importWardBoundaries(stale, { ...parsed, expected_source_sha256: "b".repeat(64) }, layer, plan))
      .rejects.toThrow("changed since review");
    const clash = fakeDb({ clash: true });
    await expect(importWardBoundaries(clash, { ...parsed, expected_source_sha256: layer.sourceSha256 }, layer, await planWardElections(clash, parsed)))
      .rejects.toThrow("already carries");
    expect(clash.calls.map((call) => call.sql)).toContain("ROLLBACK");
  });
});
