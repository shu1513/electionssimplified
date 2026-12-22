import type { PoolClient } from "pg";

import {
  combineFeatureGeometries,
  fetchSourceFeatures,
  nestExplodedHoles,
  ringArea,
  type BoundarySourceSpec,
} from "./localSpecialBoundaryImport.js";

// Boundaries imported before nestExplodedHoles existed can carry a hole as
// filled land. The importers never replace a reviewed boundary, so this
// repair reads the recorded source again to learn which ring is a hole of
// which piece, and applies that to the stored rings. It is refused unless the
// source still serves the same rings, so no reviewed line ever moves.

type Queryable = Pick<PoolClient, "query">;
type FetchLike = Parameters<typeof fetchSourceFeatures>[1];

export type StoredBoundary = {
  district_id: string;
  district_key: string;
  geometry: unknown;
  exclusion_geometry: unknown;
  boundary_source_url: string;
  review_note: string;
};

export type HoleRepair = {
  district_key: string;
  status: "repaired" | "unchanged" | "refused";
  detail: string;
  geometry: unknown;
};

/** The importer writes `FIELD IN ('a','b')`, or bare integers where a server
 * refuses the quotes. */
export function sourceSpecFromUrl(source: string): BoundarySourceSpec | null {
  const url = new URL(source);
  if (!/\/(?:FeatureServer|MapServer)\/\d+\/query$/.test(url.pathname)) return null;
  const where = /^([A-Za-z_][A-Za-z0-9_]*) IN \((.+)\)$/.exec(url.searchParams.get("where") ?? "");
  if (!where) return null;
  const list = where[2] as string;
  const values = list.startsWith("'") ? [...list.matchAll(/'([^']*)'/g)].map((entry) => entry[1] as string) : list.split(",");
  return {
    kind: "arcgis",
    url: `${url.origin}${url.pathname.replace(/\/query$/, "")}`,
    match: { field: where[1] as string, values },
    dissolve: true,
  };
}

/** boundary_source_url holds the first source; the note lists them all when
 * there are several. */
function sourceUrls(row: StoredBoundary): string[] {
  const listed = /Sources: (https:\S+(?: https:\S+)*)/.exec(row.review_note)?.[1]?.split(" ");
  return listed?.includes(row.boundary_source_url) ? listed : [row.boundary_source_url];
}

function ringsOf(geometry: unknown): number[][][] {
  const value = geometry as { type: string; coordinates: unknown[] };
  return value.type === "Polygon" ? value.coordinates as number[][][] : (value.coordinates as number[][][][]).flat();
}

function pieceCount(geometry: unknown): number {
  const value = geometry as { type: string; coordinates: unknown[] };
  return value.type === "Polygon" ? 1 : value.coordinates.length;
}

function holeCount(geometry: unknown): number {
  return ringsOf(geometry).length - pieceCount(geometry);
}

type StoredRing = { ring: number[][]; key: string; box: number[]; area: number; used: boolean };

function boxOf(ring: number[][]): number[] {
  const box = [Infinity, Infinity, -Infinity, -Infinity] as [number, number, number, number];
  for (const [x = 0, y = 0] of ring) {
    box[0] = Math.min(box[0], x);
    box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x);
    box[3] = Math.max(box[3], y);
  }
  return box;
}

// Servers round coordinates differently from one month to the next, and may
// add a point on a straight line. Ten centimetres and a hundredth of a percent
// of area is the same ring; an annexation is not.
const SAME_RING_DEGREES = 1e-6;
const SAME_RING_AREA = 1e-4;

function findStoredRing(stored: readonly StoredRing[], ring: number[][]): StoredRing | null {
  const key = JSON.stringify(ring);
  const exact = stored.find((entry) => !entry.used && entry.key === key);
  if (exact) return exact;
  const box = boxOf(ring);
  const area = ringArea(ring);
  return stored.find((entry) => !entry.used && Math.abs(entry.area - area) <= area * SAME_RING_AREA &&
    entry.box.every((edge, index) => Math.abs(edge - (box[index] as number)) <= SAME_RING_DEGREES)) ?? null;
}

/** The feature's nesting, drawn with the stored rings; null when any of its
 * rings is not stored (another ward, or a map that has changed). */
function redrawWithStored(feature: Record<string, unknown>, stored: readonly StoredRing[]): Record<string, unknown> | null {
  const geometry = feature.geometry as { type: string; coordinates: unknown[] };
  const polygons = (geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates) as number[][][][];
  const taken: StoredRing[] = [];
  const coordinates: number[][][][] = [];
  for (const polygon of polygons) {
    const drawn: number[][][] = [];
    for (const ring of polygon) {
      const match = findStoredRing(stored, ring);
      if (!match) {
        for (const entry of taken) entry.used = false;
        return null;
      }
      match.used = true;
      taken.push(match);
      drawn.push(match.ring);
    }
    coordinates.push(drawn);
  }
  return { ...feature, geometry: { type: "MultiPolygon", coordinates } };
}

// Same limit as the importer's sliver rule: about ten square metres.
const SLIVER_AREA_SQ_DEG = 1e-9;

export async function planHoleRepair(row: StoredBoundary, fetchImpl: FetchLike): Promise<HoleRepair> {
  const answer = (status: HoleRepair["status"], detail: string, geometry: unknown = null): HoleRepair =>
    ({ district_key: row.district_key, status, detail, geometry });
  if (row.exclusion_geometry !== null) return answer("refused", "has an exclusion geometry");
  const specs = sourceUrls(row).map(sourceSpecFromUrl);
  if (specs.some((spec) => spec === null)) return answer("refused", "source is not an ArcGIS query");

  const stored: StoredRing[] = ringsOf(row.geometry)
    .map((ring) => ({ ring, key: JSON.stringify(ring), box: boxOf(ring), area: ringArea(ring), used: false }));
  const pieces: Record<string, unknown>[] = [];
  for (const spec of specs as BoundarySourceSpec[]) {
    const { features } = await fetchSourceFeatures(spec, fetchImpl);
    // A ward layer answers with every ward; this district's features are the
    // ones made only of its own rings.
    pieces.push(...features.map((feature) => redrawWithStored(feature, stored)).filter((feature) => feature !== null));
  }
  if (pieces.length === 0) return answer("refused", "official map changed since review: no feature has the stored rings");
  const geometry = combineFeatureGeometries(pieces);
  const lost = stored.filter((entry) => !entry.used && entry.area >= SLIVER_AREA_SQ_DEG);
  if (lost.length > 0) return answer("refused", `official map changed since review: ${lost.length} stored rings are gone`);
  const before = holeCount(row.geometry);
  const after = holeCount(geometry);
  if (after <= before) return answer("unchanged", "no filled holes");
  return answer("repaired", `pieces ${pieceCount(row.geometry)} -> ${pieceCount(geometry)}, holes ${before} -> ${after}`, geometry);
}

/** For a boundary whose official map has been redrawn since: the stored rings
 * nested by themselves. Right only when the boundary came from one feature,
 * since a hole and a piece of another feature cannot be told apart here; the
 * caller checks the holes against the current map first. */
export function planStoredHoleRepair(row: StoredBoundary): HoleRepair {
  const geometry = nestExplodedHoles(row.geometry);
  if (geometry === row.geometry) return { district_key: row.district_key, status: "unchanged", detail: "no filled holes", geometry: null };
  return {
    district_key: row.district_key,
    status: "repaired",
    detail: `stored rings alone, pieces ${pieceCount(row.geometry)} -> ${pieceCount(geometry)}, holes ${holeCount(row.geometry)} -> ${holeCount(geometry)}`,
    geometry,
  };
}

/** The source hash stays: it names the reviewed answer, whose rings these
 * still are. The note records what was changed. */
export async function writeHoleRepair(db: Queryable, row: StoredBoundary, repair: HoleRepair, today: string): Promise<void> {
  if (repair.status !== "repaired") throw new Error(`${row.district_key} has no repair to write`);
  const result = await db.query(
    `UPDATE public.local_special_boundaries
     SET geometry = $2::jsonb, review_note = review_note || $3
     WHERE district_id = $1 AND geometry = $4::jsonb`,
    [row.district_id, JSON.stringify(repair.geometry),
      ` Holes served as filled pieces restored ${today} from the same source rings (${repair.detail}).`,
      JSON.stringify(row.geometry)]
  );
  if (result.rowCount !== 1) throw new Error(`${row.district_key} changed while the repair was being planned`);
}
