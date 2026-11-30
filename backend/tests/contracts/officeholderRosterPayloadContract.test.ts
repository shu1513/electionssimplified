import { describe, expect, it } from "vitest";

import { parseOfficeholderRosterPayload } from "../../src/contracts/officeholderRosterPayloadContract.js";

const OFFICE_ID = "00000000-0000-4000-8000-0000000000a1";
const DISTRICT_ID = "00000000-0000-4000-8000-0000000000b1";
const CANDIDATE_ID = "00000000-0000-4000-8000-0000000000c1";
const SOURCE_URL = "https://ncleg.gov/Members/Biography/S/434";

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

  it("requires exactly one of candidate_id or vacancy: true", () => {
    expect(reasonOf({ seats: [seat({ vacancy: true })] })).toContain("exactly one of candidate_id or vacancy: true");
    expect(reasonOf({ seats: [seat({ candidate_id: undefined })] })).toContain(
      "exactly one of candidate_id or vacancy: true"
    );
    expect(reasonOf({ seats: [seat({ vacancy: "yes" })] })).toContain("vacancy must be true or omitted");
  });

  it("requires an https source URL", () => {
    expect(reasonOf({ seats: [seat({ source_url: "" })] })).toContain("source_url must be non-empty");
    expect(reasonOf({ seats: [seat({ source_url: "not a url" })] })).toContain("must be valid https URL");
    expect(reasonOf({ seats: [seat({ source_url: "http://ncleg.gov/Members/Biography/S/434" })] })).toContain(
      "must be valid https URL"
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
