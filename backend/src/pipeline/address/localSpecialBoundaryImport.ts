import { createHash } from "node:crypto";
import { unzipSync } from "fflate";
import type { PoolClient } from "pg";

import { STATE_FIPS_BY_ABBREVIATION } from "../../constants/usStates.js";
import { isValidLocalBoundaryGeometry } from "./localSpecialDistrictEligibility.js";

type Queryable = Pick<PoolClient, "query">;
type FetchLike = (url: URL) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}>;

/** One official source of boundary pieces. `match` names the exact feature set
 * the reviewer expects: the source must return one feature per value, no more,
 * no fewer. An ArcGIS layer is queried by that field; a GeoJSON file is
 * filtered by it. A `kml_zip` source is a zipped KML file, the format some
 * state offices publish instead of a map service (the Texas Legislative
 * Council's redistricting plans, for example); each Placemark becomes a
 * feature whose `name` and ExtendedData fields can be matched. An
 * `html_geojson` source is a web map page (Folium/Leaflet exports such as the
 * Redistricting Partners plan maps California college boards publish) whose
 * HTML embeds the plan's GeoJSON FeatureCollection; the first embedded
 * collection is read. */
export type BoundarySourceSpec = {
  kind: "arcgis" | "geojson" | "kml_zip" | "html_geojson";
  url: string;
  match: { field: string; values: string[] };
  /** A registrar's PRECINCT layer names each precinct's district in a field
   * ("DIV_USD" = 'TORRANCE UNIFIED TA 4', Los Angeles County), so one seat is
   * MANY features. With `dissolve` every feature carrying a matched value is
   * kept and the pieces are combined; the eligibility check treats the
   * MultiPolygon as their union. Without it the source must return exactly
   * one feature per value. ArcGIS answers are paged with resultOffset until
   * the server stops reporting exceededTransferLimit. */
  dissolve?: boolean;
};

export type LocalBoundaryImport = {
  district_key: string;
  district_name: string;
  state: string;
  boundary_vintage: string;
  eligibility_source_url: string;
  review_note: string;
  sources: BoundarySourceSpec[];
  exclusion_sources: BoundarySourceSpec[];
  expected_source_sha256: string | null;
};

export type LocalBoundarySource = {
  geometry: unknown;
  exclusionGeometry: unknown;
  sourceSha256: string;
  sourceUrl: string;
  sourceUrls: string[];
};

type Polygon = unknown[];

const ARCGIS_LAYER_RE = /^https:\/\/[^\s?#]+\/(?:FeatureServer|MapServer)\/\d+$/;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DISTRICT_KEY_RE = /^[A-Z]{2}:[A-Z0-9][A-Z0-9:_-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function httpsUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function parseBoundarySourceSpec(value: unknown, label: string): BoundarySourceSpec {
  if (!isRecord(value) ||
    (value.kind !== "arcgis" && value.kind !== "geojson" && value.kind !== "kml_zip" && value.kind !== "html_geojson")) {
    throw new Error(`${label}.kind must be "arcgis", "geojson", "kml_zip", or "html_geojson"`);
  }
  const url = httpsUrl(value.url);
  if (!url) throw new Error(`${label}.url must be an HTTPS URL`);
  if (value.kind === "arcgis" && !ARCGIS_LAYER_RE.test(value.url as string)) {
    throw new Error(`${label}.url must be an ArcGIS layer URL ending in /FeatureServer/<n> or /MapServer/<n>`);
  }
  const match = value.match;
  if (!isRecord(match) || typeof match.field !== "string" || !FIELD_RE.test(match.field) ||
    !Array.isArray(match.values) || match.values.length === 0 ||
    match.values.some((entry) => typeof entry !== "string" || entry.trim() === "" || entry.includes("'"))) {
    throw new Error(`${label}.match needs a field name and a non-empty list of string values`);
  }
  const values = match.values as string[];
  if (new Set(values).size !== values.length) throw new Error(`${label}.match.values has duplicates`);
  if (value.dissolve !== undefined && typeof value.dissolve !== "boolean") {
    throw new Error(`${label}.dissolve must be true or false`);
  }
  return {
    kind: value.kind,
    url: value.url as string,
    match: { field: match.field, values },
    ...(value.dissolve === true ? { dissolve: true } : {}),
  };
}

/** Dry runs print the hash. The reviewer compares the official geometry with
 * the ballot authority's own description of who votes, records that hash in
 * the payload, then a write refetches and requires it. */
export function parseLocalBoundaryImport(value: unknown): LocalBoundaryImport {
  if (!isRecord(value)) throw new Error("payload must be a JSON object");
  const state = typeof value.state === "string" ? value.state.trim().toUpperCase() : "";
  if (!STATE_FIPS_BY_ABBREVIATION[state]) throw new Error("state must be a two-letter state code");
  if (typeof value.district_key !== "string" || !DISTRICT_KEY_RE.test(value.district_key) ||
    !value.district_key.startsWith(`${state}:`)) {
    throw new Error(`district_key must look like ${state}:NAME and start with the state code`);
  }
  if (typeof value.district_name !== "string" || value.district_name.trim().length < 3) {
    throw new Error("district_name is required");
  }
  // Who votes on a local contest is an election-office fact. Only a
  // government host may attest it.
  const eligibilityUrl = httpsUrl(value.eligibility_source_url);
  if (!eligibilityUrl || !/\.(gov|us)$/.test(eligibilityUrl.hostname)) {
    throw new Error("eligibility_source_url must be an HTTPS URL on a .gov or .us host");
  }
  if (typeof value.boundary_vintage !== "string" || !value.boundary_vintage.trim() ||
    typeof value.review_note !== "string" || value.review_note.trim().length < 40) {
    throw new Error("boundary_vintage and a substantive review_note are required");
  }
  if (!Array.isArray(value.sources) || value.sources.length === 0) {
    throw new Error("sources must list at least one official boundary source");
  }
  const exclusions = value.exclusion_sources ?? [];
  if (!Array.isArray(exclusions)) throw new Error("exclusion_sources must be a list");
  const hash = value.expected_source_sha256 ?? null;
  if (hash !== null && (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))) {
    throw new Error("expected_source_sha256 must be a lowercase SHA-256 hex digest");
  }
  return {
    district_key: value.district_key,
    district_name: value.district_name.trim(),
    state,
    boundary_vintage: value.boundary_vintage,
    eligibility_source_url: value.eligibility_source_url as string,
    review_note: value.review_note,
    sources: value.sources.map((entry, index) => parseBoundarySourceSpec(entry, `sources[${index}]`)),
    exclusion_sources: exclusions.map((entry, index) => parseBoundarySourceSpec(entry, `exclusion_sources[${index}]`)),
    expected_source_sha256: hash,
  };
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// Some ArcGIS servers refuse a quoted literal against a number field
// ("Failed to execute query"); when every value is a plain integer the query
// is retried with bare numbers. The hash covers the features, not the URL.
const INTEGER_RE = /^(?:0|[1-9][0-9]*)$/;

function sourceRequestUrl(spec: BoundarySourceSpec, quoteValues = true): URL {
  if (spec.kind === "geojson" || spec.kind === "kml_zip" || spec.kind === "html_geojson") return new URL(spec.url);
  const url = new URL(`${spec.url}/query`);
  const literal = (entry: string) => (quoteValues ? `'${entry}'` : entry);
  url.searchParams.set("where", `${spec.match.field} IN (${spec.match.values.map(literal).join(",")})`);
  url.searchParams.set("outFields", "*");
  url.searchParams.set("outSR", "4326");
  url.searchParams.set("f", "geojson");
  return url;
}

async function readArrayBuffer(
  response: { arrayBuffer?(): Promise<ArrayBuffer> },
  url: URL
): Promise<Uint8Array> {
  if (!response.arrayBuffer) throw new Error(`Official boundary source cannot be read as a file: ${url}`);
  return new Uint8Array(await response.arrayBuffer());
}

function decodeXmlText(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

function parseKmlRing(text: string): number[][] {
  const ring = text.trim().split(/\s+/).filter(Boolean).map((tuple) => {
    const [lon, lat] = tuple.split(",").map(Number);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) throw new Error(`KML coordinate is not a number: ${tuple}`);
    return [lon as number, lat as number];
  });
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first && last && (first[0] !== last[0] || first[1] !== last[1])) ring.push([first[0] as number, first[1] as number]);
  return ring;
}

/** One ring per boundary element. A boundary whose coordinates cannot be read
 * is an error, never a silently missing hole. */
function ringsIn(block: string, tag: "outerBoundaryIs" | "innerBoundaryIs"): number[][][] {
  const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "g");
  return [...block.matchAll(pattern)].map((boundary) => {
    const coordinates = [...(boundary[1] as string).matchAll(/<coordinates\b[^>]*>([\s\S]*?)<\/coordinates>/g)];
    if (coordinates.length !== 1) throw new Error(`KML ${tag} needs exactly one coordinates element`);
    return parseKmlRing(coordinates[0]?.[1] as string);
  });
}

/** Reads the first .kml file in a zip into a GeoJSON FeatureCollection: one
 * feature per Placemark, with `name` and every ExtendedData SimpleData or
 * Data value as properties. Only polygon geometry is kept. */
export function kmlZipToFeatureCollection(zipBytes: Uint8Array): { type: "FeatureCollection"; features: unknown[] } {
  const files = unzipSync(zipBytes);
  const kmlName = Object.keys(files).sort().find((name) => name.toLowerCase().endsWith(".kml"));
  if (!kmlName) throw new Error("Official boundary zip holds no .kml file");
  const kml = new TextDecoder("utf-8").decode(files[kmlName]);
  const features = [...kml.matchAll(/<Placemark\b[\s\S]*?<\/Placemark>/g)].map((match) => {
    const block = match[0];
    const properties: Record<string, string> = {};
    const name = /<name>([\s\S]*?)<\/name>/.exec(block);
    if (name) properties.name = decodeXmlText(name[1] as string);
    for (const field of block.matchAll(/<SimpleData name="([^"]+)">([\s\S]*?)<\/SimpleData>/g)) {
      properties[field[1] as string] = decodeXmlText(field[2] as string);
    }
    for (const field of block.matchAll(/<Data name="([^"]+)">\s*<value>([\s\S]*?)<\/value>/g)) {
      properties[field[1] as string] = decodeXmlText(field[2] as string);
    }
    const polygons = [...block.matchAll(/<Polygon\b[\s\S]*?<\/Polygon>/g)].map((polygon) => {
      const outer = ringsIn(polygon[0], "outerBoundaryIs");
      if (outer.length !== 1) throw new Error(`KML polygon needs exactly one outer ring (${properties.name ?? "unnamed"})`);
      return [outer[0] as number[][], ...ringsIn(polygon[0], "innerBoundaryIs")];
    });
    const geometry = polygons.length === 0
      ? null
      : polygons.length === 1
        ? { type: "Polygon", coordinates: polygons[0] }
        : { type: "MultiPolygon", coordinates: polygons };
    return { type: "Feature", properties, geometry };
  });
  return { type: "FeatureCollection", features };
}

/** The first GeoJSON FeatureCollection object embedded in a web map page. A
 * Folium/Leaflet export writes it as a JavaScript literal
 * (`var geo_json_… = {"type": "FeatureCollection", …};`), so the object is
 * found by locating the `"type": "FeatureCollection"` member, walking back to
 * the `{` that opens its object, and scanning forward with a JSON-aware
 * bracket count (strings and escapes respected) to the matching `}`. */
export function extractEmbeddedFeatureCollection(html: string): unknown {
  const marker = /"type"\s*:\s*"FeatureCollection"/g;
  let hit = marker.exec(html);
  while (hit !== null) {
    let start = hit.index;
    let depth = 0;
    let inString = false;
    for (let i = hit.index - 1; i >= 0; i -= 1) {
      const ch = html[i];
      if (ch === "}" ) depth += 1;
      else if (ch === "{") {
        if (depth === 0) { start = i; break; }
        depth -= 1;
      }
    }
    if (html[start] === "{") {
      depth = 0;
      for (let i = start; i < html.length; i += 1) {
        const ch = html[i];
        if (inString) {
          if (ch === "\\") i += 1;
          else if (ch === "\"") inString = false;
          continue;
        }
        if (ch === "\"") inString = true;
        else if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            try {
              const parsed: unknown = JSON.parse(html.slice(start, i + 1));
              if (isRecord(parsed) && parsed.type === "FeatureCollection" && Array.isArray(parsed.features)) return parsed;
            } catch {
              // Not a standalone JSON literal (a template or a string-wrapped
              // copy); keep looking at the next marker.
            }
            break;
          }
        }
      }
    }
    hit = marker.exec(html);
  }
  throw new Error("Official boundary page embeds no GeoJSON FeatureCollection");
}

/** True when every point of the ring lies on one line (or all coincide), so
 * the ring provably encloses nothing. The line runs from the first point to
 * the point farthest from it: anchoring on the first *different* point would
 * let a near-duplicate vertex (float noise) shrink every cross product under
 * the tolerance and condemn a real polygon. A self-crossing ring can also sum
 * to zero area without being empty; it is not degenerate and is left alone. */
function isDegenerateRing(ring: unknown): boolean {
  if (!Array.isArray(ring)) return false;
  const points = ring as number[][];
  const [ox = 0, oy = 0] = points[0] ?? [];
  const offsets = points.map((point) => [(point[0] ?? 0) - ox, (point[1] ?? 0) - oy] as const);
  const [dx, dy] = offsets.reduce((far, next) => (next[0] ** 2 + next[1] ** 2 > far[0] ** 2 + far[1] ** 2 ? next : far), [0, 0] as const);
  if (dx === 0 && dy === 0) return true;
  return offsets.every(([px, py]) => Math.abs(px * dy - py * dx) <= 1e-12);
}

/** A hole smaller than this (square degrees; about ten square metres at
 * mid latitudes) is a digitizing sliver, never a real exclusion. Riverside
 * County's Nov 2026 layer carries 94 such holes on one Hemet trustee area,
 * each a few points and under a square metre; the boundary check rejects
 * the smallest of them as zero-area. */
const SLIVER_AREA_SQ_DEG = 1e-9;
/** The same for a whole piece the boundary check already rejects. Its box may
 * be larger (about a hundred square metres), since a thin diagonal needle has
 * a wide box and no area: Campbell County VA's precinct 401 carries one six
 * metres long. */
const SPECK_AREA_SQ_DEG = 1e-8;

function isSliverRing(ring: unknown, limit = SLIVER_AREA_SQ_DEG): boolean {
  if (!Array.isArray(ring) || ring.length === 0) return false;
  // Bounding-box area bounds the enclosed area from above and, unlike the
  // shoelace sum, cannot read zero for a self-crossing ring of real extent.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const point of ring as number[][]) {
    const [x = 0, y = 0] = point;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return (maxX - minX) * (maxY - minY) < limit;
}

/** Official layers sometimes carry a hole with no area (a digitizing slip:
 * three copies of one point) or with a sliver of area (see
 * SLIVER_AREA_SQ_DEG). It removes nothing from the district, but the
 * boundary check rejects zero-area rings, so drop such holes. A multi-part
 * layer can carry the same slip as a whole piece (Douglas County's MUD
 * Subdivision 4 has a three-point sliver); a piece with no area adds no
 * territory, so it goes too while at least one real piece remains, as does a
 * sliver-sized piece the boundary check cannot use (Greenville NC's District
 * 1 carries one of about a hundredth of a square metre). Any other malformed
 * ring stays and fails the boundary check. A single polygon's outer ring is
 * never touched. */
export function dropDegenerateHoles(geometry: unknown): unknown {
  if (!isRecord(geometry) || !Array.isArray(geometry.coordinates)) return geometry;
  const clean = (polygon: unknown) => Array.isArray(polygon)
    ? polygon.filter((ring, index) => index === 0 || (!isDegenerateRing(ring) && !isSliverRing(ring)))
    : polygon;
  if (geometry.type === "Polygon") return { ...geometry, coordinates: clean(geometry.coordinates) };
  if (geometry.type === "MultiPolygon") {
    const pieces = geometry.coordinates.map(clean);
    const real = pieces.filter((polygon) => !Array.isArray(polygon) || !(isDegenerateRing(polygon[0]) ||
      (isSliverRing(polygon[0], SPECK_AREA_SQ_DEG) && !isValidLocalBoundaryGeometry({ type: "Polygon", coordinates: [polygon[0]] }))));
    return { ...geometry, coordinates: real.length > 0 ? real : pieces };
  }
  return geometry;
}

/** A feature with no shape, or whose every piece is a sliver the boundary
 * check cannot use. */
function isSpeck(geometry: unknown): boolean {
  if (geometry === null || geometry === undefined) return true;
  if (!isRecord(geometry) || !Array.isArray(geometry.coordinates) || isValidLocalBoundaryGeometry(geometry)) return false;
  const pieces = geometry.type === "Polygon" ? [geometry.coordinates]
    : geometry.type === "MultiPolygon" ? geometry.coordinates : [];
  return pieces.length > 0 && pieces.every((piece) =>
    Array.isArray(piece) && (isDegenerateRing(piece[0]) || isSliverRing(piece[0], SPECK_AREA_SQ_DEG)));
}

class ArcGisQueryError extends Error {}

export function ringArea(ring: number[][]): number {
  let twice = 0;
  for (let index = 1; index < ring.length; index += 1) {
    const [ax = 0, ay = 0] = ring[index - 1] as number[];
    const [bx = 0, by = 0] = ring[index] as number[];
    twice += ax * by - bx * ay;
  }
  return Math.abs(twice) / 2;
}

function ringContainsPoint(ring: number[][], point: number[]): boolean {
  let inside = false;
  for (let index = 1; index < ring.length; index += 1) {
    const [ax = 0, ay = 0] = ring[index - 1] as number[];
    const [bx = 0, by = 0] = ring[index] as number[];
    const [px = 0, py = 0] = point;
    if ((ay > py) !== (by > py) && px < (bx - ax) * (py - ay) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

/** An ArcGIS server groups rings into polygons by orientation, so a layer
 * whose district body was digitized the "wrong" way round comes back as a
 * tiny outer ring with the whole district as its hole (Portland's Council
 * District 4, 2026-11-07: an 85-point island "containing" the 2,845-point
 * district). A hole larger than its outer is that mistake, and the feature's
 * rings are regrouped by containment instead: largest ring first, each
 * smaller ring a hole of the smallest outer that contains it, otherwise an
 * outer of its own. Features with consistent nesting are left exactly as
 * served, so their reviewed hashes do not move. */
export function regroupMisnestedRings(geometry: unknown): unknown {
  if (!isRecord(geometry) || !Array.isArray(geometry.coordinates)) return geometry;
  const polygons: number[][][][] = geometry.type === "Polygon"
    ? [geometry.coordinates as number[][][]]
    : geometry.type === "MultiPolygon" ? geometry.coordinates as number[][][][] : [];
  const misnested = polygons.some((polygon) =>
    Array.isArray(polygon) && polygon.length > 1 && polygon.slice(1).some((hole) => ringArea(hole) > ringArea(polygon[0] as number[][])));
  if (!misnested) return geometry;
  const rings = polygons.flat().filter((ring) => Array.isArray(ring) && ring.length >= 4)
    .sort((a, b) => ringArea(b) - ringArea(a));
  const outers: number[][][][] = [];
  for (const ring of rings) {
    const point = ring[0] as number[];
    const parent = [...outers].reverse().find((polygon) =>
      ringContainsPoint(polygon[0] as number[][], point) && !polygon.slice(1).some((hole) => ringContainsPoint(hole, point)));
    if (parent) parent.push(ring);
    else outers.push([ring]);
  }
  return outers.length === 1 ? { type: "Polygon", coordinates: outers[0] } : { type: "MultiPolygon", coordinates: outers };
}

function signedArea(ring: number[][]): number {
  const [ox = 0, oy = 0] = ring[0] ?? [];
  let twice = 0;
  for (let index = 1; index < ring.length; index += 1) {
    const [ax = 0, ay = 0] = ring[index - 1] as number[];
    const [bx = 0, by = 0] = ring[index] as number[];
    twice += (ax - ox) * (by - oy) - (bx - ox) * (ay - oy);
  }
  return twice / 2;
}

// About a tenth of a millimetre: a point this close to a line is on it.
const ON_LINE_DEGREES = 1e-9;

type Segment = readonly [number, number, number, number];

/** The outer line's segments that come near the box: the only ones a point
 * inside it can sit on. */
function segmentsNear(ring: number[][], [west, south, east, north]: [number, number, number, number]): Segment[] {
  const near: Segment[] = [];
  for (let index = 1; index < ring.length; index += 1) {
    const [ax = 0, ay = 0] = ring[index - 1] as number[];
    const [bx = 0, by = 0] = ring[index] as number[];
    if (Math.max(ax, bx) < west - ON_LINE_DEGREES || Math.min(ax, bx) > east + ON_LINE_DEGREES ||
      Math.max(ay, by) < south - ON_LINE_DEGREES || Math.min(ay, by) > north + ON_LINE_DEGREES) continue;
    near.push([ax, ay, bx, by]);
  }
  return near;
}

function onSegments(segments: readonly Segment[], [px = 0, py = 0]: number[]): boolean {
  return segments.some(([ax, ay, bx, by]) => {
    const dx = bx - ax;
    const dy = by - ay;
    const length = dx * dx + dy * dy;
    const along = length === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length));
    return Math.hypot(ax + along * dx - px, ay + along * dy - py) <= ON_LINE_DEGREES;
  });
}

function ringBox(ring: number[][]): [number, number, number, number] {
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (const [x = 0, y = 0] of ring) {
    if (x < west) west = x;
    if (x > east) east = x;
    if (y < south) south = y;
    if (y > north) north = y;
  }
  return [west, south, east, north];
}

/** Whether a ring lies on the polygon's land, holes excluded. The rings may
 * share points or whole edges, which say nothing about the side, so corners
 * and edge midpoints that sit on the outer line are skipped. */
function polygonHoldsRing(polygon: number[][][], ring: number[][]): boolean {
  const [outer, ...holes] = polygon as [number[][], ...number[][][]];
  const [west, south, east, north] = ringBox(outer);
  const [ringWest, ringSouth, ringEast, ringNorth] = ringBox(ring);
  if (ringEast < west || ringWest > east || ringNorth < south || ringSouth > north) return false;
  const near = segmentsNear(outer, [ringWest, ringSouth, ringEast, ringNorth]);
  const samples = ring.slice(1).flatMap((point, index) => {
    const [ax = 0, ay = 0] = ring[index] as number[];
    const [bx = 0, by = 0] = point;
    return [point, [(ax + bx) / 2, (ay + by) / 2]];
  }).filter((point) => !onSegments(near, point));
  const held = samples.filter((point) => ringContainsPoint(outer, point) && !holes.some((hole) => ringContainsPoint(hole, point)));
  return held.length * 2 > samples.length;
}

/** Some ArcGIS servers answer a many-ring feature with every ring as a piece
 * of its own, so a hole arrives as filled land (Elizabeth City NC's wards,
 * 2026-12-22). The ring keeps its direction: a one-ring piece that lies
 * inside a larger piece and winds the other way is that piece's hole. A real
 * island winds the same way as the land around it and stays a piece.
 * Features without this pattern are returned exactly as served, so their
 * reviewed hashes do not move. */
export function nestExplodedHoles(geometry: unknown): unknown {
  if (!isRecord(geometry) || geometry.type !== "MultiPolygon" || !Array.isArray(geometry.coordinates)) return geometry;
  const polygons = geometry.coordinates as number[][][][];
  if (polygons.some((polygon) => !Array.isArray(polygon) || !Array.isArray(polygon[0]))) return geometry;
  const pieces = polygons.map((polygon) => ({ polygon: [...polygon], area: signedArea(polygon[0] as number[][]) }));
  const holes = new Set<(typeof pieces)[number]>();
  // Largest first, so a piece already known to be a hole never owns another.
  for (const piece of [...pieces].sort((a, b) => Math.abs(b.area) - Math.abs(a.area))) {
    if (piece.polygon.length !== 1) continue;
    // Most maps wind every piece the same way and need no geometry work.
    if (!pieces.some((other) => Math.sign(other.area) === -Math.sign(piece.area) && Math.abs(other.area) > Math.abs(piece.area))) continue;
    const ring = piece.polygon[0] as number[][];
    const owner = pieces
      .filter((other) => !holes.has(other) && Math.abs(other.area) > Math.abs(piece.area) &&
        polygonHoldsRing(other.polygon, ring))
      .sort((a, b) => Math.abs(a.area) - Math.abs(b.area))[0];
    if (!owner || Math.sign(owner.area) === Math.sign(piece.area)) continue;
    owner.polygon.push(ring);
    holes.add(piece);
  }
  if (holes.size === 0) return geometry;
  const nested = pieces.filter((piece) => !holes.has(piece)).map((piece) => piece.polygon);
  return nested.length === 1 ? { type: "Polygon", coordinates: nested[0] } : { type: "MultiPolygon", coordinates: nested };
}

async function readFeatureCollection(
  spec: BoundarySourceSpec,
  url: URL,
  fetchImpl: FetchLike
): Promise<{ features: unknown[]; truncated: boolean }> {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`Official boundary source returned HTTP ${response.status}: ${url}`);
  const body: unknown = spec.kind === "kml_zip"
    ? kmlZipToFeatureCollection(await readArrayBuffer(response, url))
    : spec.kind === "html_geojson"
      ? extractEmbeddedFeatureCollection(new TextDecoder("utf-8").decode(await readArrayBuffer(response, url)))
      : await response.json();
  if (isRecord(body) && isRecord(body.error)) {
    throw new ArcGisQueryError(`Official boundary source rejected the query (${String(body.error.message ?? "error")}): ${url}`);
  }
  if (!isRecord(body) || body.type !== "FeatureCollection" || !Array.isArray(body.features)) {
    throw new Error(`Official boundary source did not return a GeoJSON FeatureCollection: ${url}`);
  }
  const truncated = body.exceededTransferLimit === true ||
    (isRecord(body.properties) && body.properties.exceededTransferLimit === true);
  return { features: body.features, truncated };
}

// A precinct layer answers a seat's query in pages (ArcGIS maxRecordCount,
// commonly 1000-2000). Follow resultOffset until the server stops flagging a
// truncated page; any other source kind must come back whole.
const MAX_ARCGIS_PAGES = 50;

export async function fetchSourceFeatures(
  spec: BoundarySourceSpec,
  fetchImpl: FetchLike
): Promise<{ url: string; features: Record<string, unknown>[] }> {
  let url = sourceRequestUrl(spec);
  const collected: unknown[] = [];
  let page = 0;
  let truncated = true;
  while (truncated) {
    const pageUrl = new URL(url);
    if (page > 0) pageUrl.searchParams.set("resultOffset", String(collected.length));
    let result;
    try {
      result = await readFeatureCollection(spec, pageUrl, fetchImpl);
    } catch (error) {
      const retryBare = error instanceof ArcGisQueryError && page === 0 && spec.kind === "arcgis" &&
        spec.match.values.every((entry) => INTEGER_RE.test(entry));
      if (!retryBare) throw error;
      url = sourceRequestUrl(spec, false);
      result = await readFeatureCollection(spec, url, fetchImpl);
    }
    collected.push(...result.features);
    truncated = result.truncated;
    page += 1;
    if (truncated && (spec.kind !== "arcgis" || result.features.length === 0 || page >= MAX_ARCGIS_PAGES)) {
      throw new Error(`Official boundary source truncated its answer: ${url}`);
    }
  }
  const wanted = new Set(spec.match.values);
  const features = collected.filter((feature): feature is Record<string, unknown> =>
    isRecord(feature) && isRecord(feature.properties) &&
    wanted.has(String(feature.properties[spec.match.field] ?? "").trim()));
  const seen = features.map((feature) => String((feature.properties as Record<string, unknown>)[spec.match.field]).trim());
  const missing = spec.match.values.filter((entry) => !seen.includes(entry));
  if (missing.length > 0 || (!spec.dissolve && seen.length !== spec.match.values.length)) {
    throw new Error(`Official boundary source feature set is incomplete or duplicated (${spec.match.field}; missing: ${missing.join(", ") || "none"}): ${url}`);
  }
  for (const feature of features) {
    const grouped = regroupMisnestedRings(feature.geometry);
    feature.geometry = dropDegenerateHoles(spec.kind === "arcgis" ? nestExplodedHoles(grouped) : grouped);
  }
  const valueOf = (feature: Record<string, unknown>) =>
    String((feature.properties as Record<string, unknown>)[spec.match.field]).trim();
  const drawn = new Set(features.filter((feature) => isValidLocalBoundaryGeometry(feature.geometry)).map(valueOf));
  // A dissolved layer can also carry a whole feature that is only a speck
  // (Virginia's statewide precinct layer has a few, some with no shape at
  // all). It adds no territory, so skip it while the value has a real piece.
  const usable = features.filter((feature) =>
    !(spec.dissolve && drawn.has(valueOf(feature)) && isSpeck(feature.geometry)));
  for (const feature of usable) {
    if (!isValidLocalBoundaryGeometry(feature.geometry)) {
      throw new Error(`Official boundary source returned unusable geometry for ${spec.match.field}=${String((feature.properties as Record<string, unknown>)[spec.match.field])}`);
    }
  }
  usable.sort((a, b) => String((a.properties as Record<string, unknown>)[spec.match.field])
    .localeCompare(String((b.properties as Record<string, unknown>)[spec.match.field])));
  return { url: url.toString(), features: usable };
}

function polygonsOf(geometry: unknown): Polygon[] {
  const value = geometry as { type: string; coordinates: unknown[] };
  return value.type === "Polygon" ? [value.coordinates] : value.coordinates as Polygon[];
}

/** Pieces are kept side by side as one MultiPolygon. The eligibility check
 * treats that as their union, so a line shared by two pieces is not an edge. */
export function combineFeatureGeometries(features: Record<string, unknown>[]): unknown {
  const polygons = features.flatMap((feature) => polygonsOf(feature.geometry));
  return polygons.length === 1
    ? { type: "Polygon", coordinates: polygons[0] }
    : { type: "MultiPolygon", coordinates: polygons };
}

// About a kilometre; only has to clear the 25 m edge margin.
const FRAME_PADDING_DEGREES = 0.01;

/** Everything around `geometry` that lies outside `limit`, as exclusion
 * geometry: a frame around the area with the limit cut out of it, plus the
 * limit's own holes. Stored next to the untouched official lines, it trims
 * the area to the limit without computing a new line, and the eligibility
 * check gives the trimmed edge the same margin as any other. */
export function outsideOf(limit: unknown, geometry: unknown): unknown {
  const limits = polygonsOf(limit) as number[][][][];
  const outers = limits.map((polygon) => polygon[0] as number[][]);
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (const polygon of polygonsOf(geometry) as number[][][][]) {
    const box = ringBox(polygon[0] as number[][]);
    west = Math.min(west, box[0]);
    south = Math.min(south, box[1]);
    east = Math.max(east, box[2]);
    north = Math.max(north, box[3]);
  }
  west = Math.max(-180, west - FRAME_PADDING_DEGREES);
  south = Math.max(-90, south - FRAME_PADDING_DEGREES);
  east = Math.min(180, east + FRAME_PADDING_DEGREES);
  north = Math.min(90, north + FRAME_PADDING_DEGREES);
  const frame = [[west, south], [east, south], [east, north], [west, north], [west, south]];
  // A piece of the limit can sit inside another piece's hole (a town's
  // island), so that hole keeps the piece as land.
  const holes = limits.flatMap((polygon) => polygon.slice(1))
    .map((hole) => [hole, ...outers.filter((outer) => polygonHoldsRing([hole], outer))]);
  return holes.length === 0
    ? { type: "Polygon", coordinates: [frame, ...outers] }
    : { type: "MultiPolygon", coordinates: [[frame, ...outers], ...holes] };
}

export async function fetchLocalBoundarySource(
  payload: LocalBoundaryImport,
  fetchImpl: FetchLike = fetch
): Promise<LocalBoundarySource> {
  const included = [];
  for (const spec of payload.sources) included.push(await fetchSourceFeatures(spec, fetchImpl));
  const excluded = [];
  for (const spec of payload.exclusion_sources) excluded.push(await fetchSourceFeatures(spec, fetchImpl));
  const sourceSha256 = createHash("sha256")
    .update(stableJson({
      sources: included.map((entry) => entry.features),
      exclusions: excluded.map((entry) => entry.features),
    }))
    .digest("hex");
  const sourceUrls = [...included, ...excluded].map((entry) => entry.url);
  return {
    geometry: combineFeatureGeometries(included.flatMap((entry) => entry.features)),
    exclusionGeometry: excluded.length === 0 ? null : combineFeatureGeometries(excluded.flatMap((entry) => entry.features)),
    sourceSha256,
    sourceUrl: sourceUrls[0] as string,
    sourceUrls,
  };
}

export async function insertReviewedLocalBoundary(
  db: Queryable,
  payload: LocalBoundaryImport,
  source: LocalBoundarySource
): Promise<string> {
  if (!payload.expected_source_sha256 || payload.expected_source_sha256 !== source.sourceSha256) {
    throw new Error("Official GIS response changed since review; repeat dry-run and source comparison");
  }
  // boundary_source_url holds one URL; the note keeps every source queried.
  const reviewNote = source.sourceUrls.length > 1
    ? `${payload.review_note.trim()} Sources: ${source.sourceUrls.join(" ")}`
    : payload.review_note;
  await db.query("BEGIN");
  try {
    const district = await db.query<{ id: string }>(
      `INSERT INTO public.districts
         (district_type, geoid_compact, name, state, state_fips, population)
       VALUES ('local_special', $1, $2, $3, $4, NULL)
       ON CONFLICT (district_type, geoid_compact) DO NOTHING
       RETURNING id`,
      [payload.district_key, payload.district_name, payload.state, STATE_FIPS_BY_ABBREVIATION[payload.state]]
    );
    const id = district.rows[0]?.id;
    if (!id) throw new Error(`District ${payload.district_key} already exists; refusing to replace reviewed geometry`);
    await db.query(
      `INSERT INTO public.local_special_boundaries
         (district_id, geometry, exclusion_geometry, boundary_source_url, boundary_source_sha256,
          boundary_vintage, eligibility_source_url, review_status, reviewed_at, review_note)
       VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7, 'verified', now(), $8)`,
      [id, JSON.stringify(source.geometry),
        source.exclusionGeometry === null ? null : JSON.stringify(source.exclusionGeometry),
        source.sourceUrl, source.sourceSha256, payload.boundary_vintage,
        payload.eligibility_source_url, reviewNote]
    );
    await db.query("COMMIT");
    return id;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
