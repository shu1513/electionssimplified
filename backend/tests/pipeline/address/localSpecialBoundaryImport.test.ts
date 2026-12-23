import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";

import { isValidLocalBoundaryGeometry } from "../../../src/pipeline/address/localSpecialDistrictEligibility.js";
import {
  extractEmbeddedFeatureCollection,
  fetchLocalBoundarySource,
  fetchSourceFeatures,
  insertReviewedLocalBoundary,
  dropDegenerateHoles,
  kmlZipToFeatureCollection,
  nestExplodedHoles,
  parseLocalBoundaryImport,
  regroupMisnestedRings,
} from "../../../src/pipeline/address/localSpecialBoundaryImport.js";

const square = (minLon: number, minLat: number, maxLon: number, maxLat: number) => ({
  type: "Polygon",
  coordinates: [[
    [minLon, minLat], [maxLon, minLat], [maxLon, maxLat], [minLon, maxLat], [minLon, minLat],
  ]],
});

const LAYER = "https://services5.arcgis.com/abc/arcgis/rest/services/RTD_GIS_Boundaries/FeatureServer/1";
const MUNIS = "https://services3.arcgis.com/xyz/arcgis/rest/services/Municipalities/FeatureServer/0";

const rtdO = {
  district_key: "CO:RTD:DIRECTOR-O",
  district_name: "RTD Director District O",
  state: "co",
  boundary_vintage: "RTD director districts, layer edited 2026-02-23",
  eligibility_source_url: "https://assets.bouldercounty.gov/wp-content/uploads/2026/09/sample.pdf",
  review_note: "Boulder County sample ballot prints the District O race; RTD's layer matches the county ballot area.",
  sources: [{ kind: "arcgis", url: LAYER, match: { field: "BND", values: ["O"] } }],
  expected_source_sha256: null,
};

function respond(features: unknown[]) {
  return { ok: true, status: 200, json: async () => ({ type: "FeatureCollection", features }) };
}

describe("reviewed local boundary import", () => {
  it("parses a generic payload and normalizes the state code", () => {
    const payload = parseLocalBoundaryImport(rtdO);
    expect(payload.state).toBe("CO");
    expect(payload.exclusion_sources).toEqual([]);
  });

  it("rejects keys, hosts and sources that skip a review gate", () => {
    expect(() => parseLocalBoundaryImport({ ...rtdO, district_key: "OH:RTD:O" })).toThrow("start with the state code");
    expect(() => parseLocalBoundaryImport({ ...rtdO, eligibility_source_url: "https://ballotpedia.org/x" })).toThrow(".gov or .us");
    expect(() => parseLocalBoundaryImport({ ...rtdO, review_note: "ok" })).toThrow("review_note");
    expect(() => parseLocalBoundaryImport({ ...rtdO, sources: [] })).toThrow("at least one");
    expect(() => parseLocalBoundaryImport({
      ...rtdO, sources: [{ kind: "arcgis", url: "https://example.com/data.json", match: { field: "BND", values: ["O"] } }],
    })).toThrow("ArcGIS layer URL");
    expect(() => parseLocalBoundaryImport({
      ...rtdO, sources: [{ kind: "arcgis", url: LAYER, match: { field: "BND", values: ["O' OR '1'='1"] } }],
    })).toThrow("match");
  });

  it("queries the named features and hashes the snapshot", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(respond([
      { type: "Feature", properties: { BND: "O" }, geometry: square(-105.3, 40.0, -105.1, 40.2) },
    ]));
    const source = await fetchLocalBoundarySource(parseLocalBoundaryImport(rtdO), fetchImpl);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("where=BND+IN+%28%27O%27%29");
    expect((source.geometry as { type: string }).type).toBe("Polygon");
    expect(source.exclusionGeometry).toBeNull();
    expect(source.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("combines statute pieces into one MultiPolygon with a stable hash", async () => {
    const payload = parseLocalBoundaryImport({
      ...rtdO,
      district_key: "CO:FRPRD",
      district_name: "Front Range Passenger Rail District",
      sources: [{ kind: "arcgis", url: MUNIS, match: { field: "city", values: ["20000", "07850"] } }],
    });
    const denver = { type: "Feature", properties: { city: "20000" }, geometry: square(-105.1, 39.6, -104.9, 39.8) };
    const boulder = { type: "Feature", properties: { city: "07850" }, geometry: square(-105.3, 40.0, -105.2, 40.1) };
    const first = await fetchLocalBoundarySource(payload, vi.fn().mockResolvedValue(respond([denver, boulder])));
    const second = await fetchLocalBoundarySource(payload, vi.fn().mockResolvedValue(respond([boulder, denver])));
    expect(first.geometry).toMatchObject({ type: "MultiPolygon" });
    expect((first.geometry as { coordinates: unknown[] }).coordinates).toHaveLength(2);
    expect(first.sourceSha256).toBe(second.sourceSha256);
  });

  it("refuses a missing, extra or duplicated official feature", async () => {
    const payload = parseLocalBoundaryImport(rtdO);
    await expect(fetchLocalBoundarySource(payload, vi.fn().mockResolvedValue(respond([]))))
      .rejects.toThrow("incomplete");
    const twice = { type: "Feature", properties: { BND: "O" }, geometry: square(-105.3, 40.0, -105.1, 40.2) };
    await expect(fetchLocalBoundarySource(payload, vi.fn().mockResolvedValue(respond([twice, twice]))))
      .rejects.toThrow("duplicated");
  });

  it("refuses a changed source hash before opening a transaction", async () => {
    const query = vi.fn();
    const payload = parseLocalBoundaryImport({ ...rtdO, expected_source_sha256: "a".repeat(64) });
    const source = {
      geometry: square(0, 0, 1, 1), exclusionGeometry: null, sourceSha256: "b".repeat(64),
      sourceUrl: LAYER, sourceUrls: [LAYER],
    };
    await expect(insertReviewedLocalBoundary({ query }, payload, source)).rejects.toThrow("changed since review");
    expect(query).not.toHaveBeenCalled();
  });

  it("rolls back when a district already exists instead of overwriting vetted geometry", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const payload = parseLocalBoundaryImport({ ...rtdO, expected_source_sha256: "a".repeat(64) });
    const source = {
      geometry: square(0, 0, 1, 1), exclusionGeometry: null, sourceSha256: "a".repeat(64),
      sourceUrl: LAYER, sourceUrls: [LAYER],
    };
    await expect(insertReviewedLocalBoundary({ query }, payload, source)).rejects.toThrow("already exists");
    expect(query.mock.calls.map((call) => String(call[0]))).toEqual([
      "BEGIN", expect.stringContaining("ON CONFLICT"), "ROLLBACK",
    ]);
  });

  it("writes the district with its state FIPS and keeps every source URL in the note", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: "district-id" }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const hash = "a".repeat(64);
    const payload = parseLocalBoundaryImport({ ...rtdO, expected_source_sha256: hash });
    const source = {
      geometry: square(0, 0, 1, 1), exclusionGeometry: null, sourceSha256: hash,
      sourceUrl: LAYER, sourceUrls: [LAYER, MUNIS],
    };
    await expect(insertReviewedLocalBoundary({ query }, payload, source)).resolves.toBe("district-id");
    expect(query.mock.calls[1]?.[1]).toEqual(["CO:RTD:DIRECTOR-O", "RTD Director District O", "CO", "08"]);
    expect(query.mock.calls[2]?.[1]?.[2]).toBeNull();
    expect(String(query.mock.calls[2]?.[1]?.[7])).toContain(`Sources: ${LAYER} ${MUNIS}`);
    expect(query.mock.calls[3]?.[0]).toBe("COMMIT");
  });
});

describe("zipped KML boundary sources", () => {
  const kml = `<?xml version="1.0"?><kml><Document>
<Placemark><name>District 4</name><ExtendedData><SchemaData><SimpleData name="DISTRICT">4</SimpleData></SchemaData></ExtendedData>
<MultiGeometry><Polygon><outerBoundaryIs><LinearRing><coordinates> 0,0,500 1,0,500 1,1,500 0,1,500 0,0,500 </coordinates></LinearRing></outerBoundaryIs></Polygon></MultiGeometry></Placemark>
<Placemark><name>District 5</name><MultiGeometry>
<Polygon><outerBoundaryIs><LinearRing><coordinates>2,0 4,0 4,2 2,2</coordinates></LinearRing></outerBoundaryIs>
<innerBoundaryIs><LinearRing><coordinates>2.5,0.5 3,0.5 3,1 2.5,0.5</coordinates></LinearRing></innerBoundaryIs></Polygon>
<Polygon><outerBoundaryIs><LinearRing><coordinates>5,5 6,5 6,6 5,5</coordinates></LinearRing></outerBoundaryIs></Polygon>
</MultiGeometry></Placemark>
</Document></kml>`;
  const zipBytes = zipSync({ "PlanE2106.kml": strToU8(kml) });

  it("reads each Placemark as a feature with its name and data fields", () => {
    const collection = kmlZipToFeatureCollection(zipBytes);
    expect(collection.features).toHaveLength(2);
    const [four, five] = collection.features as Array<{ properties: Record<string, string>; geometry: { type: string; coordinates: unknown[] } }>;
    expect(four?.properties).toEqual({ name: "District 4", DISTRICT: "4" });
    expect(four?.geometry).toEqual({ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] });
    expect(five?.geometry.type).toBe("MultiPolygon");
    // The open outer ring is closed; the hole is kept.
    expect(five?.geometry.coordinates[0]).toEqual([
      [[2, 0], [4, 0], [4, 2], [2, 2], [2, 0]],
      [[2.5, 0.5], [3, 0.5], [3, 1], [2.5, 0.5]],
    ]);
  });

  it("fetches a kml_zip source and keeps only the reviewed Placemark", async () => {
    const payload = parseLocalBoundaryImport({
      ...rtdO,
      district_key: "TX:SBOE:5",
      district_name: "Texas State Board of Education District 5",
      state: "TX",
      sources: [{ kind: "kml_zip", url: "https://data.capitol.texas.gov/plane2106_kml.zip", match: { field: "name", values: ["District 5"] } }],
    });
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new Error("not JSON"); },
      arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength) as ArrayBuffer,
    }));
    const source = await fetchLocalBoundarySource(payload, fetchImpl);
    expect(source.sourceUrl).toBe("https://data.capitol.texas.gov/plane2106_kml.zip");
    expect((source.geometry as { type: string }).type).toBe("MultiPolygon");
  });

  it("dissolves a precinct layer's pieces and follows paged ArcGIS answers", async () => {
    // Los Angeles County's Registrar names each precinct's trustee area; one
    // seat is many precincts, and the server pages at its record limit.
    const payload = parseLocalBoundaryImport({
      ...rtdO,
      district_key: "CA:TUSD:4",
      district_name: "Torrance Unified School District Trustee Area 4",
      state: "CA",
      sources: [{
        kind: "arcgis",
        url: "https://services.arcgis.com/RmCCgQtiZLDCtblq/ArcGIS/rest/services/Registrar_Recorder_Precincts_with_District_Names/FeatureServer/2",
        match: { field: "DIV_USD", values: ["TORRANCE UNIFIED TA 4"] },
        dissolve: true,
      }],
    });
    const piece = (index: number) => ({
      type: "Feature",
      properties: { DIV_USD: "TORRANCE UNIFIED TA 4", PRECINCT: `P${index}` },
      geometry: square(index, 0, index + 1, 1),
    });
    const other = { type: "Feature", properties: { DIV_USD: "TORRANCE UNIFIED TA 5" }, geometry: square(9, 9, 10, 10) };
    const fetchImpl = vi.fn(async (url: URL) => {
      const offset = Number(url.searchParams.get("resultOffset") ?? "0");
      const features = offset === 0 ? [piece(0), piece(1), other] : [piece(2)];
      return {
        ok: true,
        status: 200,
        json: async () => ({ type: "FeatureCollection", features, exceededTransferLimit: offset === 0 }),
      };
    });
    const source = await fetchLocalBoundarySource(payload, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((fetchImpl.mock.calls[1]?.[0] as URL).searchParams.get("resultOffset")).toBe("3");
    expect((source.geometry as { type: string; coordinates: unknown[] }).type).toBe("MultiPolygon");
    expect((source.geometry as { coordinates: unknown[] }).coordinates).toHaveLength(3);

    // Without dissolve, two pieces for one value are still an error.
    const strict = parseLocalBoundaryImport({ ...rtdO, sources: [{ kind: "arcgis", url: LAYER, match: { field: "BND", values: ["O"] } }] });
    const twice = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ type: "FeatureCollection", features: [
        { type: "Feature", properties: { BND: "O" }, geometry: square(0, 0, 1, 1) },
        { type: "Feature", properties: { BND: "O" }, geometry: square(1, 0, 2, 1) },
      ] }),
    }));
    await expect(fetchLocalBoundarySource(strict, twice)).rejects.toThrow(/incomplete or duplicated/);
  });

  it("skips a dissolved layer's shapeless specks but still needs a real piece", async () => {
    const precinct = parseLocalBoundaryImport({
      ...rtdO,
      sources: [{ kind: "arcgis", url: LAYER, match: { field: "GEOID", values: ["51510000307"] }, dissolve: true }],
    });
    const feature = (geometry: unknown) => ({ type: "Feature", properties: { GEOID: "51510000307" }, geometry });
    const speck = { type: "Polygon", coordinates: [[[0, 0], [1e-7, 0], [0, 1e-7], [0, 0]]] };
    const answer = (features: unknown[]) => vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({ type: "FeatureCollection", features }),
    }));
    const source = await fetchLocalBoundarySource(precinct, answer([feature(square(0, 0, 1, 1)), feature(null), feature(speck)]));
    expect(source.geometry).toEqual(square(0, 0, 1, 1));

    await expect(fetchLocalBoundarySource(precinct, answer([feature(null), feature(speck)]))).rejects.toThrow(/unusable geometry/);
    // Campbell County VA, precinct 401: a needle beside the real piece.
    const needle = [[[-78.9407557506631, 37.2839364749144], [-78.9408059170802, 37.2839499820429],
      [-78.9408192669436, 37.2839536029078], [-78.9407557506631, 37.2839364749144]]];
    const mixed = { type: "MultiPolygon", coordinates: [needle, square(0, 0, 1, 1).coordinates] };
    expect((await fetchLocalBoundarySource(precinct, answer([feature(mixed)]))).geometry)
      .toEqual(square(0, 0, 1, 1));
    // A broken piece of real size is still an error, not a speck.
    const open = { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]] };
    await expect(fetchLocalBoundarySource(precinct, answer([feature(square(0, 0, 1, 1)), feature(open)]))).rejects.toThrow(/unusable geometry/);
  });

  it("fetches an html_geojson source and reads the FeatureCollection a web map page embeds", async () => {
    // Redistricting Partners publishes California college-board plans as
    // Folium pages: the GeoJSON sits in a JavaScript literal.
    const page = `<html><head><script>var map_opts = {"zoom": 11};</script></head><body>
      <script>var geo_json_abc_data = {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {"DISTRICT": "2", "name": "Area {2}"}, "geometry": ${JSON.stringify(square(0, 0, 1, 1))}},
        {"type": "Feature", "properties": {"DISTRICT": "3"}, "geometry": ${JSON.stringify(square(1, 0, 2, 1))}}
      ]};
      geo_json_abc.addData(geo_json_abc_data);</script></body></html>`;
    const parsed = extractEmbeddedFeatureCollection(page) as { features: unknown[] };
    expect(parsed.features).toHaveLength(2);
    expect(() => extractEmbeddedFeatureCollection("<html>no map here</html>")).toThrow(/embeds no GeoJSON/);

    const payload = parseLocalBoundaryImport({
      ...rtdO,
      district_key: "CA:SJECCD:2",
      district_name: "San José-Evergreen Community College District Trustee Area 2",
      state: "CA",
      sources: [{
        kind: "html_geojson",
        url: "https://redistrictingpartners.com/wp-content/uploads/2026/10/San-Jose-Evergreen-CCD-Final-Plan.html",
        match: { field: "DISTRICT", values: ["2"] },
      }],
    });
    const bytes = new TextEncoder().encode(page);
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new Error("not JSON"); },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    }));
    const source = await fetchLocalBoundarySource(payload, fetchImpl);
    expect(source.sourceUrl).toBe("https://redistrictingpartners.com/wp-content/uploads/2026/10/San-Jose-Evergreen-CCD-Final-Plan.html");
    expect(source.geometry).toEqual(square(0, 0, 1, 1));
  });

  it("reads coordinates tags that carry whitespace or attributes and refuses an unreadable hole", () => {
    const withAttributes = kml.replace("<innerBoundaryIs><LinearRing><coordinates>", "<innerBoundaryIs><LinearRing><coordinates >");
    const collection = kmlZipToFeatureCollection(zipSync({ "plan.kml": strToU8(withAttributes) }));
    const five = collection.features[1] as { geometry: { coordinates: unknown[][] } };
    expect(five.geometry.coordinates[0]).toHaveLength(2);

    const unreadable = kml.replace("<innerBoundaryIs><LinearRing><coordinates>", "<innerBoundaryIs><LinearRing><coords>");
    expect(() => kmlZipToFeatureCollection(zipSync({ "plan.kml": strToU8(unreadable) }))).toThrow(/innerBoundaryIs needs exactly one coordinates/);
  });

  it("refuses a zip with no KML file", () => {
    expect(() => kmlZipToFeatureCollection(zipSync({ "readme.txt": strToU8("hi") }))).toThrow(/no \.kml file/);
  });
});

describe("sliver holes", () => {
  const outer = [[-117, 33.7], [-116.9, 33.7], [-116.9, 33.8], [-117, 33.8], [-117, 33.7]];
  const realHole = [[-116.96, 33.74], [-116.95, 33.74], [-116.95, 33.75], [-116.96, 33.75], [-116.96, 33.74]];
  // Three distinct, non-collinear points a few centimetres apart: not
  // provably degenerate, but far below any real exclusion (Hemet USD TA7).
  const sliver = [[-116.93, 33.76], [-116.9299995, 33.76], [-116.93, 33.7600004], [-116.93, 33.76]];

  it("drops holes whose area is below the sliver threshold and keeps real holes", () => {
    expect(dropDegenerateHoles({ type: "Polygon", coordinates: [outer, realHole, sliver] }))
      .toEqual({ type: "Polygon", coordinates: [outer, realHole] });
    expect(dropDegenerateHoles({ type: "MultiPolygon", coordinates: [[outer, sliver, realHole]] }))
      .toEqual({ type: "MultiPolygon", coordinates: [[outer, realHole]] });
  });

  it("never drops an outer ring for being small", () => {
    const tiny = { type: "Polygon", coordinates: [sliver] };
    expect(dropDegenerateHoles(tiny)).toEqual(tiny);
  });
});

describe("degenerate holes", () => {
  const outer = [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]];
  const realHole = [[1, 1], [2, 1], [2, 2], [1, 1]];

  it("drops a hole with no area and keeps real holes and the outer ring", () => {
    const slip = [[3, 3], [3, 3], [3.0000001, 3], [3, 3]];
    expect(dropDegenerateHoles({ type: "Polygon", coordinates: [outer, realHole, slip] }))
      .toEqual({ type: "Polygon", coordinates: [outer, realHole] });
    expect(dropDegenerateHoles({ type: "MultiPolygon", coordinates: [[outer, slip]] }))
      .toEqual({ type: "MultiPolygon", coordinates: [[outer]] });
  });

  it("drops a zero-area piece of a multi-part boundary but never the last piece", () => {
    const sliver = [[5, 5], [5.0000001, 5], [5, 5.0000001], [5, 5]];
    expect(dropDegenerateHoles({ type: "MultiPolygon", coordinates: [[outer, realHole], [sliver]] }))
      .toEqual({ type: "MultiPolygon", coordinates: [[outer, realHole]] });
    const onlySliver = { type: "MultiPolygon", coordinates: [[sliver]] };
    expect(dropDegenerateHoles(onlySliver)).toEqual(onlySliver);
    expect(isValidLocalBoundaryGeometry(onlySliver)).toBe(false);
  });

  it("keeps a real ring whose first two vertices nearly coincide", () => {
    const nearDuplicateStart = [[-96, 41], [-96 + 1e-11, 41], [-95.99, 41], [-95.99, 41.01], [-96, 41.01], [-96, 41]];
    const geometry = { type: "MultiPolygon", coordinates: [[outer], [nearDuplicateStart]] };
    expect(dropDegenerateHoles(geometry)).toEqual(geometry);
    const withHole = { type: "Polygon", coordinates: [outer, nearDuplicateStart] };
    expect(dropDegenerateHoles(withHole)).toEqual(withHole);
  });

  it("keeps a self-crossing hole whose signed area happens to be zero", () => {
    const bowtie = [[1, 1], [3, 3], [3, 1], [1, 3], [1, 1]];
    const geometry = { type: "Polygon", coordinates: [outer, bowtie] };
    expect(dropDegenerateHoles(geometry)).toEqual(geometry);
    expect(isValidLocalBoundaryGeometry(geometry)).toBe(false);
  });
});

describe("nestExplodedHoles", () => {
  const ring = (minLon: number, minLat: number, maxLon: number, maxLat: number, clockwise: boolean) => {
    const points = square(minLon, minLat, maxLon, maxLat).coordinates[0] as number[][];
    return clockwise ? [...points].reverse() : points;
  };
  const land = ring(-76.3, 36.2, -76.2, 36.3, true);
  const hole = ring(-76.28, 36.22, -76.22, 36.28, false);
  const island = ring(-76.26, 36.24, -76.24, 36.26, true);
  const islandHole = ring(-76.255, 36.245, -76.245, 36.255, false);
  const elsewhere = ring(-76.1, 36.2, -76.0, 36.3, true);

  it("puts a hole served as its own piece back into the land around it", () => {
    expect(nestExplodedHoles({ type: "MultiPolygon", coordinates: [[hole], [land]] }))
      .toEqual({ type: "Polygon", coordinates: [land, hole] });
  });

  it("keeps an island as land and gives its hole to the island", () => {
    expect(nestExplodedHoles({ type: "MultiPolygon", coordinates: [[land], [hole], [island], [islandHole], [elsewhere]] }))
      .toEqual({ type: "MultiPolygon", coordinates: [[land, hole], [island, islandHole], [elsewhere]] });
  });

  it("returns every other shape exactly as served", () => {
    for (const geometry of [
      { type: "Polygon", coordinates: [land, hole] },
      { type: "MultiPolygon", coordinates: [[land, hole], [island], [elsewhere]] },
      // Opposite winding alone is not a hole: this piece is not inside another.
      { type: "MultiPolygon", coordinates: [[land], [[...elsewhere].reverse()]] },
      null,
    ]) expect(nestExplodedHoles(geometry)).toBe(geometry);
  });

  it("keeps an island inside a hole that was already nested, whichever way it winds", () => {
    const served = { type: "MultiPolygon", coordinates: [[[...land].reverse(), [...hole].reverse()], [island]] };
    expect(nestExplodedHoles(served)).toBe(served);
  });

  it("reads the side from points that are not on a shared edge", () => {
    const outer = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
    const neighbor = [[0, 2], [-2, 3], [0, 4], [0, 2]];
    const beside = { type: "MultiPolygon", coordinates: [[outer], [neighbor]] };
    expect(nestExplodedHoles(beside)).toBe(beside);
    const touchingHole = [[10, 5], [7, 4], [7, 6], [10, 5]];
    expect(nestExplodedHoles({ type: "MultiPolygon", coordinates: [[outer], [touchingHole]] }))
      .toEqual({ type: "Polygon", coordinates: [outer, touchingHole] });
  });

  it("runs on ArcGIS layers only", async () => {
    const geometry = { type: "MultiPolygon", coordinates: [[land], [hole]] };
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({
      type: "FeatureCollection", features: [{ type: "Feature", properties: { W: "1" }, geometry }],
    }) });
    const match = { field: "W", values: ["1"] };
    const arcgis = await fetchSourceFeatures({ kind: "arcgis", url: LAYER, match }, fetchImpl);
    expect(arcgis.features[0]?.geometry).toEqual({ type: "Polygon", coordinates: [land, hole] });
    const file = await fetchSourceFeatures({ kind: "geojson", url: "https://example.gov/w.geojson", match }, fetchImpl);
    expect(file.features[0]?.geometry).toEqual(geometry);
  });
});

describe("unusable sliver pieces", () => {
  it("drops a speck the boundary check cannot use and keeps a small usable piece", () => {
    const real = square(-77.4, 35.5, -77.3, 35.6).coordinates;
    const speck = [[[-77.35, 35.7], [-77.349999, 35.7], [-77.35, 35.7000005], [-77.35, 35.7]]];
    const small = square(-77.2, 35.5, -77.19999, 35.50001).coordinates;
    expect(isValidLocalBoundaryGeometry({ type: "Polygon", coordinates: speck })).toBe(false);
    expect(dropDegenerateHoles({ type: "MultiPolygon", coordinates: [real, speck, small] }))
      .toEqual({ type: "MultiPolygon", coordinates: [real, small] });
  });
});

describe("regroupMisnestedRings", () => {
  const ring = (minX: number, minY: number, maxX: number, maxY: number) =>
    [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY], [minX, minY]];

  it("leaves consistently nested geometry untouched", () => {
    const polygon = { type: "Polygon", coordinates: [ring(0, 0, 10, 10), ring(4, 4, 5, 5)] };
    expect(regroupMisnestedRings(polygon)).toBe(polygon);
  });

  it("promotes a hole larger than its outer to the outer, and nests the small rings inside it", () => {
    // Served as: tiny island outer with the whole district as its "hole",
    // plus one real pocket inside the district as a separate piece.
    const served = {
      type: "MultiPolygon",
      coordinates: [
        [ring(20, 20, 21, 21), ring(0, 0, 10, 10)],
        [ring(4, 4, 5, 5)],
      ],
    };
    expect(regroupMisnestedRings(served)).toEqual({
      type: "MultiPolygon",
      coordinates: [
        [ring(0, 0, 10, 10), ring(4, 4, 5, 5)],
        [ring(20, 20, 21, 21)],
      ],
    });
  });
});
