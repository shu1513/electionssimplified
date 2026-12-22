import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveAddressToDistricts } from "../../../src/pipeline/address/addressResolverService.js";

// 17500 Livernois Ave, Detroit: Senate District 8 on the 2024 lines, District 3
// on the new ones (both answers recorded from the live geocoder, 2026-12-22).
const ADDRESS = "17500 Livernois Ave, Detroit, MI 48221";
const COORDINATES = { lat: 42.420979256999, lng: -83.140932162725 };
const BEFORE = "2027-01-01T16:59:59Z";
const NOON_EASTERN = "2027-01-01T17:00:00Z";

const senate = (geoid: string) => ({ GEOID: geoid, NAME: `State Senate District ${Number(geoid.slice(2))}`, MTFCC: "G5210" });
const OLD_LINES = {
  "2024 State Legislative Districts - Upper": [senate("26008")],
  "2024 State Legislative Districts - Lower": [{ GEOID: "26008", NAME: "State House District 8", MTFCC: "G5220" }],
};
const NEW_LAYER = "2026 State Legislative Districts - Upper";

// Answers both geocoder endpoints, by the vintage asked for.
function censusFetch(options: { newDistricts?: string[]; newStatus?: number; oldLines?: Record<string, unknown> } = {}) {
  return vi.fn(async (input: unknown) => {
    const url = new URL(String(input));
    const isNew = url.searchParams.get("vintage") === "ACS2026_Current";
    if (isNew && options.newStatus) {
      return new Response("down", { status: options.newStatus });
    }
    const geographies = isNew
      ? { [NEW_LAYER]: (options.newDistricts ?? ["26003"]).map(senate) }
      : (options.oldLines ?? OLD_LINES);
    const result = url.pathname.endsWith("/coordinates")
      ? { geographies }
      : {
          addressMatches: [
            { matchedAddress: ADDRESS.toUpperCase(), coordinates: { x: COORDINATES.lng, y: COORDINATES.lat }, geographies },
          ],
        };
    return new Response(JSON.stringify({ result }), { status: 200 });
  });
}

function memoryCache() {
  const entries = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => entries.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => entries.set(key, value)),
  };
}

type Options = NonNullable<Parameters<typeof resolveAddressToDistricts>[2]>;

async function resolveKeys(fetchImpl: ReturnType<typeof censusFetch>, options: Options = {}) {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const result = await resolveAddressToDistricts({ query }, ADDRESS, {
    ...options,
    geocoderOptions: { fetchImpl: fetchImpl as unknown as typeof fetch, retryDelayMs: 0 },
  });
  return result.district_keys.map((key) => `${key.district_type}:${key.geoid_compact}`);
}

describe("Michigan Senate lines from January 1, 2027", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["address", {}],
    ["coordinate", { coordinates: COORDINATES }],
  ])("switches at noon Eastern on the %s path and leaves the State House district alone", async (_path, options) => {
    const fetchImpl = censusFetch();
    vi.setSystemTime(new Date(BEFORE));
    expect(await resolveKeys(fetchImpl, options)).toEqual(["state_upper:26008", "state_lower:26008"]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(NOON_EASTERN));
    expect(await resolveKeys(fetchImpl, options)).toEqual(["state_upper:26003", "state_lower:26008"]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("ignores an answer cached before the switch, then reuses the new one", async () => {
    const fetchImpl = censusFetch();
    const cache = memoryCache();
    vi.setSystemTime(new Date(BEFORE));
    await resolveKeys(fetchImpl, { cache });
    await resolveKeys(fetchImpl, { cache });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(NOON_EASTERN));
    expect(await resolveKeys(fetchImpl, { cache })).toContain("state_upper:26003");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(await resolveKeys(fetchImpl, { cache })).toContain("state_upper:26003");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not look up other states again", async () => {
    vi.setSystemTime(new Date(NOON_EASTERN));
    const fetchImpl = censusFetch({ oldLines: { "2024 State Legislative Districts - Upper": [senate("27008")] } });
    expect(await resolveKeys(fetchImpl)).toEqual(["state_upper:27008"]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the lookup fails", { newStatus: 503 }, "http_error"],
    ["no district matches", { newDistricts: [] }, "bad_response"],
    ["the point is on a shared line", { newDistricts: ["26003", "26008"] }, "bad_response"],
  ])("fails, uncached, rather than serve the old district when %s", async (_case, answers, code) => {
    vi.setSystemTime(new Date(NOON_EASTERN));
    const cache = memoryCache();
    await expect(resolveKeys(censusFetch(answers), { cache })).rejects.toMatchObject({
      name: "CensusAddressGeocoderError",
      code,
    });
    expect(cache.set).not.toHaveBeenCalled();
  });
});
