import { normalizeHttpUrl } from "../utils/normalizeHttpUrl.js";

// Who holds a seat, and for which term (public.officeholder_terms).
//
// One entry per person per seat per term. A seat is office + district +
// seat_label; the label is only needed where one office and district has more
// than one seat (the two U.S. Senate seats). A confirmed empty seat is written
// with vacancy: true instead of a candidate_id.
//
// Dates are ISO 8601. A date-only value means midnight America/New_York on
// that day. A handover at another time of day needs a full timestamp with an
// offset ("2027-01-03T12:00:00-05:00" for the U.S. House noon handover). The
// parsed payload carries every instant as a UTC ISO string.

export type OfficeholderRosterSeat = {
  office_id: string;
  district_id: string;
  // '' when the office has one seat in the district.
  seat_label: string;
  // null = confirmed vacancy.
  candidate_id: string | null;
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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Groups 1-3 are the calendar date. Group 4 is the optional time, which must
// carry an offset: a time with no offset does not name an instant.
const ISO_DATE_OR_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

const DATE_FORMAT_HINT =
  'an ISO 8601 date ("2027-01-01", midnight America/New_York) or a timestamp with an offset ("2027-01-03T12:00:00-05:00")';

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
  if (hasCandidate === (value.vacancy === true)) {
    return {
      ok: false,
      reason: `${label} must have exactly one of candidate_id or vacancy: true (a confirmed empty seat has no candidate_id)`,
    };
  }
  let candidateId: string | null = null;
  if (hasCandidate) {
    candidateId = parseUuid(value.candidate_id);
    if (!candidateId) {
      return { ok: false, reason: `${label} candidate_id must be a UUID (public.candidates.id)` };
    }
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
  const sourceUrl = normalizeHttpUrl(value.source_url);
  if (!sourceUrl || !/^https:\/\//i.test(value.source_url.trim())) {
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
