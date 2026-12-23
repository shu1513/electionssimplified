import type { PoolClient } from "pg";

import { getStateNameByAbbreviation } from "../../constants/usStates.js";
import type { ElectionContestFamily, ElectionDistrictType } from "../../types/election.js";
import { normalizeElectionTitleKey } from "../../utils/normalizeElectionTitleKey.js";
import { congressionalDistrictBoardOfficeName } from "../../utils/congressionalDistrictBoardOffice.js";
import { isShadowDelegationTitle, isUsSenateOfficeTitle } from "../../utils/senateOffice.js";

type OfficeAliasRow = {
  office_id: string;
  normalized_alias: string;
};

type OfficeRow = {
  id: string;
  canonical_name: string;
};

type OfficeCandidate = {
  id: string;
  canonicalName: string;
  canonicalMatcherKey: string;
  canonicalTokens: string[];
};

type OfficeMatchInput = {
  scope: ElectionDistrictType;
  districtName: string;
  state: string;
  officialBallotTitle: string;
  discoveryContestFamily?: ElectionContestFamily;
};

type OfficeMatchMethod = "alias_exact" | "deterministic_fallback" | "none" | "ambiguous";

export type OfficeMatchResult = {
  officeId: string | null;
  method: OfficeMatchMethod;
  confidence: number;
  normalizedAlias: string;
  aliasMemoryKey: string;
  shouldPersistAlias: boolean;
};

const MIN_CONFIDENCE = 0.56;
const MIN_MARGIN = 0.12;
const US_SENATE_CANONICAL_NAME = "United States Senator";
const SHADOW_US_SENATOR_CANONICAL_NAME = "Shadow United States Senator";
const SHADOW_US_REPRESENTATIVE_CANONICAL_NAME = "Shadow United States Representative";
const US_HOUSE_CANONICAL_NAME = "United States Representative";
const STATE_UPPER_CANONICAL_NAME = "State Senator";
const STATE_LOWER_CANONICAL_NAME = "State Lower Chamber Legislator";
const EXECUTIVE_COUNCILOR_CANONICAL_NAME = "Executive Councilor";
const STATE_BOARD_OF_EDUCATION_CANONICAL_NAME = "State Board of Education Member";
const CITY_COUNCIL_MEMBER_CANONICAL_NAME = "City Council Member";
const SCHOOL_BOARD_CANONICAL_NAME = "School Board Member";
const STATE_LEVEL_JUDGE_CANONICAL_NAME = "State Level Judge";
const COUNTY_LEVEL_JUDGE_CANONICAL_NAME = "County Level Judge";
const PLACE_LEVEL_JUDGE_CANONICAL_NAME = "Place Level Judge";
const CLERK_OF_COURT_CANONICAL_NAME = "Clerk of Court";
const COUNTY_CLERK_CANONICAL_NAME = "County Clerk";
const CIVIL_COUNTY_ATTORNEY_CANONICAL_NAME = "County Attorney (Civil Cases)";
const OREGON_METRO_CANONICAL_NAMES = new Set(["Metro Councilor", "Metro Council President", "Metro Auditor"]);
const JUSTICE_OF_THE_PEACE_CANONICAL_NAME = "Justice of the Peace";
const COUNTY_COMMISSIONER_CANONICAL_NAME = "County Commissioner";
const MAGISTRATE_CANONICAL_NAME = "Magistrate";
const JUDGE_CANONICAL_NAMES = new Set([
  STATE_LEVEL_JUDGE_CANONICAL_NAME,
  COUNTY_LEVEL_JUDGE_CANONICAL_NAME,
  PLACE_LEVEL_JUDGE_CANONICAL_NAME,
  // A justice of the peace is an elected judicial officer, so the entry's own
  // contest family governs it exactly as it governs the trial-court offices:
  // a non-judicial entry never matches into it, by alias or by score.
  JUSTICE_OF_THE_PEACE_CANONICAL_NAME,
  // The local_special catalog names its court seats after the court, so the
  // alias guard, the scorer filter, and the contest-family repair need them
  // listed here to treat them as judge offices.
  "Court of Appeals Justice",
  "District Judge",
]);

export function isJudicialOfficeCanonicalName(canonicalName: string): boolean {
  return JUDGE_CANONICAL_NAMES.has(canonicalName);
}

const SCHOOL_DISTRICT_SCOPES = new Set<ElectionDistrictType>([
  "school_elementary",
  "school_secondary",
  "school_unified",
]);
const NON_US_SENATE_OFFICE_MARKERS = [
  /\bstate senate\b/,
  /\bstate senator\b/,
  /\bgovernor\b/,
  /\blieutenant governor\b/,
  /\battorney general\b/,
  /\bsecretary of state\b/,
  /\btreasurer\b/,
  /\bauditor\b/,
  /\bcomptroller\b/,
  /\bcontroller\b/,
  /\bcommissioner\b/,
  /\bsuperintendent\b/,
  /\brepresentative\b/,
  /\bhouse\b/,
  /\bassembly\b/,
  /\bdelegate\b/,
  /\bmayor\b/,
  /\bcouncil\b/,
  /\balderman\b/,
  /\bsheriff\b/,
  /\bassessor\b/,
  /\bclerk\b/,
  /\brecorder\b/,
  /\bcoroner\b/,
  /\bjudge\b/,
  /\bjustice\b/,
  /\bcourt\b/,
  /\bschool\b/,
  /\bboard of education\b/,
];
const JUDICIAL_TITLE_ALLOW_MARKERS = [
  /\bjudge\b/,
  /\bjustice\b/,
  /\bcourt\b/,
  /\bjudicial\b/,
  /\bmagistrate\b/,
  /\bretention\b/,
  /\bretain(?:ed|ing)?\b/,
];
const NON_JUDICIAL_TITLE_MARKERS = [
  // A city marshal is the city court's law-enforcement officer, on the same
  // footing as the constable below: a Louisiana city marshal is elected under
  // La. R.S. 13:1879 et seq. and the title names the court it serves ("City
  // Marshal, City Court of Shreveport"), whose court words are judicial
  // allow-markers. Without this the judge fast path returned Place Level Judge
  // at confidence 1.000 — a silent, fully confident mis-file (Shreveport live,
  // three qualifiers). The office is catalogued in its own right (migration
  // 224), so a stamped-judicial marshal title still resolves through the alias
  // table and the token scorer.
  /\bmarshal\b/,
  // A constable is the justice court's law-enforcement officer, not one of its
  // judges, and Louisiana titles the seat by the court it serves ("Constable
  // 2nd Justice Court", "Constable Justice of the Peace Ward 7") — every one of
  // those court words is a judicial allow-marker. Without this the judge
  // fallback would hand a judicial-family constable entry to a judge office.
  /\bconstable\b/,
  /\bdistrict attorney\b/,
  /\bcounty district attorney\b/,
  /\bprosecuting attorney\b/,
  /\bcounty prosecutor\b/,
  /\bprosecutor\b/,
  /\battorney general\b/,
  /\bgovernor\b/,
  /\blieutenant governor\b/,
  /\bsenate\b/,
  /\bsenator\b/,
  /\brepresentative\b/,
  /\bhouse\b/,
  /\bassembly\b/,
  /\bdelegate\b/,
  /\bmayor\b/,
  /\bcity council\b/,
  /\btown council\b/,
  /\bcouncil member\b/,
  /\balderman\b/,
  /\bsheriff\b/,
  /\bassessor\b/,
  /\bclerk\b/,
  /\brecorder\b/,
  /\btreasurer\b/,
  /\bcoroner\b/,
  /\bsecretary of state\b/,
  /\bauditor\b/,
  /\bcomptroller\b/,
  /\bcontroller\b/,
  /\bcounty commissioner\b/,
  /\bboard of supervisors\b/,
  /\bsuperintendent\b/,
  /\bschool board\b/,
  /\bboard of education\b/,
];
// Tuned so a plain partial token overlap (around F1 ~= 0.5) is rejected unless boosted by stronger
// canonical phrase agreement. This keeps deterministic fallback conservative.
const STOPWORDS = new Set([
  "of",
  "the",
  "and",
  "for",
  "in",
  "to",
  "primary",
  "general",
  "runoff",
  "special",
  "election",
  "vacancy",
  "unexpired",
  "term",
]);

function normalizeMatcherText(value: string): string {
  return value
    .toLowerCase()
    .replace(/\bu\.?\s*s\.?\b/g, "united states")
    // Several cities title the office as one word ("City of Flagstaff
    // Councilmember", live); the catalog and its aliases key on the two-word
    // form, and one word tokenizes into zero overlap.
    .replace(/\bcouncilmembers?\b/g, "council member")
    // New York, Oregon and New England title the seat "Councilor" ("City of
    // Syracuse Councilor-at-Large", Onondaga County BOE, live; "City of Albany
    // Councilor-Ward 3a", OR live). The catalog and its aliases key on
    // "council member"; the one-word form shares zero tokens with it once the
    // seat designator is gone, so every such seat wrote a NULL-office shell.
    // Same treatment as "councilmember" above.
    .replace(/\bcouncill?ors?\b/g, "council member")
    // Maui County titles each council seat by its residency area after a dash
    // ("Maui County Councilmember - Lanai", "... - Makawao-Haiku-Paia"; all
    // nine seats live). The area names the seat, not the office; left in, it
    // sits in the key as a stray word and every seat wrote a NULL-office
    // shell. Runs before the punctuation fold, which would erase the dash
    // that marks the seat. A leadership word in the tail (chair, president,
    // vice) names a different post, so that form is left alone.
    .replace(/\bcouncil member\s+[-–—]\s+(?!.*\b(?:chair|chairman|chairperson|chairwoman|president|vice)\b)[a-z0-9 .'’-]+$/, "council member")
    // California-style county ballots title the supervisor seat by its
    // governing body ("MEMBER, BOARD OF SUPERVISORS DISTRICT NO. 5", San
    // Diego live); the catalog keys on "County Supervisor", and the body
    // form tokenizes into zero overlap ("supervisors" ≠ "supervisor").
    .replace(/\bmember,? board of supervisors\b/g, "county supervisor")
    // "TREASURER/TAX COLLECTOR" (San Diego live) is the county treasurer's
    // combined office; the compound form scores 1-of-3 token overlap against
    // "County Treasurer" and misses the confidence floor.
    .replace(/\btreasurer\s*[/-]\s*tax collector\b/g, "treasurer")
    // "(s)" is an optional-plural marker on the office word, never a word of
    // its own: St. Tammany Parish LA titles 19 live seats "Constable(s) Justice
    // of the Peace Ward N" and "Justice(s) of the Peace ...". The generic
    // punctuation fold below would leave a stray "s" token mid-phrase, which
    // both breaks the office phrase and costs a token of precision — the
    // constable form failed at exactly 0.520, the same way Jefferson's did.
    // Dropped before that fold so the phrase survives intact.
    .replace(/\(s\)/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    // Louisiana's SOS concatenates the office name onto the ballot title, so
    // every justice-of-the-peace contest reads "Justice of the Peace Justice
    // of the Peace Ward N" (Caddo Parish live; the same source doubles
    // "Magistrate Magistrate Section"). Collapse the repeat so the key names
    // the office once and every parish's JP seats share one alias key. Runs
    // after punctuation folding so a separator between the two copies does
    // not hide the repeat.
    .replace(/\bjustice of the peace (?=justice of the peace\b)/g, "")
    // Illinois titles the county legislature "County Board" ("County Board
    // Member #10", "Knox County Board District 1", "Stephenson County Board B
    // District Member"); Virginia and New York name the body ("Powhatan County
    // Board of Supervisors", "Lewis County Board of Legislators"). All of them
    // are the catalog's County Supervisor. Left alone, "county board member"
    // shares three of four words with County Board of Review Member and one
    // with County Supervisor, so the scorer filed these seats under the tax
    // appeals board and learned ~40 such aliases. Other county boards keep
    // their own words: "board of review", "board of education", "board of
    // commissioners" and the like all follow "county board" with "of", which
    // the lookahead leaves untouched. Runs after the punctuation fold and
    // whitespace collapse above so that "Board  of Commissioners" (two
    // spaces) or "Board-of-Commissioners" reads as one space before "of" and
    // the lookahead still sees it.
    .replace(/\bcounty board of (?:supervisors|legislators)\b/g, "county supervisor")
    .replace(/\bcounty board(?: members?)?\b(?! (?:of|supervisors?|chair|chairman|president)\b)/g, "county supervisor");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const GENERIC_DISTRICT_SUFFIX_TOKENS = new Set([
  "county",
  "parish",
  "borough",
  "city",
  "town",
  "village",
  "township",
  "municipality",
]);

function districtNameCore(rawDistrictName: string): string {
  const preComma = normalizeMatcherText(rawDistrictName.split(",")[0] ?? "");
  const tokens = preComma.split(" ").filter((token) => token.length > 0);
  while (tokens.length > 0 && GENERIC_DISTRICT_SUFFIX_TOKENS.has(tokens[tokens.length - 1] ?? "")) {
    tokens.pop();
  }
  return tokens.join(" ");
}

const GENERIC_DISTRICT_SUFFIX_PATTERN = [...GENERIC_DISTRICT_SUFFIX_TOKENS].join("|");

function stripJurisdictionPrefixes(value: string, input: { districtName: string; state: string }): string {
  let next = value;

  const districtName = normalizeMatcherText(input.districtName);
  if (districtName.length > 0) {
    // The leading "of" belongs to the jurisdiction phrase, not the office
    // ("Prosecuting Attorney of Elkhart County"); leaving it behind produces a
    // dangling connector that misses the alias table.
    const districtPattern = new RegExp(`\\b(?:of )?${escapeRegExp(districtName)}\\b`, "g");
    next = next.replace(districtPattern, " ");
  }

  // District rows are stored as "Harris County, Texas" while ballot titles say
  // "Harris County Judge", so the full-name strip above never fires. Strip the
  // district's proper-noun core ("harris") first — deliberately keeping the
  // generic civic word ("county") — so the remaining title ("county judge")
  // still matches catalog names/aliases keyed on the bare office title.
  const core = districtNameCore(input.districtName);
  if (core.length >= 2) {
    // "<office> of <Core> County" is the one form where the generic civic word
    // is part of the jurisdiction phrase rather than a modifier on the office,
    // so it goes with the core ("Prosecuting Attorney of Elkhart County, 34th
    // Judicial Circuit", IN live: kept "county" and scored 0.25 into District
    // Attorney, blocking the prosecutor contest in every Indiana county). The
    // civic word is required here — without it the phrase is an ordinary
    // "of <place>" suffix whose bare-office handling below is already correct.
    // The lookahead keeps the phrase whenever it modifies a governing body that
    // follows it ("Member of Cook County Board of Commissioners"): there the
    // county word belongs to the body's name, and taking it left
    // "member board of commissioners", which mis-scored into County Board of
    // Review Member — a confidently wrong match the writer would then persist
    // as an alias.
    const ofCorePattern = new RegExp(
      `\\bof ${escapeRegExp(core)} (?:${GENERIC_DISTRICT_SUFFIX_PATTERN})\\b(?! (?:board|commission|council|court))`,
      "g"
    );
    next = next.replace(ofCorePattern, " ");

    const corePattern = new RegExp(`\\b${escapeRegExp(core)}\\b`, "g");
    next = next.replace(corePattern, " ");
  }

  const stateLower = input.state.trim().toLowerCase();
  if (stateLower.length > 0) {
    if (/^[a-z]{2}$/.test(stateLower)) {
      const stateName = getStateNameByAbbreviation(stateLower);
      if (stateName) {
        const normalizedStateName = normalizeMatcherText(stateName);
        const stateNamePattern = new RegExp(`\\b${escapeRegExp(normalizedStateName)}\\b`, "g");
        next = next.replace(stateNamePattern, " ");
      }
      const stateAbbrevPattern = new RegExp(`\\b${escapeRegExp(stateLower)}\\b`, "g");
      next = next.replace(stateAbbrevPattern, " ");
    } else {
      const normalizedStateName = normalizeMatcherText(stateLower);
      if (normalizedStateName.length > 0) {
        const stateNamePattern = new RegExp(`\\b${escapeRegExp(normalizedStateName)}\\b`, "g");
        next = next.replace(stateNamePattern, " ");
      }
    }
  }

  // New York titles its town and village seats "<Office>, Town of <Name>" /
  // "<Office>, Village of <Name>" (Westchester County BOE, live). The core
  // strip above removes the proper noun; the dangling connector would miss
  // the alias table the same way "city of" did.
  next = next
    .replace(/\bstate of\b/g, " ")
    .replace(/\bcounty of\b/g, " ")
    .replace(/\bcity of\b/g, " ")
    .replace(/\btown of\b/g, " ")
    .replace(/\bvillage of\b/g, " ");

  return next.replace(/\s+/g, " ").trim();
}

// A LEADERSHIP-of-the-body contest elects a different office than a member
// seat: "President of the Cook County Board of Commissioners" is the county
// executive, and comma forms ("President, Middlesex County Commissioners",
// "Chair, County Board of Commissioners") lose their connectors in
// normalization, so no fixed lookbehind can see them. Singularizing such a
// title scores it ~0.92 into the member office — a confidently wrong,
// alias-persisted match; with the rewrites skipped it under-scores (~0.4) and
// falls safely to no-match. Position matters: only a leadership word BEFORE
// the body phrase names the leadership post. A TRAILING one is a seat
// descriptor on a member seat ("JACKSON COUNTY BOARD OF COMMISSIONERS
// CHAIRMAN", NC live: the chairman is elected to the board) and must keep the
// rewrite.
const LEADERSHIP_BEFORE_COMMISSION_BODY_PATTERN =
  /\b(?:president|chair(?:man|woman|person)?|director)\b[a-z ]*\bcommission/;

function singularizeCommissionerBodyForms(value: string): string {
  if (LEADERSHIP_BEFORE_COMMISSION_BODY_PATTERN.test(value)) {
    return value;
  }
  return (
    value
      // North Carolina certifications title every county-commission seat by its
      // governing body ("ALAMANCE COUNTY BOARD OF COMMISSIONERS DISTRICT 02",
      // ~150 live rows); the catalog keys on "County Commissioner" and the body
      // form's plural tokenizes into near-zero overlap ("commissioners" ≠
      // "commissioner"). The "county"-anchored phrase leaves city boards of
      // commissioners (place scope) untouched. (Lives here, after the
      // jurisdiction strip, so the county's own name never sits inside the
      // body phrase.)
      .replace(/\bcounty board of commissioners\b/g, "county commissioner")
      // Bare plural body form without "board of" ("Middlesex County
      // Commissioners", official NJ title, live: wrote a NULL-office shell).
      // The "of"-lookbehind leaves every "board of commissioners" phrase
      // alone — the county form was already rewritten above, and city board
      // phrases must keep their plural so they do not over-match the member
      // office. Not before "court": the Texas "Commissioners Court" governing
      // body keeps its official plural so its key stays faithful for aliasing.
      .replace(/(?<!\bof )\bcommissioners\b(?! court\b)/g, "commissioner")
      // Utah titles the county-commission seat by its governing body plus a
      // seat letter ("Utah County Commission Seat A", live: four NULL-office
      // shells); the catalog keys on the member office. The seat letter itself
      // is stripped by the seat-designator rule below.
      .replace(/\bcounty commission\b/g, "county commissioner")
  );
}

// An independent fire district titles each board seat by the district's own
// name ("Holley-Navarre Fire District Seat 3", "Navarre Beach Fire Rescue
// District, Seat 5" — Santa Rosa County FL live, 13 seats across five
// districts on the Nov 2026 ballot). The district is its own taxing body, not
// the county, so the jurisdiction strip never removes its proper noun: the
// name both dilutes the token overlap against the catalog office (Fire
// Control District Commissioner) and differs per district, so no fixed alias
// can cover the family. The live titles scored 0.40-0.57 against the 0.56
// floor and stranded NULL-office shells. Map the named body form onto the
// office it elects, consuming the name (up to four tokens — "Avalon
// Beach-Mulat" is the longest live one) so what remains is the catalog's own
// key. Applied to canonical names too, where it is a no-op by construction.
//
// A fire district elects more than its board, so the fold has to be exact. New
// York's Town Law §174 seats an elected district treasurer alongside the board
// of fire commissioners, and the district phrase is common to both. The fold
// therefore runs LAST — after the seat strip — and is anchored to the WHOLE
// remaining key, so a title that still names another role cannot match it. An
// unanchored substring fold scored "Smithtown Fire District Treasurer" 1.009
// into this office and persisted the alias.
const FIRE_DISTRICT_SEAT_KEY_PATTERN =
  /^(?:[a-z0-9]+ ){0,4}fire (?:(?:control|rescue|protection|suppression|and rescue) )?district(?: (?:board member|board|commission|commissioner))?$/;
const FIRE_DISTRICT_OFFICE_KEY = "fire control district commissioner";
// Roles a fire district or utility board elects or appoints that are NOT its
// board seat. The anchor above already excludes them when they trail the
// district phrase; this also covers the comma form ("Treasurer, Smithtown Fire
// District", "Superintendent, Water and Sewer Commission"), whose leading role
// word the anchor's name prefix would otherwise absorb. "Director" is left
// out on purpose: in many special districts it IS the board seat ("Soil and
// Water Conservation Director", Goochland County VA live).
const FIRE_DISTRICT_NON_BOARD_ROLE_PATTERN =
  /\b(?:treasurer|secretary|clerk|chief|marshal|collector|assessor|auditor|attorney|superintendent|manager)\b/;

function mapFireDistrictBodyForms(value: string): string {
  if (FIRE_DISTRICT_NON_BOARD_ROLE_PATTERN.test(value)) {
    return value;
  }
  return FIRE_DISTRICT_SEAT_KEY_PATTERN.test(value) ? FIRE_DISTRICT_OFFICE_KEY : value;
}

// A water and sewer utility board titles its seats by the body's own name
// ("Brunswick-Glynn County Joint Water & Sewer Commissioner, At Large Post 2",
// Glynn County GA live). Like a fire district, the body's name is not the
// districts row's name, so the jurisdiction strip leaves part of it behind
// ("brunswick county joint") and no fixed alias can cover every utility. Fold
// the whole remaining key onto the catalog office. Same exactness rules as the
// fire fold: anchored to the whole key, run after the seat strip, and skipped
// when the key still names a non-board role.
const WATER_SEWER_SEAT_KEY_PATTERN =
  /^(?:[a-z0-9]+ ){0,4}water (?:and )?sewer (?:commission|commissioner|authority|board)(?: member)?$/;
const WATER_SEWER_OFFICE_KEY = "water and sewer commissioner";

function mapWaterSewerBodyForms(value: string): string {
  if (FIRE_DISTRICT_NON_BOARD_ROLE_PATTERN.test(value)) {
    return value;
  }
  return WATER_SEWER_SEAT_KEY_PATTERN.test(value) ? WATER_SEWER_OFFICE_KEY : value;
}

// A reviewed local_special body titles its board seat by its own name, and
// the districts row IS that body ("Ada County Highway District Commissioner,
// District 3" on the Ada County Highway District row; "College of Western
// Idaho Trustee, Zone 2" on the College of Western Idaho row — Ada County ID
// live, four NULL-office shells). The jurisdiction strip removes the whole
// name and leaves a bare role word ("commissioner", "trustee") that no alias
// can safely own at local_special scope: a fire district, a port, or a
// library board titles its seat with the same word. Fold the named body form
// onto the office it elects BEFORE the jurisdiction strip, so the body's
// generic kind survives. The seat wordings accepted are the ones the office's
// seeded aliases carry, because an alias is unreachable from a body-named
// row: the strip would leave "commission member", which matches nothing.
// Same exactness rules as the fire fold: the seat is
// stripped first, the pattern is anchored to the whole key, and a key that
// still names a non-board role is left alone.
const LOCAL_BODY_SEAT_KEY_FOLDS: ReadonlyArray<readonly [RegExp, string]> = [
  // District of Columbia ANC seats, one per single-member district row
  // (DC:ANC:1A01). The seat is the SMD code ("1A01": ward, commission letter,
  // two digits) or the commission ("ANC 1A"), in any order around the role:
  // "Advisory Neighborhood Commissioner, SMD 1A01", "Advisory Neighborhood
  // Commission 1A Single Member District 1A01", "ANC 6B04 Commissioner".
  // The commission straddling Wards 3 and 4 writes "3/4G01", which
  // normalizes with the slash gone.
  [/^(?:advisory neighborhood commission(?:er| member)?|anc(?= .*\b(?:(?:3 ?4|[1-8])[a-g](?:\d{2})?|commissioner)\b))(?: (?:(?:3 ?4|[1-8])[a-g](?:\d{2})?|single member district|smd|district|commissioner|commission member|member))*$/, "advisory neighborhood commissioner"],
  [/^(?:[a-z0-9]+ ){0,4}highway district (?:commissioner|commission member)$/, "highway district commissioner"],
  [/^(?:[a-z0-9]+ ){0,4}college (?:of (?:[a-z0-9]+ ){1,3})?trustee$/, "community college trustee"],
  // California prints the board seat as "Palomar Community College District
  // Governing Board Member, Trustee Area 1" on a row named for the trustee
  // area, so the strip cannot remove the district name. The seat strip has no
  // "trustee area" form, so the fold accepts it here.
  [/^(?:[a-z0-9]+ ){0,4}community college district governing board member(?: trustee area (?:no )?\d+)?$/, "community college trustee"],
  // "Santa Clara Valley Water District Director, District 7" on the
  // CA:SCVWD:7 row (Santa Clara County CA live). Water-and-sewer boards have
  // their own fold above; this one is for a water district whose seat is a
  // director.
  [/^(?:[a-z0-9]+ ){0,5}water district (?:director|board member)$/, "water district director"],
  // Regional water bodies that are water districts in all but name: "Mojave
  // Water Agency Director, Division 6", "San Bernardino Valley Water
  // Conservation District Director, Division 4", "Municipal Water District of
  // Orange County Director, Division 2", "Inland Empire Utilities Agency
  // Director, Division 4" (San Bernardino and Orange counties CA live).
  [/^(?!.*\bsoil\b)(?:[a-z0-9]+ ){0,5}water (?:agency|authority|conservation district) (?:director|board member)$/, "water district director"],
  [/^(?:[a-z0-9]+ ){0,3}municipal water district of (?:[a-z0-9]+ ){1,3}(?:director|board member)$/, "water district director"],
  [/^(?:[a-z0-9]+ ){0,5}(?:utilities|utility) agency (?:director|board member)$/, "utility district director"],
  // East Bay bodies on their own ward rows (Alameda County CA live): "East Bay
  // Municipal Utility District Director, Ward 7", "East Bay Regional Park
  // District Director, Ward 3", "Midpeninsula Regional Open Space District
  // Director, Ward 1", "Bay Area Rapid Transit District Director, District 4",
  // "Alameda-Contra Costa Transit District Director, Ward 3".
  [/^(?:[a-z0-9]+ ){0,5}municipal utility district (?:director|board member)$/, "municipal utility district director"],
  [/^(?:[a-z0-9]+ ){0,5}(?:park|recreation|park and recreation|recreation and park|regional park) district (?:director|board member)$/, "park district director"],
  [/^(?:[a-z0-9]+ ){0,5}open space district (?:director|board member)$/, "open space district director"],
  [/^(?:[a-z0-9]+ ){0,5}transit district (?:director|board member)$/, "transit district director"],
  // "Member, State Board of Equalization, District 2" on the CA:BOE:2 row:
  // the jurisdiction strip would leave a bare "member".
  [/^(?:member )?(?:of the )?(?:state )?board of equalization(?: member)?$/, "state board of equalization member"],
  // A school board seat written on its own trustee-area row ("Torrance
  // Unified School District Governing Board Member, Trustee Area E" on the
  // CA:TUSD:E row). The seat strip has no "trustee area" form, so the fold
  // accepts it, as the community-college fold does.
  [/^(?:[a-z0-9]+ ){0,6}school district (?:governing board member|board member|board of education member|board of trustees member|trustee|school director)(?: trustee area (?:no )?[a-z0-9]+)?$/, "school board member"],
  // "Public Hospital District No. 1 Commissioner, Position 3" (WA): the seat
  // strip reads "District No. 1" as a seat and leaves "public hospital
  // commissioner", so the district word is optional here.
  [/^(?:[a-z0-9]+ ){0,5}(?:public )?(?:hospital|health ?care)(?: district(?: no \d+)?)? (?:director|commissioner|board member)$/, "hospital district director"],
  // Florida districts on their own polygons: "Orange Soil and Water
  // Conservation District Supervisor, District 3", "South Broward Drainage
  // District Supervisor, Zone 4", "Coral Springs Improvement District
  // Supervisor, Seat 4", "Vista Lakes Community Development District
  // Supervisor, Seat 3" (the CDD rule above already reduces the last one).
  [/^(?:[a-z0-9]+ ){0,6}(?:community development district|cdd) supervisor$/, "community development district supervisor"],
  [/^(?:[a-z0-9]+ ){0,4}soil (?:and |& )?water conservation (?:district )?(?:supervisor|director|board member)$/, "soil and water conservation district supervisor"],
  [/^(?:[a-z0-9]+ ){0,5}(?:water control|drainage|improvement) district (?:supervisor|board member|commissioner)$/, "water control district supervisor"],
  // Boards found by the 2026-10 county inventories, each on its own polygon:
  // "Rossmoor Community Services District Director", "Chino Valley Independent
  // Fire District Director", "Oro Loma Sanitary District Director, Division 3",
  // "San Diego County Board of Education Member, Trustee Area 3", "Harris
  // County Emergency Services District No. 9 Commissioner, Position 2",
  // "Metropolitan Water Reclamation District Commissioner", "Cook County Board
  // of Review Commissioner, District 1".
  [/^(?:[a-z0-9]+ ){0,5}community services district (?:director|board member)$/, "community services district director"],
  [/^(?:[a-z0-9]+ ){0,5}(?:independent )?fire (?:protection |rescue )?district (?:director|board member)$/, "fire protection district director"],
  [/^(?:[a-z0-9]+ ){0,5}(?:sanitary|sanitation|wastewater) district (?:director|trustee|board member)$/, "sanitary district director"],
  [/^(?:[a-z0-9]+ ){0,4}county board of education (?:member|trustee)(?: trustee area (?:no )?[a-z0-9]+)?$/, "county board of education member"],
  [/^(?:[a-z0-9]+ ){0,5}emergency services(?: district(?: no \d+)?)? (?:commissioner|board member)$/, "emergency services district commissioner"],
  [/^(?:[a-z0-9]+ ){0,4}water reclamation district commissioner$/, "water reclamation district commissioner"],
  [/^(?:[a-z0-9]+ ){0,3}board of review (?:commissioner|member)$/, "board of review commissioner"],
];
// Every office a body fold can land on. The token scorer vetoes a non-board
// role title against these, because the fold's own refusal only helps when the
// title reaches it: "Highway District Treasurer" on a county-named row skips
// the fold, keeps all three tokens, and scored 0.667 into the commissioner
// office with the alias persisted.
const BODY_FOLD_OFFICE_KEYS: ReadonlySet<string> = new Set([
  FIRE_DISTRICT_OFFICE_KEY,
  WATER_SEWER_OFFICE_KEY,
  ...LOCAL_BODY_SEAT_KEY_FOLDS.map(([, officeKey]) => officeKey),
]);

// Seat words the generic seat strip does not know: California special
// districts number their seats as "Area 3" (Eden Township Healthcare
// District, Hayward Area Recreation and Park District) and "Division 5" (Oro
// Loma Sanitary District, water districts). Only the trailing designator goes,
// so a body named "Hayward Area ..." keeps its name.
const LOCAL_BODY_TRAILING_AREA_PATTERN = /\s+(?:trustee area|area|division|subdistrict|subdivision)\s+(?:no\s+)?[a-z0-9]+$/;
// A term-length tag after the seat ("Trustee Area 2, Short Term", "Area 1 -
// Short Term", "Unexpired Term") describes the term, not the office.
const LOCAL_BODY_TRAILING_TERM_PATTERN = /\s+(?:short|full|unexpired|partial)\s+term$/;

function mapLocalBodySeatForms(normalizedTitle: string): string | null {
  const withoutSeat = stripSeatSuffixes(normalizedTitle)
    .replace(LOCAL_BODY_TRAILING_TERM_PATTERN, "")
    .replace(LOCAL_BODY_TRAILING_AREA_PATTERN, "")
    .replace(LOCAL_BODY_TRAILING_TERM_PATTERN, "");
  if (FIRE_DISTRICT_NON_BOARD_ROLE_PATTERN.test(withoutSeat)) {
    return null;
  }
  for (const [pattern, officeKey] of LOCAL_BODY_SEAT_KEY_FOLDS) {
    if (pattern.test(withoutSeat)) {
      return officeKey;
    }
  }
  return null;
}

// What a numbered/lettered seat designator can look like once normalized:
// "5", "5a", "II", "A". Letter-only seats are as common as numbers on live
// ballots — New Orleans and Shreveport council districts run A-E, Utah
// commission seats A-D — and before this alternation carried a bare letter the
// letter survived the strip: "Council Member, District A" kept a stray "a"
// token and scored 0.571 (ambiguous, no office) where "District 1" resolved at
// 1.000. The Roman-numeral alternative already accepted i/v/x/l as bare
// letters, so accepting the rest is the consistent reading, not a widening of
// what counts as a seat: a single letter standing alone after ward/district/
// seat/zone/part/precinct is never an office word.
const SEAT_DESIGNATOR = String.raw`(?:\d+[a-z]{0,2}|[ivxl]+|[a-z])`;

function stripSeatSuffixes(value: string): string {
  const withoutSeat = singularizeCommissionerBodyForms(value)
    // A numbered judicial circuit/district is the seat's jurisdiction, not part
    // of the office name: "Prosecuting Attorney of Elkhart County, 34th
    // Judicial Circuit" (IN live) and "State Attorney, 4th Judicial Circuit"
    // (FL) are the ordinary county prosecutor. Single instances were previously
    // papered over with per-number aliases ("prosecuting attorney 60th judicial
    // circuit", "district attorney 22nd judicial district court"), which cannot
    // scale to every circuit number in every state. Runs before the generic
    // ordinal-district rule so "4th Judicial District" is not half-stripped,
    // and before Louisiana's justice-court rules, which key on "justice court"
    // rather than on "judicial".
    .replace(
      /\b(?:\d+(?:st|nd|rd|th)|[ivxl]+)\s+judicial\s+(?:circuit|district)(?: court)?\b/g,
      " "
    )
    .replace(/\bjudicial\s+(?:circuit|district)(?: court)?\s+(?:no )?\d+[a-z]?\b/g, " ")
    // A Florida community development district (Fla. Stat. ch. 190) is named
    // after the development it serves, and the ballot title is the district
    // name plus the seat: "Lake Powell Residential Golf Community Development
    // District, Seat 2" (Bay County live — two contested seats, four qualified
    // candidates, all stranded at method=none). The proper name is the seat's
    // jurisdiction, not part of the office, and it cannot be removed by the
    // jurisdiction strip: that keys on the districts row, which is the COUNTY
    // (Bay), while the title names the CDD. Reduce it to the bare civic phrase
    // the catalog holds. Candidate lists abbreviate the phrase ("Lake Powell
    // Residential Golf CDD, Seat 2"), so the bare token folds the same way.
    //
    // The consumed prefix must be the district's proper name ONLY. §190.006(4)
    // makes supervisor the sole elected CDD office, but a title such as
    // "Treasurer, Lake Powell ... Community Development District" names a
    // DIFFERENT job, and deleting its function noun here would hand it the
    // supervisor office at full confidence — the same silent-wrong-match class
    // as the marshal-to-judge bug, and invisible to the function-noun veto
    // because the noun is gone before matching starts. A role word in the
    // prefix leaves the title untouched, which falls through to the honest
    // low-confidence fallback. "Supervisor" itself stays strippable: that IS
    // this office, so "Supervisor, <name> CDD, Seat 2" should resolve.
    .replace(/^(.*?)\b(?:community development district|cdd)\b/, (match, prefix: string) =>
      /\b(?:assessor|attorney|auditor|chair(?:man|person)?|clerk|collector|commissioner|constable|coroner|council|director|judge|justice|marshal|mayor|member|president|secretary|sheriff|treasurer|trustee)\b/.test(
        prefix
      )
        ? match
        : "community development district"
    )
    // Louisiana numbers its justice-of-the-peace COURTS and titles both the JP
    // seat and its constable seat by the court ("Justice of the Peace 2nd
    // Justice Court" / "Constable 2nd Justice Court", Jefferson Parish live:
    // the constable form failed the matcher outright at 0.520 and took the
    // whole payload down). The numbered court is the seat; the office is the
    // bare justice of the peace or constable.
    .replace(/\b(?:\d+[a-z]{0,2}|[ivxl]+) justice court\b/g, " ")
    // Orleans Parish titles its constable seat by the municipal court it serves
    // ("Constable 1st City Court"). Anchored on the constable word so a JUDGE
    // title keeps its court words — there the court names the office, not the
    // seat.
    .replace(/(?<=\bconstable )(?:\d+[a-z]{0,2}|[ivxl]+) (?:city|parish) court\b/g, " ")
    // Caddo Parish names the constable's seat by the JP court's ward
    // ("Constable Justice of the Peace Ward 7"). The court phrase is the seat
    // designator on a LAW-ENFORCEMENT office; only the leading constable word
    // names it. The ward number goes with the generic ward rule below.
    .replace(/(?<=\bconstable )justice of the peace\b/g, " ")
    .replace(/\boffice (?:no )?\d+\b/g, " ")
    // Oregon titles a council seat by ward AND lettered position ("City of
    // Hillsboro Council Member, Ward 1, Position A", live: three NULL-office
    // shells at ambiguous 0.571). The ward number went with the generic ward
    // rule below, but the position rule accepted digits only, so the stray
    // "position a" tokens survived. Arkansas uses the numbered form ("City
    // Council Member, Ward 2, Position 1", Fayetteville). A position is the
    // same seat designator as Place and Seat, letter or number.
    .replace(new RegExp(String.raw`\bposition (?:no )?${SEAT_DESIGNATOR}\b`, "g"), " ")
    // Texas titles at-large council seats by "Place" ("City of Amarillo
    // Councilmember, Place 1" through "Place 4", live: all four wrote
    // NULL-office shells at ambiguous 0.571 because the surviving "place 1"
    // tokens diluted the overlap with City Council Member). The number is the
    // seat, exactly like Position and Office No. above. A number is required,
    // so the catalog's own "Place Level Judge" key is untouched.
    .replace(new RegExp(String.raw`\bplace (?:no )?${SEAT_DESIGNATOR}\b`, "g"), " ")
    // "Council District No. 5" (Seattle live) titles the council-member SEAT
    // by its district; a plain seat strip would leave the bare token
    // "council", which under-tokenizes against "City Council Member". Map
    // the phrase to the office the seat belongs to before the generic strip.
    // Not when "member of" already governs it ("For Member of County Council
    // (District 1)", Howard County MD live — one qualifier word may sit in
    // between): the office word is already present and the mapping would
    // duplicate it ("member of county council member"); the generic district
    // strip below handles that seat form.
    .replace(
      new RegExp(String.raw`(?<!\bmember of (?:[a-z]+ )?)\bcouncil (?:district|dist) (?:no )?${SEAT_DESIGNATOR}\b`, "g"),
      "council member"
    )
    // "for" is removed with the seat it introduces: "Council Member for
    // District 2" (Fort Worth, live) must reduce to "council member", not
    // "council member for" — the dangling connector misses the alias table
    // and left ten council elections office-less.
    .replace(new RegExp(String.raw`\bfor (?:district|dist) (?:no )?${SEAT_DESIGNATOR}\b`, "g"), " ")
    // Interposed "No." ("District No. 5", San Diego/Seattle live) and
    // Honolulu's abbreviated Roman form ("Dist II") are the same seat suffix;
    // both previously survived the strip and produced zero-overlap keys.
    .replace(new RegExp(String.raw`\b(?:district|dist) (?:no )?${SEAT_DESIGNATOR}\b`, "g"), " ")
    .replace(/\b\d+(st|nd|rd|th)\s+district\b/g, " ")
    // Caddo Parish LA subdivides a ward's JP court and names the piece after
    // the community it covers ("Justice of the Peace Ward 2, Vivian Dist.",
    // "... Ward 2, Oil City Dist."). The community name is part of the seat, so
    // it has to go with the ward number — left behind it would sit in the
    // learned alias key as if it were an office word. Bounded to the one or two
    // words a community name takes, and anchored on both the ward number in
    // front and the "dist(rict)" marker behind, so no office word can be caught.
    .replace(
      /\bward (?:no )?(?:\d+[a-z]{0,2}|[ivxl]+) [a-z]+(?: [a-z]+)? dist(?:rict)?\b/g,
      " "
    )
    // Ordinal-FIRST numbering of the seat designators below ("City Commissioner
    // 1st Ward", Grand Rapids MI live: the ordinal-last rule alone left
    // "city commissioner 1st ward", which matched no alias, so the writer threw
    // UnresolvedOfficeMatchError and aborted the whole payload). Mirrors the
    // ordinal-first district rule above; common in Michigan and other Midwest
    // city charters. MUST run before the ordinal-last rule: on a title that
    // also carries a term suffix ("City Commissioner 1st Ward 4 Year Term")
    // the ordinal-last pattern would otherwise consume "Ward 4" and strand the
    // leading "1st". Independent of the Caddo rule above — that one needs a
    // ward NUMBER followed by a "dist" marker, this one needs an ordinal in
    // front of the ward word, so neither can consume the other's target.
    .replace(
      /\b\d+(?:st|nd|rd|th) (?:ward|zone|seat|post|part|(?:justice )?(?:precinct|prec))\b/g,
      " "
    )
    // Ward/Zone/Seat/Part and (justice) precinct forms are the same numbered
    // seat suffix as District/Position, all hit live: Florida city commissions
    // ("City Commission Ward 1" / "Zone 3" / "Seat 4"), Carson City NV wards,
    // Tennessee judicial parts ("Chancellor Part II"), and Arizona constable
    // precincts ("Constable, Justice Prec. 2" — the seat is the justice-court
    // precinct, so the "justice" that introduces it goes with the number;
    // "Justice of the Peace, Prec. 2" keeps its office words because there
    // the number follows bare "prec"). Lettered seats ("Commission Seat A",
    // Utah live) are the same designator. Georgia numbers at-large seats by
    // "Post" ("Joint Water & Sewer Commissioner, At Large Post 2", Glynn
    // County live).
    .replace(
      new RegExp(
        String.raw`\b(?:ward|zone|seat|post|part|(?:justice )?(?:precinct|prec)) (?:no )?${SEAT_DESIGNATOR}\b`,
        "g"
      ),
      " "
    )
    // At-large is a seat designator, not an office word ("County Council At
    // Large", "Sarasota City Commission At-Large", NC "AT-LARGE" commission
    // seats, all live), optionally lettered ("County Council At-Large A").
    .replace(/\bat large(?: [a-z])?\b/g, " ")
    // A bare trailing "seat" left behind once its qualifier is stripped
    // ("BOARD OF COMMISSIONERS DISTRICT 01 SEAT", "AT-LARGE SEAT", NC live).
    .replace(/\bseat\b/g, " ")
    // Vacancy descriptors qualify the term being filled, never the office
    // ("(UNEXPIRED)" NC commission seats, "Chancellor ... Unexpired Term" TN).
    // Michigan spells the same thing "Partial Term Ending 12/31/2028" and
    // prints the end date in the heading (Grand Rapids Library Board and
    // Lansing School Board, both live), so the trailing date goes with it.
    // New York's county boards print the same descriptor as "(To Fill
    // Vacancy)" (Onondaga County live); the connector phrase goes with it,
    // or it strands "to fill" in the key.
    .replace(/\b(?:to fill (?:an? |the )?)?(?:unexpired|vacancy|partial)(?: term)?(?: ending(?: \d+)+)?\b/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    // Ballot-heading form "For <office>" ("For Member of County Council",
    // Howard County MD live) — leading connector only, so office names that
    // merely contain "for" are untouched.
    .replace(/^for /, "");
  return mapWaterSewerBodyForms(mapFireDistrictBodyForms(withoutSeat));
}

// The jurisdiction strip deliberately keeps the generic civic word so
// bare-office aliases like "county judge" still match — but some states alias
// the office WITHOUT it: "Snohomish County Prosecuting Attorney" strips to
// "county prosecuting attorney" while the seeded county alias is "prosecuting
// attorney" (→ District Attorney; Pierce and Snohomish both wrote NULL-office
// shells live). This yields the civic-word-free form for a last-chance alias
// lookup. Callers only use multi-word remainders — single-word offices
// ("County Sheriff" → "sheriff") already resolve through the token scorer, and
// a one-token alias hit ("judge") would be too generic to trust.
function stripLeadingGenericCivicWords(value: string): string {
  const tokens = value.split(" ").filter((token) => token.length > 0);
  let start = 0;
  while (start < tokens.length && GENERIC_DISTRICT_SUFFIX_TOKENS.has(tokens[start] ?? "")) {
    start += 1;
  }
  return tokens.slice(start).join(" ");
}

// A directional registry or seat district trailing the office ("Register of
// Deeds, Northern District" — Aroostook County ME keeps two registries, both
// elected, live). It names which seat, never the office.
const TRAILING_COMPASS_DISTRICT_PATTERN =
  /\s+(?:north|south|east|west|northern|southern|eastern|western|central|middle)\s+district$/;

// Last-chance alias keys for titles whose key keeps a trailing seat or
// jurisdiction word. The comma form "<Office>, <Name> County" ("State's
// Attorney, Washington County" MD, "Property Valuation Administrator, Boone
// County" KY, "Register of Deeds, Penobscot County" ME, all live) loses the
// name to the jurisdiction strip but keeps the civic word at the END of the
// key ("state s attorney county"), which no bare-office alias carries. The
// civic word is dropped only when the title itself ends with the district's
// own "<name> county" phrase, so a title whose civic word belongs to the
// office is never touched. Used for exact alias lookups only — the token
// scorer still sees the unchanged key — and only multi-word keys are tried,
// the same rule as the civic-word-free lookup.
function trailingSeatFreeAliasKeys(input: OfficeMatchInput, titleMatcherKey: string): string[] {
  let key = titleMatcherKey;
  const core = districtNameCore(input.districtName);
  if (core.length >= 2) {
    const endsWithDistrictPhrase = new RegExp(
      `\\b${escapeRegExp(core)} (?:${GENERIC_DISTRICT_SUFFIX_PATTERN})$`
    ).test(normalizeMatcherText(input.officialBallotTitle));
    if (endsWithDistrictPhrase) {
      key = key.replace(new RegExp(` (?:${GENERIC_DISTRICT_SUFFIX_PATTERN})$`), "");
    }
  }
  key = key.replace(TRAILING_COMPASS_DISTRICT_PATTERN, "").trim();
  if (key === titleMatcherKey) {
    return [];
  }
  return [key, stripLeadingGenericCivicWords(key)].filter(
    (candidate, index, all) => candidate.includes(" ") && all.indexOf(candidate) === index
  );
}

function toMatcherTokens(value: string): string[] {
  return value
    .split(" ")
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && !STOPWORDS.has(token));
}

function toMatcherKeyFromBallotTitle(input: OfficeMatchInput): string {
  const normalized = normalizeMatcherText(input.officialBallotTitle);
  if (input.scope === "local_special") {
    const bodyKey = mapLocalBodySeatForms(normalized);
    if (bodyKey !== null) {
      return bodyKey;
    }
  }
  const withoutJurisdiction = stripJurisdictionPrefixes(normalized, {
    districtName: input.districtName,
    state: input.state,
  });
  const withoutSeat = stripSeatSuffixes(withoutJurisdiction);
  return withoutSeat.length > 0 ? withoutSeat : normalized;
}

function toMatcherKeyFromCanonicalName(canonicalName: string): string {
  const normalized = normalizeMatcherText(canonicalName);
  const withoutSeat = stripSeatSuffixes(normalized);
  return withoutSeat.length > 0 ? withoutSeat : normalized;
}

function isSchoolDistrictScope(scope: ElectionDistrictType): boolean {
  return SCHOOL_DISTRICT_SCOPES.has(scope);
}

function findSingleScopeOffice(offices: OfficeCandidate[], canonicalName: string): OfficeCandidate | undefined {
  return offices.find((office) => office.canonicalName === canonicalName);
}

function toSingleScopeOfficeMatch(
  office: OfficeCandidate | undefined,
  normalizedAlias: string,
  titleMatcherKey: string
): OfficeMatchResult | null {
  if (!office) {
    return null;
  }
  return {
    officeId: office.id,
    method: "deterministic_fallback",
    confidence: 1,
    normalizedAlias,
    aliasMemoryKey: titleMatcherKey,
    shouldPersistAlias: titleMatcherKey.length > 0,
  };
}

function isUsSenateCompatibleTitle(titleMatcherKey: string): boolean {
  if (!/\bsenate\b|\bsenator\b/.test(titleMatcherKey)) {
    return false;
  }
  return !NON_US_SENATE_OFFICE_MARKERS.some((pattern) => pattern.test(titleMatcherKey));
}

// A retention question names the sitting judge ("Shall Judge Elizabeth House
// Moulton Brodsky of the Boulder County Court be retained in office?", Boulder
// County live). A word in the judge's own name must not count as an office
// word: "house" there tripped the non-judicial markers and left the shell with
// no office. Only the name between "shall judge|justice" and "of the"/"be" is
// dropped, and only when the title carries a retention verb.
function stripRetentionNomineeName(titleMatcherKey: string): string {
  if (!/\bretain(?:ed|ing)?\b|\bretention\b/.test(titleMatcherKey)) {
    return titleMatcherKey;
  }
  return titleMatcherKey.replace(
    /\bshall ((?:chief |associate )?(?:judge|justice)) .+?(?= of the\b| be (?:retained|elected)\b)/,
    "shall $1"
  );
}

function isJudicialCompatibleTitle(titleMatcherKey: string): boolean {
  if (!JUDICIAL_TITLE_ALLOW_MARKERS.some((pattern) => pattern.test(titleMatcherKey))) {
    return false;
  }
  const officeWords = stripRetentionNomineeName(titleMatcherKey);
  return !NON_JUDICIAL_TITLE_MARKERS.some((pattern) => pattern.test(officeWords));
}

// A justice of the peace is its own elected office, not a seat on the county
// trial court: JP courts hear small claims, evictions, and (state by state)
// traffic and Class C misdemeanors. Two things would otherwise bury it. The
// judicial-family fallback below hands EVERY judicial county title to the
// generic County Level Judge before scoring runs, and the token scorer cannot
// reach the JP office on its own — "justice"/"peace" share no token with
// "county level judge", and "of"/"the" are stopwords. So the JP office needs
// its own branch ahead of the fallback.
//
// Constable titles are excluded: Louisiana names a constable's seat after the
// JP court it serves ("Constable Justice of the Peace Ward 7", Caddo Parish
// live), and that is a law-enforcement office. The seat strip already reduces
// those to the bare constable word; this is the belt-and-braces check for a
// form the strip has not seen.
function isJusticeOfThePeaceTitle(titleMatcherKey: string): boolean {
  if (/\bconstable\b/.test(titleMatcherKey)) {
    return false;
  }
  return hasPhrase(titleMatcherKey, "justice of the peace");
}

// A local_special court seat covers a multi-county judicial district, and the
// catalog holds one office per court level there. Retention questions name the
// court only after the judge ("Shall Judge Michael W. Pirtle of the Nebraska
// Court of Appeals be retained in office?"), which the token scorer cannot
// reach, so pick the office from the court named in the title.
function localSpecialJudgeCanonicalName(titleMatcherKey: string): string | null {
  const officeWords = stripRetentionNomineeName(titleMatcherKey);
  if (/\bcourt of appeals\b/.test(officeWords)) {
    return "Court of Appeals Justice";
  }
  if (/\bdistrict (?:court|judge)\b/.test(officeWords)) {
    return "District Judge";
  }
  return null;
}

function judgeCanonicalNameForScope(scope: ElectionDistrictType, titleMatcherKey: string): string | null {
  if (scope === "local_special") {
    return localSpecialJudgeCanonicalName(titleMatcherKey);
  }
  if (scope === "statewide") {
    return STATE_LEVEL_JUDGE_CANONICAL_NAME;
  }
  if (scope === "county") {
    return COUNTY_LEVEL_JUDGE_CANONICAL_NAME;
  }
  if (scope === "place") {
    return PLACE_LEVEL_JUDGE_CANONICAL_NAME;
  }
  return null;
}

// "<County> Clerk of the District Court" (Nebraska) and "<County> Clerk of
// Circuit Court" / "Clerk of Courts" (Wisconsin) elect the clerk of court, a
// distinct office from the county's own clerk. Those titles put the county
// name FIRST, so the jurisdiction strip leaves "county clerk of ... court":
// the short generic "county clerk" key sits inside it as a prefix and takes
// the phrase-containment boost, while the specific "clerk of court" key —
// split apart by the interposed court name, or pluralized to "courts" —
// scores lower and loses. Every Wisconsin county with an elected clerk of
// circuit court and every Nebraska county uses this title form, so the wrong
// office was systemic rather than one-off. Naming a COURT is what marks the
// seat: Nebraska's own county-clerk title ("Clerk Register of Deeds") names
// none and stays with County Clerk.
const COURT_CLERK_TITLE_PATTERNS = [/\bclerk of (?:the )?(?:[a-z]+ )?courts?\b/, /\bcourts? clerk\b/];

function isCourtClerkTitle(titleMatcherKey: string): boolean {
  return COURT_CLERK_TITLE_PATTERNS.some((pattern) => pattern.test(titleMatcherKey));
}

// The clerk offices that name no court of their own — County Clerk, County
// Clerk and Recorder, City Clerk — are exactly the wrong targets for such a
// title.
function isNonCourtClerkOfficeKey(canonicalMatcherKey: string): boolean {
  return /\bclerk\b/.test(canonicalMatcherKey) && !/\bcourts?\b/.test(canonicalMatcherKey);
}

// A county's tax office is titled "<County> Revenue Commissioner" (Alabama's
// merged assessor+collector), "<County> Tax Commissioner" (Georgia, 159
// counties), "<County> License Commissioner" (Alabama's tag office), or with
// the words the other way round — "<County> Commissioner of Licenses"
// (Calhoun AL) and "<County> Commissioner of the Revenue" (Virginia's
// constitutional tax assessor, every county and independent city).
//
// The jurisdiction strip deliberately keeps the generic civic word, so the
// scorer sees "county revenue commissioner": three tokens, two of which are
// the WHOLE name of County Commissioner — the county's legislative body. That
// scores 0.800, clears the floor with margin, and persists itself as a learned
// alias, so a tax office silently inherits the county commission's research
// areas and every downstream stage runs on the wrong policy context (live: Lee
// County AL, Nov 2026). The "commissioner of X" word order is worse still:
// "county commissioner" sits inside it as a contiguous phrase and takes the
// containment boost, scoring 0.920.
//
// The qualifier is what names the office, so a qualified commissioner title
// must never land on the bare member seat: with the catalog entry present it
// matches that instead, and without one no-match is the honest outcome.
const QUALIFIED_COMMISSIONER_TITLE_PATTERN =
  /\b(?:(?:revenue|tax|license) commissioner|commissioner of (?:the )?(?:licen[cs]es?|revenue))\b/;
const COUNTY_COMMISSIONER_OFFICE_KEY = "county commissioner";

export function isDcWardStateBoardOfEducationTitle(state: string, titleText: string): boolean {
  return state.trim().toUpperCase() === "DC" && /\bstate board of education\b/.test(titleText);
}

// DC's ward Council seat ("Ward 5 Member of the Council") sits on a ward row
// typed state_upper. It is a seat on the Council of the District of Columbia,
// not a state senate seat (migration 320).
export function isDcWardCouncilTitle(state: string, titleText: string): boolean {
  return (
    state.trim().toUpperCase() === "DC" &&
    /\bcouncil\b/i.test(titleText) &&
    !/\bstate board of education\b/i.test(titleText)
  );
}

function isWashingtonState(state: string): boolean {
  const normalized = state.trim().toLowerCase();
  return normalized === "wa" || normalized === "washington";
}

function isArkansasState(state: string): boolean {
  const normalized = state.trim().toLowerCase();
  return normalized === "ar" || normalized === "arkansas";
}

// Arkansas justices of the peace are not judges. Amendment 55 made each
// county's quorum court its legislative body, and its members keep the old
// "Justice of the Peace" title (live: 309 Arkansas JP races filed as judicial,
// so their records sweeps asked about court cases instead of quorum-court
// votes). Every other state's JP seat is a judicial office.
export function isArkansasQuorumCourtTitle(input: {
  scope: ElectionDistrictType;
  state: string;
  officialBallotTitle: string;
  districtName: string;
}): boolean {
  if (input.scope !== "county" || !isArkansasState(input.state)) {
    return false;
  }
  const titleMatcherKey = toMatcherKeyFromBallotTitle({
    scope: input.scope,
    state: input.state,
    districtName: input.districtName,
    officialBallotTitle: input.officialBallotTitle,
  });
  return isJusticeOfThePeaceTitle(titleMatcherKey);
}

// Small Texas counties elect one "County & District Clerk" (also written with
// "/" or "and", in either order). Title normalization drops "&" and "/", so
// the key becomes "county district clerk" — the same key a separate District
// Clerk produces, whose alias points at Clerk of Court. The combined officer
// is the county clerk too, so the raw title is checked before any alias and
// the office stays County Clerk.
const COMBINED_COUNTY_DISTRICT_CLERK_PATTERN =
  /\bcounty\s*(?:&|\/|and)\s*district\s+clerk\b|\bdistrict\s*(?:&|\/|and)\s*county\s+clerk\b/i;

function isCombinedCountyDistrictClerkTitle(input: {
  scope: ElectionDistrictType;
  officialBallotTitle: string;
}): boolean {
  return input.scope === "county" && COMBINED_COUNTY_DISTRICT_CLERK_PATTERN.test(input.officialBallotTitle);
}

// Harris County, Texas elects a county attorney for the county's civil matters
// (Tex. Gov't Code 45.201) beside a district attorney for crimes (43.180).
// Everywhere else on file "County Attorney" is the county's prosecutor and the
// alias to District Attorney is right, so this names the one county. Other
// Texas counties split the work differently and need their own check first.
function isHarrisCountyAttorneyTitle(input: {
  scope: ElectionDistrictType;
  state: string;
  districtName: string;
  officialBallotTitle: string;
}): boolean {
  return (
    input.scope === "county" &&
    /^(?:tx|texas)$/i.test(input.state.trim()) &&
    /^harris county\b/i.test(input.districtName.trim()) &&
    /\bcounty attorney\b/i.test(input.officialBallotTitle)
  );
}

// Metro is the elected regional government of the Portland, Oregon area. Its
// offices are reached only by this rule: by shared words they would take or tie
// every "Council Member District N" on a council-district row (101 titles on
// file), and Louisville also calls its city council "Metro Council", so neither
// a seeded nor a learned alias is safe.
function oregonMetroOfficeName(input: {
  scope: ElectionDistrictType;
  state: string;
  officialBallotTitle: string;
}): string | null {
  const title = input.officialBallotTitle;
  if (input.scope !== "local_special" || !/^(?:or|oregon)$/i.test(input.state.trim()) || !/\bmetro\b/i.test(title)) {
    return null;
  }
  if (/\bauditor\b/i.test(title)) {
    return "Metro Auditor";
  }
  if (/\bpresident\b/i.test(title)) {
    return "Metro Council President";
  }
  return /\bcouncil(?:or|\s*member)?\b/i.test(title) ? "Metro Councilor" : null;
}

function isKentuckyState(state: string): boolean {
  const normalized = state.trim().toLowerCase();
  return normalized === "ky" || normalized === "kentucky";
}

// A Kentucky county magistrate is an elected member of the fiscal court, the
// county's legislative body (KRS 67.040). The catalog's county Magistrate
// office is that seat, and "<County> Magistrate District N" reaches it by
// alias, but the "Magistrate 1st Magisterial District" form matches nothing
// (live 2026-09-11: five such seats sat on the judicial County Level Judge
// office). A Kentucky "Justice of the Peace" title is deliberately NOT
// redirected: counties under the commissioner form of fiscal court (Daviess,
// McCracken) elect JPs with no legislative role beside their commissioners,
// while Pike prints the same title for its fiscal-court seat, and the title
// alone cannot tell them apart.
export function isKentuckyFiscalCourtTitle(input: {
  scope: ElectionDistrictType;
  state: string;
  officialBallotTitle: string;
}): boolean {
  if (input.scope !== "county" || !isKentuckyState(input.state)) {
    return false;
  }
  return /\bmagistrate\b/i.test(input.officialBallotTitle);
}

function hasPhrase(text: string, phrase: string): boolean {
  if (!text || !phrase) {
    return false;
  }
  return new RegExp(`\\b${escapeRegExp(phrase)}\\b`).test(text);
}

// Nouns that NAME THE JOB rather than describe it. The token scorer treats
// every token alike, so a title whose function noun the catalog does not carry
// still lands on whatever office shares its generic words, at a confidence high
// enough to look authoritative and to be persisted as a learned alias:
// "County Revenue Commissioner" (Alabama's combined tax assessor and collector,
// uncatalogued) scored 0.800 into County Commissioner on two of three tokens.
// That is the worst outcome in the pipeline — `method: none` aborts the payload
// loudly and the researcher defers, while a confident wrong match writes
// successfully and hands the contest another office's research areas, which
// every later stage (roster, profile, records, labels) then inherits.
//
// So: an office that carries NONE of the title's function nouns is vetoed. The
// test is "covers none", not "covers all", because a combined office names more
// than one job and only one of them can be the catalog's: California counties
// elect a "Sheriff-Coroner", which under a covers-all test vetoed Sheriff (no
// "coroner") AND County Coroner (no "sheriff") and returned no match at all —
// the loud failure is meant for an office the catalog is MISSING, not for one
// it has. Covering one noun is enough to stay in the running; the token scorer
// and the margin then decide between the halves (Sheriff 0.667 over County
// Coroner 0.500 there, which is the right half — the coroner duty is annexed to
// the sheriff's office, not the reverse).
//
// The list is deliberately short and holds
// only nouns whose absence is decisive. Words that legitimately differ across a
// state's synonym for the SAME job stay out of it — "prosecuting"/"prosecutor"
// (District Attorney), "auditor"/"recorder" (Idaho and Utah fold them into the
// county clerk's office, "Clerk, Auditor and Recorder" -> County Clerk and
// Recorder at 0.667), "register" ("Clerk Register of Deeds"), "judge" and
// "justice" (the contest-family filters already decide those) — because vetoing
// them would turn correct matches into no-matches. Each candidate noun was
// A/B-run over every distinct stored ballot title before being kept, and two
// were dropped on the evidence: "constable" (Louisiana's combined
// "Constable(s) Justice of the Peace Ward N" rows, which name both offices,
// fell from Justice of the Peace to no-match) and "treasurer" (a combined
// "County Auditor-Treasurer" merely FLIPPED to the other half of its own
// office — a coin-flip, not the silent mis-file this guards against).
//
// Seeded aliases outrank this: an alias hit returns before any scoring, so a
// state's own wording for a catalogued office is still expressed the same way
// it always was, by adding the alias.
const CITY_MARSHAL_OFFICE_KEY = "city marshal";
// Illinois' Board of Review hears property-tax appeals. Every "County Board"
// title shares "county board" with it, so only a title that says "review"
// may land here — in scoring and through a learned alias alike.
const BOARD_OF_REVIEW_OFFICE_KEY = "county board of review member";

function isBoardOfReviewMismatch(titleMatcherKey: string, office: OfficeCandidate): boolean {
  return office.canonicalMatcherKey === BOARD_OF_REVIEW_OFFICE_KEY && !hasPhrase(titleMatcherKey, "review");
}
const DISTINCT_FUNCTION_NOUNS = [
  "marshal",
  "coroner",
  "sheriff",
  "surveyor",
  "assessor",
  "engineer",
  "revenue",
  "moderator",
  "defender",
  "mayor",
  "superintendent",
];

function coversNoFunctionNounOfTitle(titleMatcherKey: string, office: OfficeCandidate): boolean {
  const titleNouns = DISTINCT_FUNCTION_NOUNS.filter((noun) => hasPhrase(titleMatcherKey, noun));
  if (titleNouns.length === 0) {
    return false;
  }
  return !titleNouns.some((noun) => hasPhrase(office.canonicalMatcherKey, noun));
}

function scoreOfficeMatch(titleMatcherKey: string, titleTokens: string[], office: OfficeCandidate): number {
  if (titleTokens.length === 0 || office.canonicalTokens.length === 0) {
    return 0;
  }

  if (
    hasPhrase(titleMatcherKey, "township supervisor") &&
    office.canonicalMatcherKey === "county supervisor"
  ) {
    return 0;
  }

  // Backstop for a catalog with no Clerk of Court office in scope: without it
  // the containment boost still hands a court-clerk title to the plain clerk
  // office and persists that as a learned alias. No-match is the honest
  // outcome there.
  if (isCourtClerkTitle(titleMatcherKey) && isNonCourtClerkOfficeKey(office.canonicalMatcherKey)) {
    return 0;
  }

  // The body folds above refuse to rewrite a non-board role, but bare token
  // overlap can still carry one in on its own: "Fire District Clerk",
  // "Treasurer, Water and Sewer Commission", and "Highway District Treasurer"
  // each share enough tokens with the board office to clear the floor
  // (0.571, 0.571, 0.667). A body's treasurer/clerk/secretary is a different
  // job, and the catalog has no office for it — no match is the honest answer.
  if (
    BODY_FOLD_OFFICE_KEYS.has(office.canonicalMatcherKey) &&
    FIRE_DISTRICT_NON_BOARD_ROLE_PATTERN.test(titleMatcherKey)
  ) {
    return 0;
  }

  if (coversNoFunctionNounOfTitle(titleMatcherKey, office)) {
    return 0;
  }

  if (isBoardOfReviewMismatch(titleMatcherKey, office)) {
    return 0;
  }

  // DC's statehood delegation offices ("Shadow United States Senator" and
  // "Shadow United States Representative", migration 318) share every other
  // word with the real federal seats. A title that does not itself say
  // shadow or statehood is never one of them, so token overlap alone must not
  // hand a plain "United States Representative" to the shadow office.
  if (/\bshadow\b/.test(office.canonicalMatcherKey) && !/\b(?:shadow|statehood)\b/.test(titleMatcherKey)) {
    return 0;
  }

  // A title that names a House seat ("United States Representative") shares
  // "united states" with the United States Senator office and scored 0.667
  // into it on a statewide row, which taught the matcher the bad alias that
  // migration 318 deletes. The chamber noun is authoritative: a title that
  // says representative and not senator never names a Senate seat, and the
  // reverse holds too. No match is the honest answer (House seats live at
  // us_house scope).
  const titleSaysRepresentative = /\brepresentative\b/.test(titleMatcherKey);
  const titleSaysSenator = /\bsenator\b/.test(titleMatcherKey);
  if (titleSaysRepresentative !== titleSaysSenator) {
    const officeSaysSenator = /\bsenator\b/.test(office.canonicalMatcherKey);
    const officeSaysRepresentative = /\brepresentative\b/.test(office.canonicalMatcherKey);
    if (
      (titleSaysRepresentative && officeSaysSenator && !officeSaysRepresentative) ||
      (titleSaysSenator && officeSaysRepresentative && !officeSaysSenator)
    ) {
      return 0;
    }
  }

  // The catalogued marshal is the CITY COURT's marshal (Louisiana). A place
  // title that names neither a city nor a court is not evidence of that office:
  // Indiana and Colorado call the town's chief police officer a "Marshal", a
  // different job, and handing it this office would describe a police chief to
  // voters as an officer of the court. "City Marshal" and "Marshal, City Court
  // of Shreveport" both qualify on their own words; a bare "Marshal" fails
  // loudly instead, which is the recoverable outcome.
  if (
    office.canonicalMatcherKey === CITY_MARSHAL_OFFICE_KEY &&
    !/\b(?:city|court)\b/.test(titleMatcherKey)
  ) {
    return 0;
  }

  if (
    office.canonicalMatcherKey === COUNTY_COMMISSIONER_OFFICE_KEY &&
    QUALIFIED_COMMISSIONER_TITLE_PATTERN.test(titleMatcherKey)
  ) {
    return 0;
  }

  // South Carolina's circuit "Solicitor" is that state's chief FELONY
  // prosecutor — a District Attorney by another name — while Georgia's county
  // "Solicitor General" is the State Court's misdemeanor prosecutor, a
  // different elected office. "general" is a STOPWORD above (it strips
  // "General Election"), so this office tokenizes to ["solicitor"] alone and a
  // bare "Solicitor" title is token-identical to it: a perfect f1, confidence
  // 1.0, with nothing else in range. No confidence floor or margin could
  // separate the two, because after tokenization there is nothing left to tell
  // apart — but the raw matcher key still carries "general", so a phrase test
  // can. The bare title then stays unmatched, exactly as it was before this
  // office existed, instead of silently filing a felony prosecutor under the
  // misdemeanor office.
  if (
    office.canonicalMatcherKey === "solicitor general" &&
    !hasPhrase(titleMatcherKey, "solicitor general")
  ) {
    return 0;
  }

  const titleSet = new Set(titleTokens);
  let intersectionCount = 0;
  for (const token of office.canonicalTokens) {
    if (titleSet.has(token)) {
      intersectionCount += 1;
    }
  }

  if (intersectionCount === 0) {
    return 0;
  }

  const precision = intersectionCount / titleTokens.length;
  const recall = intersectionCount / office.canonicalTokens.length;
  const f1 = (2 * precision * recall) / (precision + recall);

  let score = f1;

  if (titleMatcherKey === office.canonicalMatcherKey) {
    score += 0.25;
  } else if (hasPhrase(titleMatcherKey, office.canonicalMatcherKey)) {
    score += 0.12;
  }

  if (hasPhrase(titleMatcherKey, "lieutenant governor")) {
    // A joint ticket ("Governor and Lieutenant Governor") is the governor's
    // race — the lieutenant governor runs on the governor's ticket — so the
    // bias flips there. Without the flip, the penalty below handed joint
    // tickets to the Lieutenant Governor office.
    const isJointGovernorTicket = hasPhrase(
      titleMatcherKey.replace(/\blieutenant governor\b/g, " ").replace(/\s+/g, " ").trim(),
      "governor"
    );
    if (hasPhrase(office.canonicalMatcherKey, "lieutenant governor")) {
      score += isJointGovernorTicket ? -0.35 : 0.2;
    } else if (hasPhrase(office.canonicalMatcherKey, "governor")) {
      score += isJointGovernorTicket ? 0.2 : -0.35;
    }
  }

  if (hasPhrase(titleMatcherKey, "united states senator")) {
    if (hasPhrase(office.canonicalMatcherKey, "state senator")) {
      score -= 0.4;
    }
  }

  if (hasPhrase(titleMatcherKey, "state senator")) {
    if (hasPhrase(office.canonicalMatcherKey, "united states senator")) {
      score -= 0.4;
    }
  }

  if (hasPhrase(titleMatcherKey, "united states representative")) {
    if (hasPhrase(office.canonicalMatcherKey, "state representative")) {
      score -= 0.4;
    }
  }

  if (hasPhrase(titleMatcherKey, "state representative")) {
    if (hasPhrase(office.canonicalMatcherKey, "united states representative")) {
      score -= 0.4;
    }
  }

  return score;
}

export class OfficeMatcher {
  private readonly aliasByScope = new Map<ElectionDistrictType, Map<string, string>>();
  private readonly officesByScope = new Map<ElectionDistrictType, OfficeCandidate[]>();

  constructor(private readonly client: Pick<PoolClient, "query">) {}

  private async loadAliases(scope: ElectionDistrictType): Promise<Map<string, string>> {
    const cached = this.aliasByScope.get(scope);
    if (cached) {
      return cached;
    }

    const result = await this.client.query<OfficeAliasRow>(
      `
        SELECT office_id, normalized_alias
        FROM public.office_title_aliases
        WHERE scope = $1
      `,
      [scope]
    );

    const aliasMap = new Map<string, string>();
    for (const row of result.rows ?? []) {
      aliasMap.set(row.normalized_alias, row.office_id);
    }
    this.aliasByScope.set(scope, aliasMap);
    return aliasMap;
  }

  private async loadOffices(scope: ElectionDistrictType): Promise<OfficeCandidate[]> {
    const cached = this.officesByScope.get(scope);
    if (cached) {
      return cached;
    }

    const result = await this.client.query<OfficeRow>(
      `
        SELECT id, canonical_name
        FROM public.offices
        WHERE scope = $1
      `,
      [scope]
    );

    const offices = (result.rows ?? []).map((row) => {
      const matcherKey = toMatcherKeyFromCanonicalName(row.canonical_name);
      return {
        id: row.id,
        canonicalName: row.canonical_name,
        canonicalMatcherKey: matcherKey,
        canonicalTokens: toMatcherTokens(matcherKey),
      };
    });

    this.officesByScope.set(scope, offices);
    return offices;
  }

  rememberAlias(scope: ElectionDistrictType, normalizedAlias: string, officeId: string): void {
    if (!normalizedAlias) {
      return;
    }
    const existing = this.aliasByScope.get(scope);
    if (!existing) {
      return;
    }
    existing.set(normalizedAlias, officeId);
  }

  async resolve(input: OfficeMatchInput): Promise<OfficeMatchResult> {
    const normalizedAlias = normalizeElectionTitleKey(input.officialBallotTitle);
    if (normalizedAlias.length === 0) {
      return {
        officeId: null,
        method: "none",
        confidence: 0,
        normalizedAlias,
        aliasMemoryKey: "",
        shouldPersistAlias: false,
      };
    }

    const aliases = await this.loadAliases(input.scope);
    const titleMatcherKey = toMatcherKeyFromBallotTitle(input);

    // Ahead of every alias: DC's statehood ("shadow") delegation (migration
    // 318). A database whose matcher ran before the shadow offices existed may
    // have learned "united states senator shadow" -> United States Senator,
    // and an exact alias hit would return that seat in Congress. A shadow or
    // statehood title names only the shadow office. Statewide-scoped and never
    // persisted.
    if (input.scope === "statewide" && isShadowDelegationTitle(input.officialBallotTitle)) {
      const office = findSingleScopeOffice(
        await this.loadOffices(input.scope),
        /\brepresentative\b/.test(titleMatcherKey)
          ? SHADOW_US_REPRESENTATIVE_CANONICAL_NAME
          : SHADOW_US_SENATOR_CANONICAL_NAME
      );
      if (office) {
        return {
          officeId: office.id,
          method: "deterministic_fallback",
          confidence: 1,
          normalizedAlias,
          aliasMemoryKey: titleMatcherKey,
          shouldPersistAlias: false,
        };
      }
    }

    // Ahead of every alias: runs have learned "justice of the peace" -> the
    // judicial JP office, which is right everywhere except Arkansas. State-scoped
    // and never persisted, like the Washington clerk rule. Kentucky's magistrate
    // takes the same path to the catalog's Magistrate office.
    if (isArkansasQuorumCourtTitle(input) || isKentuckyFiscalCourtTitle(input)) {
      const office = findSingleScopeOffice(
        await this.loadOffices(input.scope),
        isArkansasQuorumCourtTitle(input) ? COUNTY_COMMISSIONER_CANONICAL_NAME : MAGISTRATE_CANONICAL_NAME
      );
      if (office) {
        return {
          officeId: office.id,
          method: "deterministic_fallback",
          confidence: 1,
          normalizedAlias,
          aliasMemoryKey: titleMatcherKey,
          shouldPersistAlias: false,
        };
      }
    }

    if (isCombinedCountyDistrictClerkTitle(input)) {
      const office = findSingleScopeOffice(await this.loadOffices(input.scope), COUNTY_CLERK_CANONICAL_NAME);
      if (office) {
        return {
          officeId: office.id,
          method: "deterministic_fallback",
          confidence: 1,
          normalizedAlias,
          aliasMemoryKey: titleMatcherKey,
          shouldPersistAlias: false,
        };
      }
    }

    // Ahead of the "county attorney" -> District Attorney alias.
    if (isHarrisCountyAttorneyTitle(input)) {
      const office = findSingleScopeOffice(
        await this.loadOffices(input.scope),
        CIVIL_COUNTY_ATTORNEY_CANONICAL_NAME
      );
      if (office) {
        return {
          officeId: office.id,
          method: "deterministic_fallback",
          confidence: 1,
          normalizedAlias,
          aliasMemoryKey: titleMatcherKey,
          shouldPersistAlias: false,
        };
      }
    }

    const metroOfficeName = oregonMetroOfficeName(input);
    if (metroOfficeName) {
      const office = findSingleScopeOffice(await this.loadOffices(input.scope), metroOfficeName);
      if (office) {
        return {
          officeId: office.id,
          method: "deterministic_fallback",
          confidence: 1,
          normalizedAlias,
          aliasMemoryKey: titleMatcherKey,
          shouldPersistAlias: false,
        };
      }
    }

    // Colorado elects its University of Colorado regents and State Board of
    // Education members by congressional district, on the us_house row's
    // ballot ("Regent of the University of Colorado - Congressional District
    // 2"). Route them to their us_house-scoped board offices instead of the
    // House seat every other us_house title takes. Ahead of every alias: the
    // House route persists its aliases, so a database whose earlier runs
    // learned one of these titles -> the House seat would otherwise return
    // that alias first. State-scoped and never persisted; any other state's
    // row keeps the House route.
    if (input.scope === "us_house") {
      const boardOfficeName = congressionalDistrictBoardOfficeName(input.state, titleMatcherKey);
      const office = boardOfficeName
        ? findSingleScopeOffice(await this.loadOffices(input.scope), boardOfficeName)
        : undefined;
      if (office) {
        return {
          officeId: office.id,
          method: "deterministic_fallback",
          confidence: 1,
          normalizedAlias,
          aliasMemoryKey: titleMatcherKey,
          shouldPersistAlias: false,
        };
      }
    }

    // DC's ward Council seat goes to the state_upper City Council Member office
    // (migration 320). Ahead of every alias: the State Senator route below
    // persists its aliases, so a database whose earlier runs learned "member
    // of the council" -> State Senator would otherwise return that alias first.
    // DC only and never persisted.
    if (input.scope === "state_upper" && isDcWardCouncilTitle(input.state, titleMatcherKey || normalizedAlias)) {
      const office = findSingleScopeOffice(await this.loadOffices(input.scope), CITY_COUNCIL_MEMBER_CANONICAL_NAME);
      if (office) {
        return {
          officeId: office.id,
          method: "deterministic_fallback",
          confidence: 1,
          normalizedAlias,
          aliasMemoryKey: titleMatcherKey,
          shouldPersistAlias: false,
        };
      }
    }

    let exactOfficeId = aliases.get(normalizedAlias);
    if (!exactOfficeId && titleMatcherKey.length > 0 && titleMatcherKey !== normalizedAlias) {
      exactOfficeId = aliases.get(titleMatcherKey);
    }
    if (!exactOfficeId && titleMatcherKey.length > 0) {
      const civicWordFreeKey = stripLeadingGenericCivicWords(titleMatcherKey);
      if (civicWordFreeKey !== titleMatcherKey && civicWordFreeKey.includes(" ")) {
        exactOfficeId = aliases.get(civicWordFreeKey);
      }
    }
    if (!exactOfficeId && titleMatcherKey.length > 0) {
      for (const fallbackKey of trailingSeatFreeAliasKeys(input, titleMatcherKey)) {
        exactOfficeId = aliases.get(fallbackKey);
        if (exactOfficeId) {
          break;
        }
      }
    }
    if (exactOfficeId && input.discoveryContestFamily === "non_judicial_office") {
      // A learned alias may point at a judge office (e.g. a Texas "County Judge",
      // the county executive, once mis-scored into County Level Judge). The entry's
      // own contest family is authoritative: ignore judge-office aliases here.
      const aliasTarget = (await this.loadOffices(input.scope)).find((office) => office.id === exactOfficeId);
      if (aliasTarget && isJudicialOfficeCanonicalName(aliasTarget.canonicalName)) {
        exactOfficeId = undefined;
      }
    }
    if (
      exactOfficeId &&
      input.discoveryContestFamily === "judicial_office" &&
      isJudicialCompatibleTitle(titleMatcherKey)
    ) {
      // Mirror of the guard above: a learned alias can point at a non-judge
      // office. Kentucky's fiscal-court magistrates teach "magistrate" ->
      // Magistrate (a county legislator), and a Georgia magistrate judge then
      // hits that alias exactly. The entry's judicial family is authoritative:
      // drop the alias and let the judge route below take the title.
      const aliasTarget = (await this.loadOffices(input.scope)).find((office) => office.id === exactOfficeId);
      if (aliasTarget && !isJudicialOfficeCanonicalName(aliasTarget.canonicalName)) {
        exactOfficeId = undefined;
      }
    }
    if (exactOfficeId && isCourtClerkTitle(titleMatcherKey)) {
      // Runs already learned the mis-scored alias ("county clerk of the
      // district court" -> County Clerk), and an exact alias hit outranks the
      // deterministic rule below. The title names the court itself, so it is
      // authoritative over a stored clerk office that names none.
      const aliasTarget = (await this.loadOffices(input.scope)).find((office) => office.id === exactOfficeId);
      if (aliasTarget && isNonCourtClerkOfficeKey(aliasTarget.canonicalMatcherKey)) {
        exactOfficeId = undefined;
      }
    }
    if (exactOfficeId && QUALIFIED_COMMISSIONER_TITLE_PATTERN.test(titleMatcherKey)) {
      // Same reason as the court-clerk case above: runs before the score guard
      // landed already learned "county revenue commissioner" -> County
      // Commissioner, and an exact alias hit returns before scoreOfficeMatch
      // ever runs, so the guard alone does not fail safe on a database
      // carrying one. The qualifier names a tax office; the county's
      // legislative body is never what such a title elects.
      const aliasTarget = (await this.loadOffices(input.scope)).find((office) => office.id === exactOfficeId);
      if (aliasTarget && aliasTarget.canonicalMatcherKey === COUNTY_COMMISSIONER_OFFICE_KEY) {
        exactOfficeId = undefined;
      }
    }
    if (exactOfficeId) {
      // Runs in August learned "county board member 10" and similar keys ->
      // County Board of Review Member. Drop such an alias so a database that
      // still carries one fails safe; the scorer then routes the title.
      const aliasTarget = (await this.loadOffices(input.scope)).find((office) => office.id === exactOfficeId);
      if (aliasTarget && isBoardOfReviewMismatch(titleMatcherKey || normalizedAlias, aliasTarget)) {
        exactOfficeId = undefined;
      }
    }
    if (exactOfficeId) {
      // Mirror of the shadow route above: a learned alias could point a bare
      // "United States Representative" at a shadow office. A title that says
      // neither shadow nor statehood never names the shadow office, so drop
      // the alias and let the scorer route the title.
      const aliasTarget = (await this.loadOffices(input.scope)).find((office) => office.id === exactOfficeId);
      if (aliasTarget && /\bshadow\b/.test(aliasTarget.canonicalMatcherKey)) {
        exactOfficeId = undefined;
      }
    }
    if (exactOfficeId) {
      return {
        officeId: exactOfficeId,
        method: "alias_exact",
        confidence: 1,
        normalizedAlias,
        aliasMemoryKey: titleMatcherKey.length > 0 ? titleMatcherKey : normalizedAlias,
        shouldPersistAlias: false,
      };
    }

    const offices = await this.loadOffices(input.scope);
    if (offices.length === 0) {
      return {
        officeId: null,
        method: "none",
        confidence: 0,
        normalizedAlias,
        aliasMemoryKey: titleMatcherKey,
        shouldPersistAlias: false,
      };
    }

    if (isSchoolDistrictScope(input.scope)) {
      const match = toSingleScopeOfficeMatch(
        findSingleScopeOffice(offices, SCHOOL_BOARD_CANONICAL_NAME),
        normalizedAlias,
        titleMatcherKey
      );
      if (match) {
        return match;
      }
    }

    if (input.scope === "us_house") {
      const match = toSingleScopeOfficeMatch(
        findSingleScopeOffice(offices, US_HOUSE_CANONICAL_NAME),
        normalizedAlias,
        titleMatcherKey
      );
      if (match) {
        return match;
      }
    }

    // The District of Columbia has no state legislature; its ward rows are
    // typed state_upper and the ward Council seat is routed above. The
    // ward also elects its member of the DC State Board of Education (DC Code
    // § 38-2651), which is on the same ward ballot ("Ward 5 Member of the
    // State Board of Education", DCBOE certified list, live). Route it to the
    // state_upper-scoped board office instead of the chamber seat every other
    // state_upper title takes below. DC only: no state elects a state board
    // seat from a senate district, so the same title on any other state's row
    // is a mis-scoped entry and keeps failing loudly.
    if (input.scope === "state_upper" && isDcWardStateBoardOfEducationTitle(input.state, titleMatcherKey)) {
      const office = findSingleScopeOffice(offices, STATE_BOARD_OF_EDUCATION_CANONICAL_NAME);
      if (office) {
        return {
          officeId: office.id,
          method: "deterministic_fallback",
          confidence: 1,
          normalizedAlias,
          aliasMemoryKey: titleMatcherKey,
          shouldPersistAlias: false,
        };
      }
    }

    if (input.scope === "state_upper") {
      const match = toSingleScopeOfficeMatch(
        findSingleScopeOffice(offices, STATE_UPPER_CANONICAL_NAME),
        normalizedAlias,
        titleMatcherKey
      );
      if (match) {
        return match;
      }
    }

    if (input.scope === "state_lower") {
      const match = toSingleScopeOfficeMatch(
        findSingleScopeOffice(offices, STATE_LOWER_CANONICAL_NAME),
        normalizedAlias,
        titleMatcherKey
      );
      if (match) {
        return match;
      }
    }

    // A council district elects one kind of seat, so every title on it is
    // the councilor seat.
    if (input.scope === "state_executive_council") {
      const match = toSingleScopeOfficeMatch(
        findSingleScopeOffice(offices, EXECUTIVE_COUNCILOR_CANONICAL_NAME),
        normalizedAlias,
        titleMatcherKey
      );
      if (match) {
        return match;
      }
    }

    if (
      input.scope === "statewide" &&
      (isUsSenateOfficeTitle(input.officialBallotTitle) ||
        (input.discoveryContestFamily === "us_senate" && isUsSenateCompatibleTitle(titleMatcherKey)))
    ) {
      const match = toSingleScopeOfficeMatch(
        findSingleScopeOffice(offices, US_SENATE_CANONICAL_NAME),
        normalizedAlias,
        titleMatcherKey
      );
      if (match) {
        return match;
      }
    }

    // Washington's constitution makes each county's elected "Clerk" the
    // clerk of superior court. The bare word is otherwise genuinely
    // ambiguous with County Clerk, so keep this exact and state-scoped and do
    // not persist a global county alias that would affect other states.
    if (
      input.scope === "county" &&
      isWashingtonState(input.state) &&
      titleMatcherKey === "clerk"
    ) {
      const office = findSingleScopeOffice(offices, CLERK_OF_COURT_CANONICAL_NAME);
      if (office) {
        return {
          officeId: office.id,
          method: "deterministic_fallback",
          confidence: 1,
          normalizedAlias,
          aliasMemoryKey: titleMatcherKey,
          shouldPersistAlias: false,
        };
      }
    }

    // A county title that names a court's clerk is that court's clerk, however
    // the state words it ("Clerk of the District Court", "Clerk of Circuit
    // Court", "Clerk of Courts", "Circuit Court Clerk"). The token scorer
    // cannot see past the generic county-clerk prefix, so decide it here.
    if (input.scope === "county" && isCourtClerkTitle(titleMatcherKey)) {
      const office = findSingleScopeOffice(offices, CLERK_OF_COURT_CANONICAL_NAME);
      if (office) {
        return {
          officeId: office.id,
          method: "deterministic_fallback",
          confidence: 1,
          normalizedAlias,
          aliasMemoryKey: titleMatcherKey,
          shouldPersistAlias: false,
        };
      }
    }

    // Ahead of the generic judge fallback: a justice-of-the-peace seat is the
    // JP office, not the county trial court. Gated on the entry's contest
    // family the same way every other judge-office route is — a non-judicial
    // entry falls through to scoring, where the JP office is filtered out and
    // the title honestly fails to match rather than being guessed.
    if (
      input.scope === "county" &&
      input.discoveryContestFamily !== "non_judicial_office" &&
      isJusticeOfThePeaceTitle(titleMatcherKey)
    ) {
      const match = toSingleScopeOfficeMatch(
        findSingleScopeOffice(offices, JUSTICE_OF_THE_PEACE_CANONICAL_NAME),
        normalizedAlias,
        titleMatcherKey
      );
      if (match) {
        return match;
      }
    }

    // local_special rows research one combined pass and carry no per-entry
    // family, so a judicial-looking title there takes the judge route too.
    const judicialEntry =
      input.discoveryContestFamily === "judicial_office" ||
      (input.scope === "local_special" && input.discoveryContestFamily == null);
    if (judicialEntry && isJudicialCompatibleTitle(titleMatcherKey)) {
      const judgeCanonicalName = judgeCanonicalNameForScope(input.scope, titleMatcherKey);
      if (judgeCanonicalName) {
        const match = toSingleScopeOfficeMatch(
          findSingleScopeOffice(offices, judgeCanonicalName),
          normalizedAlias,
          titleMatcherKey
        );
        if (match) {
          return match;
        }
      }
    }

    const titleTokens = toMatcherTokens(titleMatcherKey);
    // The token scorer can pull judicial-sounding executive titles (Texas "County
    // Judge") into a judge office; the entry's non-judicial contest family wins.
    // The civil county attorney is reached only by its own rule above: by shared
    // words alone it would take prosecutor titles ("Prosecuting Attorney,
    // Kosciusko County", Indiana).
    const scoreableOffices = offices.filter(
      (office) =>
        office.canonicalName !== CIVIL_COUNTY_ATTORNEY_CANONICAL_NAME &&
        !OREGON_METRO_CANONICAL_NAMES.has(office.canonicalName) &&
        !(
          input.discoveryContestFamily === "non_judicial_office" &&
          isJudicialOfficeCanonicalName(office.canonicalName)
        )
    );
    const scored = scoreableOffices
      .map((office) => ({
        officeId: office.id,
        score: scoreOfficeMatch(titleMatcherKey, titleTokens, office),
      }))
      .sort((a, b) => b.score - a.score);

    const top = scored[0];
    if (!top || top.score < MIN_CONFIDENCE) {
      return {
        officeId: null,
        method: "none",
        confidence: top?.score ?? 0,
        normalizedAlias,
        aliasMemoryKey: titleMatcherKey,
        shouldPersistAlias: false,
      };
    }

    const second = scored[1];
    if (second && top.score - second.score < MIN_MARGIN) {
      return {
        officeId: null,
        method: "ambiguous",
        confidence: top.score,
        normalizedAlias,
        aliasMemoryKey: titleMatcherKey,
        shouldPersistAlias: false,
      };
    }

    return {
      officeId: top.officeId,
      method: "deterministic_fallback",
      confidence: top.score,
      normalizedAlias,
      aliasMemoryKey: titleMatcherKey,
      shouldPersistAlias: true,
    };
  }
}
