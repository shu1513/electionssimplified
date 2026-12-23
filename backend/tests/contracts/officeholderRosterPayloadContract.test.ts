import { describe, expect, it } from "vitest";

import { parseOfficeholderRosterPayload } from "../../src/contracts/officeholderRosterPayloadContract.js";

const OFFICE_ID = "00000000-0000-4000-8000-0000000000a1";
const DISTRICT_ID = "00000000-0000-4000-8000-0000000000b1";
const CANDIDATE_ID = "00000000-0000-4000-8000-0000000000c1";
const SOURCE_URL = "https://ncleg.gov/Members/Biography/S/434";
const NEW_CANDIDATE_SOURCE_URL = "https://ncleg.gov/Members/Biography/S/435";

function seat(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    office_id: OFFICE_ID,
    district_id: DISTRICT_ID,
    candidate_id: CANDIDATE_ID,
    term_start: "2027-01-01",
    term_end: "2029-01-01",
    source_url: SOURCE_URL,
    ...overrides,
  };
}

function newCandidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    first_name: "Alex",
    last_name: "Rivera",
    source_url: NEW_CANDIDATE_SOURCE_URL,
    ...overrides,
  };
}

// A seat whose holder is named with new_candidate instead of candidate_id.
function newCandidateSeat(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return seat({ candidate_id: undefined, new_candidate: newCandidate(overrides) });
}

function reasonOf(value: unknown): string {
  const parsed = parseOfficeholderRosterPayload(value);
  if (parsed.ok) {
    throw new Error("expected a validation failure");
  }
  return parsed.reason;
}

describe("parseOfficeholderRosterPayload", () => {
  it("accepts a complete seat and normalizes ids, label, and instants", () => {
    const parsed = parseOfficeholderRosterPayload({
      seats: [
        seat({
          office_id: OFFICE_ID.toUpperCase(),
          seat_label: "  Class   2 ",
          term_start: "2023-01-03T12:00:00-05:00",
          term_end: "2029-01-03T12:00:00-05:00",
          verified_at: "2026-11-29",
        }),
      ],
    });
    expect(parsed).toEqual({
      ok: true,
      payload: {
        seats: [
          {
            office_id: OFFICE_ID,
            district_id: DISTRICT_ID,
            seat_label: "Class 2",
            candidate_id: CANDIDATE_ID,
            new_candidate: null,
            term_start: "2023-01-03T17:00:00.000Z",
            term_end: "2029-01-03T17:00:00.000Z",
            source_url: SOURCE_URL,
            verified_at: "2026-11-29T05:00:00.000Z",
          },
        ],
      },
    });
  });

  it("reads a date-only value as midnight America/New_York and defaults the optional fields", () => {
    const parsed = parseOfficeholderRosterPayload({
      seats: [seat({ term_start: "2027-07-01", term_end: "2029-01-01" })],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.payload.seats[0]).toMatchObject({
        seat_label: "",
        term_start: "2027-07-01T04:00:00.000Z",
        term_end: "2029-01-01T05:00:00.000Z",
        verified_at: null,
      });
    }
  });

  it("accepts a confirmed vacancy with no candidate_id", () => {
    const parsed = parseOfficeholderRosterPayload({
      seats: [seat({ candidate_id: undefined, vacancy: true })],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.payload.seats[0]?.candidate_id).toBeNull();
      expect(parsed.payload.seats[0]?.new_candidate).toBeNull();
    }
  });

  it("accepts a new_candidate, trims the names, and defaults display_name and party", () => {
    const parsed = parseOfficeholderRosterPayload({
      seats: [newCandidateSeat({ first_name: "  Alex ", last_name: " De  la   Cruz " })],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.payload.seats[0]?.candidate_id).toBeNull();
      expect(parsed.payload.seats[0]?.new_candidate).toEqual({
        first_name: "Alex",
        last_name: "De la Cruz",
        display_name: "Alex De la Cruz",
        party: "Unknown",
        source_url: NEW_CANDIDATE_SOURCE_URL,
        not_candidate_ids: [],
      });
    }
  });

  it("accepts not_candidate_ids, normalizes the ids, and drops repeats", () => {
    const id = "00000000-0000-4000-8000-0000000000ab";
    const parsed = parseOfficeholderRosterPayload({
      seats: [newCandidateSeat({ not_candidate_ids: [` ${id.toUpperCase()} `, id] })],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.payload.seats[0]?.new_candidate?.not_candidate_ids).toEqual([id]);
    }
  });

  it("requires not_candidate_ids to be an array of UUIDs", () => {
    expect(reasonOf({ seats: [newCandidateSeat({ not_candidate_ids: "abc" })] })).toContain(
      "seats[0] new_candidate not_candidate_ids must be an array of UUIDs"
    );
    expect(reasonOf({ seats: [newCandidateSeat({ not_candidate_ids: ["abc"] })] })).toContain(
      "seats[0] new_candidate not_candidate_ids must hold only UUIDs"
    );
  });

  it("keeps a given display_name and party on a new_candidate", () => {
    const parsed = parseOfficeholderRosterPayload({
      seats: [newCandidateSeat({ display_name: " Alex  J. Rivera ", party: " Dem " })],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.payload.seats[0]?.new_candidate).toMatchObject({
        first_name: "Alex",
        last_name: "Rivera",
        display_name: "Alex J. Rivera",
        party: "Dem",
      });
    }
  });

  it("requires an object with a non-empty seats array", () => {
    expect(reasonOf([])).toContain("payload must be an object");
    expect(reasonOf({ seats: [] })).toContain("seats must be a non-empty array");
    expect(reasonOf({ seats: ["x"] })).toContain("seats[0] must be an object");
  });

  it("requires UUIDs for office, district, and candidate", () => {
    expect(reasonOf({ seats: [seat({ office_id: "governor" })] })).toContain("seats[0] office_id must be a UUID");
    expect(reasonOf({ seats: [seat({ district_id: 37 })] })).toContain("seats[0] district_id must be a UUID");
    expect(reasonOf({ seats: [seat({ candidate_id: "jane-doe" })] })).toContain("seats[0] candidate_id must be a UUID");
  });

  it("requires ISO 8601 dates, with an offset on any timestamp", () => {
    expect(reasonOf({ seats: [seat({ term_start: "01/03/2027" })] })).toContain("term_start must be an ISO 8601 date");
    expect(reasonOf({ seats: [seat({ term_start: "2027-01-03T12:00:00" })] })).toContain(
      "term_start must be an ISO 8601 date"
    );
    expect(reasonOf({ seats: [seat({ term_end: "2029-02-30" })] })).toContain("term_end must be an ISO 8601 date");
    expect(reasonOf({ seats: [seat({ verified_at: "yesterday" })] })).toContain("verified_at must be an ISO 8601 date");
  });

  it("requires term_end after term_start", () => {
    expect(reasonOf({ seats: [seat({ term_end: "2027-01-01" })] })).toContain("term_end must be after term_start");
    expect(reasonOf({ seats: [seat({ term_end: "2026-12-31" })] })).toContain("term_end must be after term_start");
  });

  it("requires exactly one of candidate_id, new_candidate, or vacancy: true", () => {
    const exactlyOne = "exactly one of candidate_id, new_candidate, or vacancy: true";
    expect(reasonOf({ seats: [seat({ vacancy: true })] })).toContain(exactlyOne);
    expect(reasonOf({ seats: [seat({ candidate_id: undefined })] })).toContain(exactlyOne);
    expect(reasonOf({ seats: [seat({ new_candidate: newCandidate() })] })).toContain(exactlyOne);
    expect(
      reasonOf({ seats: [seat({ candidate_id: undefined, new_candidate: newCandidate(), vacancy: true })] })
    ).toContain(exactlyOne);
    expect(reasonOf({ seats: [seat({ new_candidate: newCandidate(), vacancy: true })] })).toContain(exactlyOne);
    expect(reasonOf({ seats: [seat({ vacancy: "yes" })] })).toContain("vacancy must be true or omitted");
  });

  it("requires an https source URL", () => {
    expect(reasonOf({ seats: [seat({ source_url: "" })] })).toContain("source_url must be non-empty");
    expect(reasonOf({ seats: [seat({ source_url: "not a url" })] })).toContain("must be valid https URL");
    expect(reasonOf({ seats: [seat({ source_url: "http://ncleg.gov/Members/Biography/S/434" })] })).toContain(
      "must be valid https URL"
    );
  });

  it("requires a new_candidate object with a first and last name", () => {
    expect(reasonOf({ seats: [seat({ candidate_id: undefined, new_candidate: "Alex Rivera" })] })).toContain(
      "seats[0] new_candidate must be an object"
    );
    expect(reasonOf({ seats: [newCandidateSeat({ first_name: "  " })] })).toContain(
      "seats[0] new_candidate first_name must be non-empty string"
    );
    expect(reasonOf({ seats: [newCandidateSeat({ last_name: undefined })] })).toContain(
      "seats[0] new_candidate last_name must be non-empty string"
    );
    expect(reasonOf({ seats: [newCandidateSeat({ display_name: 7 })] })).toContain(
      "seats[0] new_candidate display_name must be non-empty string when present"
    );
    expect(reasonOf({ seats: [newCandidateSeat({ party: "" })] })).toContain(
      "seats[0] new_candidate party must be non-empty string when present"
    );
  });

  it("requires an https source URL on a new_candidate", () => {
    expect(reasonOf({ seats: [newCandidateSeat({ source_url: undefined })] })).toContain(
      "seats[0] new_candidate source_url must be non-empty string"
    );
    expect(reasonOf({ seats: [newCandidateSeat({ source_url: "not a url" })] })).toContain(
      "seats[0] new_candidate source_url must be valid https URL"
    );
    expect(
      reasonOf({ seats: [newCandidateSeat({ source_url: "http://ncleg.gov/Members/Biography/S/435" })] })
    ).toContain("seats[0] new_candidate source_url must be valid https URL");
  });

  it("rejects an unknown key inside new_candidate", () => {
    expect(reasonOf({ seats: [newCandidateSeat({ middle_name: "Jordan" })] })).toContain(
      'seats[0] new_candidate has unknown key "middle_name"'
    );
  });

  it("rejects the same seat twice with the same term_start", () => {
    // Midnight Eastern written two ways is still the same instant.
    expect(reasonOf({ seats: [seat(), seat({ term_start: "2027-01-01T00:00:00-05:00" })] })).toContain(
      "seats[1] repeats seats[0]"
    );
  });

  it("allows another seat label or another term for the same office and district", () => {
    expect(
      parseOfficeholderRosterPayload({
        seats: [seat({ seat_label: "Class 2" }), seat({ seat_label: "Class 3" })],
      })
    ).toMatchObject({ ok: true });
    expect(
      parseOfficeholderRosterPayload({
        seats: [seat(), seat({ term_start: "2029-01-01", term_end: "2031-01-01" })],
      })
    ).toMatchObject({ ok: true });
  });
});
