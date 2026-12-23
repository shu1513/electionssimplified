import { normalizeHttpUrl } from "../utils/normalizeHttpUrl.js";

// Who holds a seat, and for which term (public.officeholder_terms).
//
// One entry per person per seat per term. A seat is office + district +
// seat_label; the label is only needed where one office and district has more
// than one seat (the two U.S. Senate seats).
//
// Each entry names its holder in exactly one of three ways:
//   - candidate_id: the holder's row in public.candidates;
//   - new_candidate: a holder with no candidate profile yet. The writer links
//     the one live candidate with the same name in the district's state, or
//     creates a minimal profile when there is none. not_candidate_ids lists
//     same-name candidates checked and found to be someone else, so they are
//     never linked;
//   - vacancy: true: a confirmed empty seat.
//
// Dates are ISO 8601. A date-only value means midnight America/New_York on
// that day. A handover at another time of day needs a full timestamp with an
// offset ("2027-01-03T12:00:00-05:00" for the U.S. House noon handover). The
// parsed payload carries every instant as a UTC ISO string.

export type OfficeholderRosterNewCandidate = {
  first_name: string;
  last_name: string;
  // "<first_name> <last_name>" when the payload gives none.
  display_name: string;
  // "Unknown" when the payload gives none.
  party: string;
  // The page that names the person.
  source_url: string;
  // public.candidates ids of people who share the name but were checked and
  // are not this person. Usually empty.
  not_candidate_ids: string[];
};

export type OfficeholderRosterSeat = {
  office_id: string;
  district_id: string;
  // '' when the office has one seat in the district.
  seat_label: string;
  // public.candidates.id. null = new_candidate or confirmed vacancy.
  candidate_id: string | null;
  // A holder with no candidate profile yet. null = candidate_id or confirmed
  // vacancy (a vacancy has both null).
  new_candidate: OfficeholderRosterNewCandidate | null;
  term_start: string;
  term_end: string;
  // The official roster or certified result that names the holder.
  source_url: string;
  // null = the writer stamps now.
  verified_at: string | null;
};

export type OfficeholderRosterPayload = {
  seats: OfficeholderRosterSeat[];
};

export type OfficeholderRosterPayloadParse =
  | { ok: true; payload: OfficeholderRosterPayload }
  | { ok: false; reason: string };

type OfficeholderRosterSeatParse =
  | { ok: true; seat: OfficeholderRosterSeat }
  | { ok: false; reason: string };

type OfficeholderRosterNewCandidateParse =
  | { ok: true; new_candidate: OfficeholderRosterNewCandidate }
  | { ok: false; reason: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Groups 1-3 are the calendar date. Group 4 is the optional time, which must
// carry an offset: a time with no offset does not name an instant.
const ISO_DATE_OR_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

const DATE_FORMAT_HINT =
  'an ISO 8601 date ("2027-01-01", midnight America/New_York) or a timestamp with an offset ("2027-01-03T12:00:00-05:00")';

const NEW_CANDIDATE_KEYS: readonly string[] = [
  "first_name",
  "last_name",
  "display_name",
  "party",
  "source_url",
  "not_candidate_ids",
];

const NEW_YORK_HOUR_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "numeric",
  hourCycle: "h23",
});

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function parseUuid(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const uuid = value.trim().toLowerCase();
  return UUID_PATTERN.test(uuid) ? uuid : null;
}

function parseHttpsUrl(value: string): string | null {
  const url = normalizeHttpUrl(value);
  return url && /^https:\/\//i.test(value.trim()) ? url : null;
}

function newYorkHour(instant: Date): number {
  const hour = NEW_YORK_HOUR_FORMAT.formatToParts(instant).find((part) => part.type === "hour");
  return Number(hour?.value) % 24;
}

function parseInstant(value: unknown): Date | null {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.trim();
  const match = ISO_DATE_OR_TIMESTAMP_PATTERN.exec(text);
  if (!match) {
    return null;
  }

  // Date parsing rolls "2027-02-30" over into March; a roster date must exist.
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const calendarDay = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarDay.getUTCFullYear() !== year ||
    calendarDay.getUTCMonth() !== month - 1 ||
    calendarDay.getUTCDate() !== day
  ) {
    return null;
  }

  if (match[4]) {
    const instant = new Date(text);
    return Number.isNaN(instant.getTime()) ? null : instant;
  }

  // Date only: midnight America/New_York, which is 04:00 UTC in daylight time
  // and 05:00 UTC in standard time. Clock changes happen at 2 a.m., so exactly
  // one of the two is local midnight.
  for (const utcHour of [4, 5]) {
    const instant = new Date(Date.UTC(year, month - 1, day, utcHour));
    if (newYorkHour(instant) === 0) {
      return instant;
    }
  }
  return null;
}

function parseOfficeholderRosterNewCandidate(value: unknown, label: string): OfficeholderRosterNewCandidateParse {
  if (!isPlainObject(value)) {
    return { ok: false, reason: `${label} must be an object { first_name, last_name, source_url }` };
  }
  const unknownKey = Object.keys(value).find((key) => !NEW_CANDIDATE_KEYS.includes(key));
  if (unknownKey !== undefined) {
    return {
      ok: false,
      reason: `${label} has unknown key "${unknownKey}" (allowed: ${NEW_CANDIDATE_KEYS.join(", ")})`,
    };
  }

  if (!isNonEmptyString(value.first_name)) {
    return { ok: false, reason: `${label} first_name must be non-empty string` };
  }
  if (!isNonEmptyString(value.last_name)) {
    return { ok: false, reason: `${label} last_name must be non-empty string` };
  }
  if (!isAbsent(value.display_name) && !isNonEmptyString(value.display_name)) {
    return { ok: false, reason: `${label} display_name must be non-empty string when present` };
  }
  if (!isAbsent(value.party) && !isNonEmptyString(value.party)) {
    return { ok: false, reason: `${label} party must be non-empty string when present` };
  }

  if (!isNonEmptyString(value.source_url)) {
    return { ok: false, reason: `${label} source_url must be non-empty string (the page that names the person)` };
  }
  const sourceUrl = parseHttpsUrl(value.source_url);
  if (!sourceUrl) {
    return { ok: false, reason: `${label} source_url must be valid https URL: ${value.source_url}` };
  }

  const notCandidateIds: string[] = [];
  if (!isAbsent(value.not_candidate_ids)) {
    if (!Array.isArray(value.not_candidate_ids)) {
      return { ok: false, reason: `${label} not_candidate_ids must be an array of UUIDs when present` };
    }
    for (const entry of value.not_candidate_ids) {
      const id = parseUuid(entry);
      if (!id) {
        return {
          ok: false,
          reason: `${label} not_candidate_ids must hold only UUIDs (public.candidates.id): ${String(entry)}`,
        };
      }
      if (!notCandidateIds.includes(id)) {
        notCandidateIds.push(id);
      }
    }
  }

  const firstName = normalizeText(value.first_name);
  const lastName = normalizeText(value.last_name);
  return {
    ok: true,
    new_candidate: {
      first_name: firstName,
      last_name: lastName,
      display_name: isNonEmptyString(value.display_name)
        ? normalizeText(value.display_name)
        : `${firstName} ${lastName}`,
      party: isNonEmptyString(value.party) ? normalizeText(value.party) : "Unknown",
      source_url: sourceUrl,
      not_candidate_ids: notCandidateIds,
    },
  };
}

function parseOfficeholderRosterSeat(value: unknown, label: string): OfficeholderRosterSeatParse {
  if (!isPlainObject(value)) {
    return { ok: false, reason: `${label} must be an object` };
  }

  const officeId = parseUuid(value.office_id);
  if (!officeId) {
    return { ok: false, reason: `${label} office_id must be a UUID (public.offices.id)` };
  }
  const districtId = parseUuid(value.district_id);
  if (!districtId) {
    return { ok: false, reason: `${label} district_id must be a UUID (public.districts.id)` };
  }

  if (!isAbsent(value.seat_label) && typeof value.seat_label !== "string") {
    return {
      ok: false,
      reason: `${label} seat_label must be a string when present (it tells apart seats that share an office and district)`,
    };
  }
  const seatLabel = typeof value.seat_label === "string" ? normalizeText(value.seat_label) : "";

  if (!isAbsent(value.vacancy) && typeof value.vacancy !== "boolean") {
    return { ok: false, reason: `${label} vacancy must be true or omitted` };
  }
  const hasCandidate = !isAbsent(value.candidate_id);
  const hasNewCandidate = !isAbsent(value.new_candidate);
  const holderForms = [hasCandidate, hasNewCandidate, value.vacancy === true].filter(Boolean).length;
  if (holderForms !== 1) {
    return {
      ok: false,
      reason: `${label} must have exactly one of candidate_id, new_candidate, or vacancy: true (new_candidate names a holder with no candidate profile yet; a confirmed empty seat has neither)`,
    };
  }
  let candidateId: string | null = null;
  if (hasCandidate) {
    candidateId = parseUuid(value.candidate_id);
    if (!candidateId) {
      return { ok: false, reason: `${label} candidate_id must be a UUID (public.candidates.id)` };
    }
  }
  let newCandidate: OfficeholderRosterNewCandidate | null = null;
  if (hasNewCandidate) {
    const parsed = parseOfficeholderRosterNewCandidate(value.new_candidate, `${label} new_candidate`);
    if (!parsed.ok) {
      return parsed;
    }
    newCandidate = parsed.new_candidate;
  }

  const termStart = parseInstant(value.term_start);
  if (!termStart) {
    return { ok: false, reason: `${label} term_start must be ${DATE_FORMAT_HINT}: ${String(value.term_start)}` };
  }
  const termEnd = parseInstant(value.term_end);
  if (!termEnd) {
    return { ok: false, reason: `${label} term_end must be ${DATE_FORMAT_HINT}: ${String(value.term_end)}` };
  }
  if (termEnd.getTime() <= termStart.getTime()) {
    return {
      ok: false,
      reason: `${label} term_end must be after term_start (term_start ${String(value.term_start)}, term_end ${String(value.term_end)})`,
    };
  }

  if (!isNonEmptyString(value.source_url)) {
    return {
      ok: false,
      reason: `${label} source_url must be non-empty string (the official roster or certified results page)`,
    };
  }
  const sourceUrl = parseHttpsUrl(value.source_url);
  if (!sourceUrl) {
    return { ok: false, reason: `${label} source_url must be valid https URL: ${value.source_url}` };
  }

  let verifiedAt: string | null = null;
  if (!isAbsent(value.verified_at)) {
    const parsedVerifiedAt = parseInstant(value.verified_at);
    if (!parsedVerifiedAt) {
      return { ok: false, reason: `${label} verified_at must be ${DATE_FORMAT_HINT}: ${String(value.verified_at)}` };
    }
    verifiedAt = parsedVerifiedAt.toISOString();
  }

  return {
    ok: true,
    seat: {
      office_id: officeId,
      district_id: districtId,
      seat_label: seatLabel,
      candidate_id: candidateId,
      new_candidate: newCandidate,
      term_start: termStart.toISOString(),
      term_end: termEnd.toISOString(),
      source_url: sourceUrl,
      verified_at: verifiedAt,
    },
  };
}

export function parseOfficeholderRosterPayload(value: unknown): OfficeholderRosterPayloadParse {
  if (!isPlainObject(value)) {
    return { ok: false, reason: "payload must be an object { seats: [...] }" };
  }
  if (!Array.isArray(value.seats) || value.seats.length === 0) {
    return { ok: false, reason: "seats must be a non-empty array" };
  }

  const seats: OfficeholderRosterSeat[] = [];
  const firstIndexBySeatTerm = new Map<string, number>();
  for (const [index, entry] of value.seats.entries()) {
    const label = `seats[${index}]`;
    const parsed = parseOfficeholderRosterSeat(entry, label);
    if (!parsed.ok) {
      return parsed;
    }
    const { seat } = parsed;
    const seatTermKey = JSON.stringify([seat.office_id, seat.district_id, seat.seat_label, seat.term_start]);
    const firstIndex = firstIndexBySeatTerm.get(seatTermKey);
    if (firstIndex !== undefined) {
      return {
        ok: false,
        reason: `${label} repeats seats[${firstIndex}]: same office_id, district_id, seat_label and term_start`,
      };
    }
    firstIndexBySeatTerm.set(seatTermKey, index);
    seats.push(seat);
  }

  return { ok: true, payload: { seats } };
}
