import { describe, expect, it, vi } from "vitest";

import { planHoleRepair, planStoredHoleRepair, sourceSpecFromUrl, writeHoleRepair, type StoredBoundary } from "../../../src/pipeline/address/boundaryHoleRepair.js";

const ring = (west: number, south: number, size: number, clockwise = false) => {
  const points = [[west, south], [west + size, south], [west + size, south + size], [west, south + size], [west, south]];
  return clockwise ? points.reverse() : points;
};
const land = ring(-97, 30, 1);
const hole = ring(-96.6, 30.4, 0.1, true);
const other = ring(-95, 30, 1);
const LAYER = "https://services.arcgis.com/abc/arcgis/rest/services/Wards/FeatureServer/0";
const QUERY = `${LAYER}/query?where=WARD+IN+%28%271%27%2C%272%27%29&outFields=*&outSR=4326&f=geojson`;

const row = (over: Partial<StoredBoundary> = {}): StoredBoundary => ({
  district_id: "d1", district_key: "TX:CITY:CC:1", exclusion_geometry: null, boundary_source_url: QUERY, review_note: "Reviewed.",
  geometry: { type: "MultiPolygon", coordinates: [[land], [hole]] }, ...over,
});
const feature = (ward: string, ...pieces: number[][][][]) =>
  ({ type: "Feature", properties: { WARD: ward }, geometry: { type: "MultiPolygon", coordinates: pieces } });
const serve = (...features: unknown[]) => vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ type: "FeatureCollection", features }) }));

describe("planHoleRepair", () => {
  it("puts back a hole using this ward's feature alone", async () => {
    const plan = await planHoleRepair(row(), serve(feature("1", [land], [hole]), feature("2", [other])));
    expect(plan).toMatchObject({ status: "repaired", geometry: { type: "Polygon", coordinates: [land, hole] } });
  });

  it("refuses when the official map no longer has the stored rings", async () => {
    const moved = ring(-97, 30, 1.1);
    expect((await planHoleRepair(row(), serve(feature("1", [moved], [hole]), feature("2", [other])))).status).toBe("refused");
    expect((await planHoleRepair(row(), serve(feature("1", [land]), feature("2", [other])))).detail).toContain("1 stored rings are gone");
  });

  it("keeps the stored line when the server only rounds differently", async () => {
    const rounded = land.map(([x = 0, y = 0]) => [x + 2e-8, y - 2e-8]);
    const plan = await planHoleRepair(row(), serve(feature("1", [rounded], [hole]), feature("2", [other])));
    expect(plan).toMatchObject({ status: "repaired", geometry: { coordinates: [land, hole] } });
  });

  it("leaves pieces of separate features alone, even when they wind differently", async () => {
    const plan = await planHoleRepair(row(), serve(feature("1", [land]), feature("2", [hole])));
    expect(plan.status).toBe("unchanged");
  });

  it("reads every source the note lists", async () => {
    const second = QUERY.replace("/FeatureServer/0/", "/FeatureServer/1/");
    const fetchImpl = vi.fn(async (url: URL) => ({ ok: true, status: 200, json: async () => ({ type: "FeatureCollection",
      features: url.pathname.includes("/0/") ? [feature("1", [land], [hole]), feature("2", [ring(0, 0, 1)])] : [feature("1", [other]), feature("2", [ring(0, 0, 1)])] }) }));
    const plan = await planHoleRepair(row({
      geometry: { type: "MultiPolygon", coordinates: [[land], [hole], [other]] },
      review_note: `Two layers. Sources: ${QUERY} ${second}`,
    }), fetchImpl);
    expect(plan).toMatchObject({ status: "repaired", geometry: { type: "MultiPolygon", coordinates: [[land, hole], [other]] } });
  });

  it("refuses a source it cannot ask again", async () => {
    expect((await planHoleRepair(row({ boundary_source_url: "https://city.gov/wards.geojson" }), serve())).status).toBe("refused");
  });
});

describe("planStoredHoleRepair", () => {
  it("nests the stored rings without a source", () => {
    expect(planStoredHoleRepair(row())).toMatchObject({ status: "repaired", geometry: { type: "Polygon", coordinates: [land, hole] } });
    expect(planStoredHoleRepair(row({ geometry: { type: "MultiPolygon", coordinates: [[land], [other]] } })).status).toBe("unchanged");
  });
});

describe("sourceSpecFromUrl", () => {
  it("reads quoted and bare values", () => {
    expect(sourceSpecFromUrl(QUERY)).toEqual({ kind: "arcgis", url: LAYER, match: { field: "WARD", values: ["1", "2"] }, dissolve: true });
    expect(sourceSpecFromUrl(`${LAYER}/query?where=WARD+IN+%281%2C2%29`)?.match.values).toEqual(["1", "2"]);
    expect(sourceSpecFromUrl(`${LAYER}/query?where=1%3D1`)).toBeNull();
  });
});

describe("writeHoleRepair", () => {
  it("writes only over the geometry that was planned from", async () => {
    const repair = await planHoleRepair(row(), serve(feature("1", [land], [hole]), feature("2", [other])));
    const query = vi.fn(async () => ({ rowCount: 0, rows: [] }));
    await expect(writeHoleRepair({ query } as never, row(), repair, "2026-12-24")).rejects.toThrow("changed while");
    expect(query).toHaveBeenCalledTimes(1);
  });
});
