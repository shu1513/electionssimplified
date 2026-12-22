import type { Pool, PoolClient } from "pg";

import {
  buildAddressLookupCacheKey,
  DEFAULT_ADDRESS_LOOKUP_CACHE_TTL_SECONDS,
  readAddressLookupCache,
  type AddressLookupCacheClient,
  writeAddressLookupCache,
} from "./addressResolutionCache.js";
import {
  type CensusAddressCoordinates,
  type CensusAddressGeocodeResult,
  type CensusAddressGeocoderOptions,
  CensusAddressGeocoderError,
  type CensusCoordinatesGeocodeResult,
  DEFAULT_CENSUS_ADDRESS_GEOCODER_BENCHMARK,
  DEFAULT_CENSUS_ADDRESS_GEOCODER_LAYERS,
  DEFAULT_CENSUS_ADDRESS_GEOCODER_VINTAGE,
  geocodeAddressWithCensusFallbacks,
  geocodeCoordinatesWithCensus,
} from "./censusAddressGeocoder.js";
import {
  type AddressDistrictKey,
  type AddressDistrictResolverWarning,
  resolveAddressDistrictKeysFromGeographies,
} from "./addressDistrictResolver.js";
import {
  type AddressDistrictLookupKey,
  type AddressResolvedDistrict,
  lookupAddressDistricts,
} from "./addressDistrictLookup.js";
import { lookupLocalSpecialDistrictKeys } from "./localSpecialDistrictEligibility.js";
import {
  applyMichiganSenate2027Redistricting,
  MICHIGAN_SENATE_2027_GEOCODER_OPTIONS,
  staleMichiganSenateKey,
} from "./michiganSenate2027Redistricting.js";
import {
  applyUsHouse2026Redistricting,
  locateCensusBlockInteriorPoint,
  lookupUsHouse120thDistrict,
  type UsHouse120thLookup,
  usHouseKeyNeedsRedistrictingOverride,
} from "./usHouse2026Redistricting.js";

import { STATE_FIPS_BY_ABBREVIATION, STATE_NAME_BY_FIPS } from "../../constants/usStates.js";

type Queryable = Pick<Pool | PoolClient, "query">;

// A local_special boundary takes part in address resolution as soon as its
// review_status is 'verified'; the importer's review gates are the only
// switch (see local_special_boundaries in migration 300).
async function addVerifiedLocalDistrictKeys(
  db: Queryable,
  keys: readonly AddressDistrictKey[],
  coordinates: CensusAddressCoordinates
): Promise<AddressDistrictKey[]> {
  const stateFips = keys.find((key) => key.district_type === "statewide")?.geoid_compact;
  if (!stateFips) return [...keys];
  return [...keys, ...await lookupLocalSpecialDistrictKeys(db, stateFips, coordinates)];
}

// A coarse (ZIP or region) input the exact pipeline cannot serve. Distinct
// codes because each needs different user copy
// (docs/plans/partial-address-scope.md); apiErrors maps them all to 422 like
// address_not_found.
export type ZipDistrictResolutionErrorCode =
  | "full_address_required"
  | "zip_not_found"
  | "zip_multi_state"
  | "zip_unsupported_region"
  | "zip_required_for_po_box"
  | "region_unsupported";

export class ZipDistrictResolutionError extends Error {
  readonly code: ZipDistrictResolutionErrorCode;

  constructor(code: ZipDistrictResolutionErrorCode, message: string) {
    super(message);
    this.name = "ZipDistrictResolutionError";
    this.code = code;
  }
}

export type AddressResolutionResult = {
  matched_address: string;
  /** null for coarse-scope results — the partial paths never geocode. */
  coordinates: {
    lat: number;
    lng: number;
  } | null;
  /** "exact" = geocoded street address (all district types); "zip" =
   * crosswalk-resolved partial ballot (statewide, plus county when the ZCTA
   * has exactly one county, plus the place / state legislative districts
   * the ZCTA lies wholly inside); "region" = area-selection partial ballot
   * (statewide, plus the incorporated place when the locality name matches
   * exactly one). */
  scope: "exact" | "zip" | "region";
  address_match_count: number;
  district_keys: AddressDistrictKey[];
  districts: AddressResolvedDistrict[];
  missing_district_keys: AddressDistrictLookupKey[];
  warnings: AddressDistrictResolverWarning[];
};

// Every upstream call of one exact lookup — coordinate lookup, address
// candidates, block point, 120th-district layer, and their retries — shares
// this budget. The browser abandons the request at 15s; the rest is for the
// district queries and the network.
export const DEFAULT_ADDRESS_RESOLVE_UPSTREAM_BUDGET_MS = 12_000;

export type AddressResolverServiceOptions = {
  /** Total time for upstream geocoder calls; defaults to DEFAULT_ADDRESS_RESOLVE_UPSTREAM_BUDGET_MS. */
  upstreamBudgetMs?: number;
  geocodeAddress?: (address: string) => Promise<CensusAddressGeocodeResult>;
  geocodeCoordinates?: (coordinates: CensusAddressCoordinates) => Promise<CensusCoordinatesGeocodeResult>;
  geocoderOptions?: CensusAddressGeocoderOptions;
  /**
   * Point lookup against TIGERweb's 120th Congressional Districts layer, used
   * only for addresses in the states that vote on redrawn House lines in
   * November 2026 (usHouse2026Redistricting.ts). Injectable for tests; the
   * default shares the geocoder's fetch and timeout settings.
   */
  lookupUsHouse120thDistrict?: UsHouse120thLookup;
  /**
   * Interior point of the address's census block, used as the 120th-layer
   * lookup point on the address-string path: the one-line geocoder places
   * the address on the street centerline, and a centerline point on a
   * boundary street matches both districts. Null falls back to the address
   * point. Injectable for tests; the default is one extra geocoder call.
   */
  locateCensusBlockInteriorPoint?: (address: string) => Promise<CensusAddressCoordinates | null>;
  cache?: AddressLookupCacheClient;
  cacheTtlSeconds?: number;
  /**
   * Client-supplied coordinates for the address (from the Google Places
   * autocomplete selection). When present the resolver looks districts up by
   * point instead of re-parsing the address string with the Census one-line
   * geocoder — venue-style addresses (stadiums, campuses) are routinely
   * absent from the Census street-range data even though Google locates
   * them. The address-string path stays as the fallback.
   */
  coordinates?: CensusAddressCoordinates;
  /**
   * Opt-in to the ZIP partial-ballot path. Default false so every existing
   * caller — most importantly the authenticated saved-address updater, which
   * must never replace a complete district set with a coarse one — keeps
   * exact-only behavior: a ZIP-shaped input fails fast with
   * full_address_required instead of dying in the geocoder.
   */
  allowPartial?: boolean;
  /**
   * Two-letter state from the server-classified Google region selection
   * (retrieve response `state`). Presence routes the request to the region
   * partial-ballot path — only under allowPartial, like the ZIP path.
   */
  regionState?: string;
  /**
   * Locality name from the same region selection ("Los Angeles"), when
   * Google named one. Used only to look for the matching incorporated
   * place's races; no match just means statewide only.
   */
  regionLocality?: string;
  /**
   * Five-digit ZIP from the same region selection, present when the pick
   * was a street (Google `route`): the ZIP crosswalks then add the county
   * and state legislative races a locality name cannot.
   */
  regionPostalCode?: string;
};

function effectiveGeocoderCacheContext(options: CensusAddressGeocoderOptions | undefined): {
  benchmark: string;
  vintage: string;
  layers: string;
} {
  return {
    benchmark: options?.benchmark?.trim() || DEFAULT_CENSUS_ADDRESS_GEOCODER_BENCHMARK,
    vintage: options?.vintage?.trim() || DEFAULT_CENSUS_ADDRESS_GEOCODER_VINTAGE,
    layers: options?.layers?.trim() || DEFAULT_CENSUS_ADDRESS_GEOCODER_LAYERS,
  };
}

// A bare ZIP (optionally ZIP+4). Anything else — including "Austin, TX
// 78701, USA" — stays on the exact geocoder pipeline.
const ZIP_INPUT_PATTERN = /^(\d{5})(?:-\d{4})?$/;

// A post-office box ("PO Box 211", "P.O. Box 211", "Post Office Box 211").
// No geocoder can place one — the box sits at the post office, not at the
// voter's home — and Google autocomplete even "corrects" such input to an
// unrelated house ("PO Box 211, Gustavus" became 211 Gustavus Rd). Rural
// Alaska voters have ONLY a PO Box as a public address, so the input is
// honest and common; the ZIP in it is the one location it really carries.
export const PO_BOX_INPUT_PATTERN = /\b(?:p\.?\s*o\.?|post\s+office)\s*box\b/i;

export function isPoBoxAddress(address: string): boolean {
  return PO_BOX_INPUT_PATTERN.test(address);
}

// The ZIP of a PO Box input, with the box number blanked first so a
// five-digit box ("PO Box 85106", "PO Box No. 85106", "PO Box: 85106") is
// never mistaken for one.
function extractPoBoxZip(address: string): string | null {
  const withoutBoxNumber = address.replace(
    /\b(?:p\.?\s*o\.?|post\s+office)\s*box\s*(?:#|no\.?|number|:)?\s*\d+/gi,
    " "
  );
  const zips = withoutBoxNumber.match(/\b\d{5}(?=-\d{4}\b|\b)/g);
  return zips ? zips[zips.length - 1] : null;
}

// The districts table covers 50 states + DC; these county-FIPS state
// prefixes exist in the crosswalk (149 ZCTAs) but have no districts.
const TERRITORY_STATE_FIPS = new Set(["60", "66", "69", "72", "78"]);

// State legislative races when (nearly) every resident of the ZCTA lives in
// one district of the chamber — decided block by block at import
// (import:zcta-legislative-crosswalk), so a row's non-null column IS the
// proof. Each chamber stands on its own, and a NULL means the ZCTA's
// residents straddle a line (or the state has no such chamber).
async function zctaLegislativeKeys(db: Queryable, zip5: string): Promise<AddressDistrictKey[]> {
  const legislativeRow = await db.query<{ state_lower_geoid: string | null; state_upper_geoid: string | null }>(
    `SELECT state_lower_geoid, state_upper_geoid FROM public.address_zcta_legislative WHERE zcta5 = $1`,
    [zip5]
  );
  if (legislativeRow.rows.length !== 1) {
    return [];
  }
  const keys: AddressDistrictKey[] = [];
  const { state_lower_geoid, state_upper_geoid } = legislativeRow.rows[0];
  if (state_lower_geoid !== null) {
    keys.push({
      district_type: "state_lower",
      geoid_compact: state_lower_geoid,
      source: "layer_name",
      layer_name: "zcta_legislative_crosswalk",
    });
  }
  if (state_upper_geoid !== null) {
    keys.push({
      district_type: "state_upper",
      geoid_compact: state_upper_geoid,
      source: "layer_name",
      layer_name: "zcta_legislative_crosswalk",
    });
  }
  return keys;
}

async function resolveZipToDistricts(db: Queryable, zip5: string): Promise<AddressResolutionResult> {
  const crosswalk = await db.query<{ county_geoid: string }>(
    `SELECT county_geoid FROM public.address_zcta_county WHERE zcta5 = $1 ORDER BY county_geoid`,
    [zip5]
  );
  if (crosswalk.rows.length === 0) {
    throw new ZipDistrictResolutionError(
      "zip_not_found",
      `ZIP code ${zip5} is not in the Census ZCTA data — enter a full street address`
    );
  }

  const countyGeoids = crosswalk.rows.map((row) => row.county_geoid);
  const stateFipsSet = new Set(countyGeoids.map((geoid) => geoid.slice(0, 2)));
  if (stateFipsSet.size > 1) {
    // 137 ZCTAs cross a state line; even the statewide races are ambiguous
    // there, and land-dominance is not address-dominance — refuse rather
    // than guess (docs/plans/partial-address-scope.md).
    throw new ZipDistrictResolutionError(
      "zip_multi_state",
      `ZIP code ${zip5} crosses state lines — enter a full street address`
    );
  }
  const stateFips = countyGeoids[0].slice(0, 2);
  if (TERRITORY_STATE_FIPS.has(stateFips)) {
    throw new ZipDistrictResolutionError(
      "zip_unsupported_region",
      `ZIP code ${zip5} is outside the covered 50 states and DC`
    );
  }

  // Statewide always; county only in the unambiguous single-county case.
  // Multi-county ZCTAs get statewide only — the visitor may live in any of
  // the counties, and a partial ballot must never show someone else's races.
  const districtKeys: AddressDistrictKey[] = [
    {
      district_type: "statewide",
      geoid_compact: stateFips,
      source: "layer_name",
      layer_name: "zcta_county_crosswalk",
    },
    ...(countyGeoids.length === 1
      ? [
          {
            district_type: "county",
            geoid_compact: countyGeoids[0],
            source: "layer_name",
            layer_name: "zcta_county_crosswalk",
          } satisfies AddressDistrictKey,
        ]
      : []),
  ];

  // Place races (mayor etc.) when the ZCTA lies wholly inside one legally
  // incorporated place — the import baked that containment decision into
  // address_zcta_place, so presence of a row IS the proof. Independent of
  // the county rule: an NYC ZIP spans boroughs (no single county) yet sits
  // entirely inside the city.
  const placeRow = await db.query<{ place_geoid: string }>(
    `SELECT place_geoid FROM public.address_zcta_place WHERE zcta5 = $1`,
    [zip5]
  );
  if (placeRow.rows.length === 1) {
    districtKeys.push({
      district_type: "place",
      geoid_compact: placeRow.rows[0].place_geoid,
      source: "layer_name",
      layer_name: "zcta_place_crosswalk",
    });
  }

  districtKeys.push(...(await zctaLegislativeKeys(db, zip5)));

  const districtLookup = await lookupAddressDistricts(db, districtKeys);
  return {
    matched_address: zip5,
    coordinates: null,
    scope: "zip",
    address_match_count: 1,
    district_keys: districtKeys,
    districts: districtLookup.districts,
    missing_district_keys: districtLookup.missing_district_keys,
    warnings: [],
  };
}

// Census place names carry the legal type and state ("Los Angeles city,
// California"; Alaska's consolidated "Juneau city and borough, Alaska").
// Only incorporated forms — a CDP is not a government, has no races, and is
// exactly the mailing-name trap the plan warns about; a Google locality that
// is really a CDP simply finds no match and stays statewide.
const INCORPORATED_PLACE_NAME_SUFFIXES = [
  "city",
  "city and borough",
  "town",
  "village",
  "borough",
  "municipality",
];

async function resolveRegionToDistricts(
  db: Queryable,
  input: { state: string; locality: string | null; postalCode: string | null; matchedAddress: string }
): Promise<AddressResolutionResult> {
  const stateFips = STATE_FIPS_BY_ABBREVIATION[input.state];
  if (!stateFips) {
    throw new ZipDistrictResolutionError(
      "region_unsupported",
      `That area is outside the covered 50 states and DC — enter a city, ZIP code, or street address in the US`
    );
  }

  // Statewide is always safe: a city, neighborhood, or county never crosses
  // a state line. Everything finer needs identity, not geometry.
  const districtKeys: AddressDistrictKey[] = [
    {
      district_type: "statewide",
      geoid_compact: stateFips,
      source: "layer_name",
      layer_name: "region_selection",
    },
  ];

  // Place races only on an exact, unique name match: the Google locality name
  // plus the Census legal-type suffix must equal exactly one place district
  // in the state. Zero matches (CDPs, unincorporated communities,
  // consolidated governments with decorated names) or several fall back to
  // statewide only — a partial ballot must never show someone else's races.
  const locality = input.locality?.trim();
  if (locality) {
    const stateName = STATE_NAME_BY_FIPS[stateFips];
    // The bare form first: a handful of places carry the legal type inside
    // the proper name and get no suffix ("Carson City, Nevada"). CDPs can
    // never collide with it — their names always end " CDP".
    const candidateNames = [
      `${locality}, ${stateName}`,
      ...INCORPORATED_PLACE_NAME_SUFFIXES.map((suffix) => `${locality} ${suffix}, ${stateName}`),
    ].map((name) => name.toLowerCase());
    const places = await db.query<{ geoid_compact: string }>(
      `SELECT geoid_compact FROM public.districts
       WHERE district_type = 'place' AND state = $1 AND lower(name) = ANY($2)`,
      [input.state, candidateNames]
    );
    if (places.rows.length === 1) {
      districtKeys.push({
        district_type: "place",
        geoid_compact: places.rows[0].geoid_compact,
        source: "layer_name",
        layer_name: "region_selection",
      });
    }
  }

  // A street pick names the ZIP it runs through. The ZIP crosswalks add what
  // a locality cannot — the county and the state legislative races — under
  // the same whole-ZCTA rules as a bare ZIP search, and only when the ZCTA
  // lies inside the selected state (a ZIP on a state line proves nothing).
  if (input.postalCode) {
    const crosswalk = await db.query<{ county_geoid: string }>(
      `SELECT county_geoid FROM public.address_zcta_county WHERE zcta5 = $1 ORDER BY county_geoid`,
      [input.postalCode]
    );
    const countyGeoids = crosswalk.rows.map((row) => row.county_geoid);
    if (countyGeoids.length > 0 && countyGeoids.every((geoid) => geoid.startsWith(stateFips))) {
      if (countyGeoids.length === 1) {
        districtKeys.push({
          district_type: "county",
          geoid_compact: countyGeoids[0],
          source: "layer_name",
          layer_name: "zcta_county_crosswalk",
        });
      }
      districtKeys.push(...(await zctaLegislativeKeys(db, input.postalCode)));
    }
  }

  const districtLookup = await lookupAddressDistricts(db, districtKeys);
  return {
    matched_address: input.matchedAddress,
    coordinates: null,
    scope: "region",
    address_match_count: 1,
    district_keys: districtKeys,
    districts: districtLookup.districts,
    missing_district_keys: districtLookup.missing_district_keys,
    warnings: [],
  };
}

export async function resolveAddressToDistricts(
  db: Queryable,
  address: string,
  options: AddressResolverServiceOptions = {}
): Promise<AddressResolutionResult> {
  // A PO Box is a ZIP-only input in disguise: it takes the ZIP partial path
  // (or, for exact-only callers, fails fast with copy that says why).
  if (isPoBoxAddress(address)) {
    if (!options.allowPartial) {
      throw new ZipDistrictResolutionError(
        "full_address_required",
        "A PO Box cannot be located — a full street address is required"
      );
    }
    const zip5 = extractPoBoxZip(address);
    if (!zip5) {
      throw new ZipDistrictResolutionError(
        "zip_required_for_po_box",
        "A PO Box cannot be located — add its ZIP code, or search by city"
      );
    }
    return resolveZipToDistricts(db, zip5);
  }

  const zipMatch = ZIP_INPUT_PATTERN.exec(address.trim());
  if (zipMatch) {
    if (!options.allowPartial) {
      throw new ZipDistrictResolutionError(
        "full_address_required",
        "A full street address is required — a ZIP code alone cannot determine your districts"
      );
    }
    return resolveZipToDistricts(db, zipMatch[1]);
  }

  // Region selection (city/neighborhood/county/state picked from the
  // autocomplete). The state comes from the server-classified retrieve
  // response relayed by the client — an honest chain, and the worst a forged
  // value can produce is a public statewide ballot the caller asked for.
  if (options.regionState !== undefined) {
    if (!options.allowPartial) {
      throw new ZipDistrictResolutionError(
        "full_address_required",
        "A full street address is required — an area alone cannot determine your districts"
      );
    }
    return resolveRegionToDistricts(db, {
      state: options.regionState,
      locality: options.regionLocality ?? null,
      postalCode: options.regionPostalCode ?? null,
      matchedAddress: address.trim(),
    });
  }

  // One deadline for the whole lookup. Without it the coordinate path and
  // its address-string fallback each spend their own attempts and retries,
  // and a geocoder outage answers long after the browser has given up.
  const upstreamBudgetMs = options.upstreamBudgetMs ?? DEFAULT_ADDRESS_RESOLVE_UPSTREAM_BUDGET_MS;
  if (!Number.isInteger(upstreamBudgetMs) || upstreamBudgetMs <= 0) {
    throw new TypeError(`upstreamBudgetMs must be a positive integer, got ${upstreamBudgetMs}`);
  }
  const geocoderOptions: CensusAddressGeocoderOptions = {
    ...options.geocoderOptions,
    deadlineAt: Date.now() + upstreamBudgetMs,
  };
  const geocodeAddress =
    options.geocodeAddress ?? ((input: string) => geocodeAddressWithCensusFallbacks(input, geocoderOptions));
  const lookupUsHouse120th =
    options.lookupUsHouse120thDistrict ??
    ((point: CensusAddressCoordinates) =>
      lookupUsHouse120thDistrict(point, {
        fetchImpl: geocoderOptions.fetchImpl,
        timeoutMs: geocoderOptions.timeoutMs,
        deadlineAt: geocoderOptions.deadlineAt,
      }));
  const locateBlockInteriorPoint =
    options.locateCensusBlockInteriorPoint ??
    ((input: string) => locateCensusBlockInteriorPoint(input, geocoderOptions));

  // Coordinate-first path. Never cached: the coordinates come from a Google
  // Places response, and Google's ToS forbids persisting Places data — the
  // redis cache would store them for 14 days. A dropped cache is acceptable
  // here; this path runs once per explicit dropdown selection.
  let coordinateGeocodeError: CensusAddressGeocoderError | null = null;
  if (options.coordinates) {
    const geocodeCoordinates =
      options.geocodeCoordinates ??
      ((input: CensusAddressCoordinates) => geocodeCoordinatesWithCensus(input, geocoderOptions));
    const { coordinates } = options;
    try {
      const located = await geocodeCoordinates(coordinates);
      const keyResolution = await applyMichiganSenate2027Redistricting(
        await applyUsHouse2026Redistricting(
          resolveAddressDistrictKeysFromGeographies(located.geographies),
          coordinates,
          lookupUsHouse120th
        ),
        () => geocodeCoordinatesWithCensus(coordinates, { ...geocoderOptions, ...MICHIGAN_SENATE_2027_GEOCODER_OPTIONS })
      );
      // Zero keys means the point matched no supported geography (bad
      // coordinates, or a Census data gap) — let the address-string path
      // below try, and fail with its clearer not_found if it also misses.
      if (keyResolution.district_keys.length > 0) {
        const districtKeys = await addVerifiedLocalDistrictKeys(db, keyResolution.district_keys, options.coordinates);
        const districtLookup = await lookupAddressDistricts(db, districtKeys, keyResolution.component_keys);
        return {
          matched_address: address.trim(),
          coordinates: options.coordinates,
          scope: "exact",
          address_match_count: 1,
          district_keys: districtKeys,
          districts: districtLookup.districts,
          missing_district_keys: districtLookup.missing_district_keys,
          warnings: keyResolution.warnings,
        };
      }
    } catch (error) {
      // Geocoder trouble (timeout, 5xx, malformed body) falls back to the
      // address-string path; anything else (e.g. the district DB lookup) is
      // a real failure and propagates. The error is kept: if the fallback
      // ends in not_found — predictable for the venue addresses this path
      // exists for — the response must say "upstream trouble, retry", not
      // "check your address".
      if (!(error instanceof CensusAddressGeocoderError)) {
        throw error;
      }
      coordinateGeocodeError = error;
    }
  }

  const cacheContext = effectiveGeocoderCacheContext(options.geocoderOptions);
  const cacheKey = buildAddressLookupCacheKey({ address, ...cacheContext });
  const cached = options.cache
    ? await readAddressLookupCache(options.cache, cacheKey).catch(() => null)
    : null;

  // An entry written before Michigan's new Senate lines took effect holds the
  // old district for up to 14 days; look the address up again instead.
  const resolved = cached && !staleMichiganSenateKey(cached.district_keys)
    ? cached
    : await (async () => {
        const geocoded = await geocodeAddress(address).catch((error: unknown) => {
          // not_found after a failed coordinate lookup: the string parser
          // predictably misses venue addresses, so the honest error is the
          // coordinate path's retryable one, not "address not found".
          if (coordinateGeocodeError && error instanceof CensusAddressGeocoderError && error.code === "not_found") {
            throw coordinateGeocodeError;
          }
          throw error;
        });
        const geocodedKeys = resolveAddressDistrictKeysFromGeographies(geocoded.geographies);
        // The block lookup is one more geocoder round trip, so it runs only
        // for addresses the override applies to. (The coordinate path above
        // needs none: Google points are rooftop, not centerline.)
        const lookupPoint = usHouseKeyNeedsRedistrictingOverride(geocodedKeys.district_keys)
          ? ((await locateBlockInteriorPoint(address)) ?? geocoded.coordinates)
          : geocoded.coordinates;
        const keyResolution = await applyMichiganSenate2027Redistricting(
          await applyUsHouse2026Redistricting(geocodedKeys, lookupPoint, lookupUsHouse120th),
          () => geocodeAddressWithCensusFallbacks(address, { ...geocoderOptions, ...MICHIGAN_SENATE_2027_GEOCODER_OPTIONS })
        );
        const value = {
          matched_address: geocoded.matched_address,
          coordinates: geocoded.coordinates,
          address_match_count: geocoded.address_match_count,
          district_keys: keyResolution.district_keys,
          component_keys: keyResolution.component_keys,
          warnings: keyResolution.warnings,
        };
        if (options.cache) {
          await writeAddressLookupCache(
            options.cache,
            cacheKey,
            value,
            options.cacheTtlSeconds ?? DEFAULT_ADDRESS_LOOKUP_CACHE_TTL_SECONDS
          ).catch(() => undefined);
        }
        return value;
      })();

  // Overlay is deliberately outside the geocoder cache. Review changes to a
  // local voting boundary take effect without waiting for a cached address
  // key set to expire, and no additional address leaves this resolver.
  const districtKeys = await addVerifiedLocalDistrictKeys(db, resolved.district_keys, resolved.coordinates);
  const districtLookup = await lookupAddressDistricts(db, districtKeys, resolved.component_keys);

  return {
    matched_address: resolved.matched_address,
    coordinates: resolved.coordinates,
    scope: "exact",
    address_match_count: resolved.address_match_count,
    district_keys: districtKeys,
    districts: districtLookup.districts,
    missing_district_keys: districtLookup.missing_district_keys,
    warnings: resolved.warnings,
  };
}
