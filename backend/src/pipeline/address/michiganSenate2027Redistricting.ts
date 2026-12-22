// Michigan State Senate district override from January 1, 2027.
//
// Senate Districts 1-11, 13, 23 and 24 have new lines. The senators elected
// in November 2026 represent them from noon Eastern on January 1, 2027
// (Mich. Const. art. XI, sec. 2); until then the sitting senators represent
// the 2024 lines. https://www.senate.michigan.gov/senators/district-maps/
//
// The geocoder's configured vintage (ACS2024_Current) keeps answering with
// the 2024 lines, so from that moment a Michigan address asks the same
// geocoder once more, for the 2026 Senate layer. District numbers did not
// change, so the `districts` rows stay valid; only which one an address falls
// in changed. The ZIP crosswalk is already built on the 2026 lines.
//
// Like the U.S. House override (usHouse2026Redistricting.ts), a failed lookup
// fails the address resolution instead of serving the old district.
import {
  type AddressDistrictKey,
  type AddressDistrictResolution,
  resolveAddressDistrictKeysFromGeographies,
} from "./addressDistrictResolver.js";
import { type CensusAddressGeocoderOptions, CensusAddressGeocoderError } from "./censusAddressGeocoder.js";

export const MICHIGAN_SENATE_2027_EFFECTIVE_AT = new Date("2027-01-01T12:00:00-05:00");
export const MICHIGAN_SENATE_2027_LAYER_NAME = "2026 State Legislative Districts - Upper";
export const MICHIGAN_SENATE_2027_GEOCODER_OPTIONS = {
  vintage: "ACS2026_Current",
  layers: MICHIGAN_SENATE_2027_LAYER_NAME,
} satisfies CensusAddressGeocoderOptions;

const MICHIGAN_FIPS = "26";

function isMichiganSenateKey(key: AddressDistrictKey): boolean {
  return key.district_type === "state_upper" && key.geoid_compact.startsWith(MICHIGAN_FIPS);
}

/** The Michigan Senate key still on the old lines once the new ones are in force; null otherwise. */
export function staleMichiganSenateKey(
  keys: readonly AddressDistrictKey[],
  now: Date = new Date()
): AddressDistrictKey | null {
  if (now < MICHIGAN_SENATE_2027_EFFECTIVE_AT) {
    return null;
  }
  return keys.find((key) => isMichiganSenateKey(key) && key.layer_name !== MICHIGAN_SENATE_2027_LAYER_NAME) ?? null;
}

/**
 * Swap a stale Michigan Senate key for the district on the new lines. `locate`
 * repeats the caller's geocoder lookup with MICHIGAN_SENATE_2027_GEOCODER_OPTIONS;
 * it is not called when nothing is stale.
 */
export async function applyMichiganSenate2027Redistricting(
  resolution: AddressDistrictResolution,
  locate: () => Promise<{ geographies: unknown }>
): Promise<AddressDistrictResolution> {
  const staleKey = staleMichiganSenateKey(resolution.district_keys);
  if (!staleKey) {
    return resolution;
  }
  const located = resolveAddressDistrictKeysFromGeographies((await locate()).geographies).district_keys;
  // None is a layer gap; two is a point on a shared line. Neither names the
  // address's senator.
  if (located.length !== 1 || !isMichiganSenateKey(located[0])) {
    throw new CensusAddressGeocoderError(
      "bad_response",
      `2026 Michigan Senate lookup did not return one district for an address in ${staleKey.geoid_compact}: ` +
        `[${located.map((key) => key.geoid_compact).join(", ")}]`
    );
  }
  return {
    ...resolution,
    district_keys: resolution.district_keys.map((key) => (key === staleKey ? located[0] : key)),
  };
}
