import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import {
  runManualOfficeholderRosterWrite,
  type ManualOfficeholderRosterScriptOptions,
} from "../../src/scripts/writeManualOfficeholderRoster.js";

const OFFICE_ID = "00000000-0000-4000-8000-0000000000a1";
const DISTRICT_ID = "00000000-0000-4000-8000-0000000000b1";
const CANDIDATE_ID = "00000000-0000-4000-8000-0000000000c1";
const OTHER_CANDIDATE_ID = "00000000-0000-4000-8000-0000000000c2";
const SURVIVING_CANDIDATE_ID = "00000000-0000-4000-8000-0000000000c3";
const OUT_OF_STATE_CANDIDATE_ID = "00000000-0000-4000-8000-0000000000c4";
const NEW_CANDIDATE_ID = "00000000-0000-4000-8000-0000000000c9";
const EXISTING_TERM_ID = "00000000-0000-4000-8000-0000000000d1";
const NEW_TERM_ID = "00000000-0000-4000-8000-0000000000d2";
const SOURCE_URL = "https://ncleg.gov/Members/Biography/H/800";
const NEW_CANDIDATE_SOURCE_URL = "https://ncleg.gov/Members/Biography/H/801";
const DISTRICT_STATE = "NC";

const TERM_START = "2027-01-03T17:00:00.000Z";
const TERM_END = "2029-01-03T17:00:00.000Z";

const INSERT_TERM = /INSERT INTO public\.officeholder_terms/;
const UPDATE_TERM = /UPDATE public\.officeholder_terms/;
const INSERT_CANDIDATE = /INSERT INTO public\.candidates/;

// The stored name of the person the new_candidate seats name.
const ALEX_RIVERA = { first_name: "Alex", last_name: "Rivera", display_name: "Alex Rivera" };

type FakeCandidate = {
  id: string;
  first_name: string;
  last_name: string;
  display_name: string | null;
  state: string;
  merged_into_candidate_id: string | null;
  deleted_at: string | null;
};

type FakeTerm = {
  id: string;
  candidate_id: string | null;
  term_start: string;
  term_end: string;
};

function options(
  overrides: Partial<ManualOfficeholderRosterScriptOptions> = {}
): ManualOfficeholderRosterScriptOptions {
  return {
    file: "roster.json",
    write: true,
    ...overrides,
  };
}

function seat(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    office_id: OFFICE_ID,
    district_id: DISTRICT_ID,
    candidate_id: CANDIDATE_ID,
    term_start: "2027-01-03T12:00:00-05:00",
    term_end: "2029-01-03T12:00:00-05:00",
    source_url: SOURCE_URL,
    ...overrides,
  };
}

// A seat whose holder is named with new_candidate instead of candidate_id.
function newCandidateSeat(
  newCandidate: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return seat({
    candidate_id: undefined,
    new_candidate: {
      first_name: "Alex",
      last_name: "Rivera",
      source_url: NEW_CANDIDATE_SOURCE_URL,
      ...newCandidate,
    },
    ...overrides,
  });
}

function candidate(overrides: Partial<FakeCandidate> = {}): FakeCandidate {
  return {
    id: CANDIDATE_ID,
    first_name: "Jane",
    last_name: "Doe",
    display_name: "Jane Doe",
    state: DISTRICT_STATE,
    merged_into_candidate_id: null,
    deleted_at: null,
    ...overrides,
  };
}

function term(overrides: Partial<FakeTerm> = {}): FakeTerm {
  return {
    id: EXISTING_TERM_ID,
    candidate_id: CANDIDATE_ID,
    term_start: TERM_START,
    term_end: TERM_END,
    ...overrides,
  };
}

function fakeDatabase(input: { candidates?: FakeCandidate[]; terms?: FakeTerm[] } = {}) {
  const candidates = input.candidates ?? [candidate()];
  const terms = input.terms ?? [];
  const queries: { text: string; values: unknown[] }[] = [];

  const client = {
    query: vi.fn(async (text: string, values: unknown[] = []) => {
      queries.push({ text, values });
      if (text.includes("FROM public.offices")) {
        return { rows: [{ id: OFFICE_ID }] };
      }
      if (text.includes("FROM public.districts")) {
        return { rows: [{ id: DISTRICT_ID, state: DISTRICT_STATE }] };
      }
      if (text.includes("FROM public.candidates") && text.includes("WHERE state = $1")) {
        // The name lookup. Deleted and merged rows are left out only when the
        // statement itself asks for that.
        const liveOnly =
          text.includes("deleted_at IS NULL") && text.includes("merged_into_candidate_id IS NULL");
        return {
          rows: candidates.filter(
            (row) =>
              row.state === values[0] &&
              (!liveOnly || (row.deleted_at === null && row.merged_into_candidate_id === null))
          ),
        };
      }
      if (text.includes("FROM public.candidates")) {
        return { rows: candidates };
      }
      if (text.includes("FOR UPDATE")) {
        return { rows: terms.map((row) => ({ ...row })) };
      }
      if (INSERT_CANDIDATE.test(text)) {
        return { rows: [{ id: NEW_CANDIDATE_ID }] };
      }
      if (INSERT_TERM.test(text)) {
        return { rows: [{ id: NEW_TERM_ID }] };
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool;

  return {
    pool,
    client,
    // INSERT and UPDATE statements on officeholder_terms, in the order sent.
    writes: () => queries.filter((query) => INSERT_TERM.test(query.text) || UPDATE_TERM.test(query.text)),
    // INSERT statements on candidates, in the order sent.
    candidateInserts: () => queries.filter((query) => INSERT_CANDIDATE.test(query.text)),
    sent: (text: string) => queries.some((query) => query.text === text),
  };
}

describe("runManualOfficeholderRosterWrite", () => {
  it("writes nothing in a dry run and reports what would change", async () => {
    const db = fakeDatabase();

    const result = await runManualOfficeholderRosterWrite({
      options: options({ write: false }),
      rawPayload: { seats: [seat()] },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      written: false,
      inserted: 1,
      updated: 0,
      closed: 0,
      candidates_created: 0,
      changes: [
        {
          seat: "seats[0]",
          action: "insert",
          candidate_id: CANDIDATE_ID,
          candidate_action: "existing",
          new_candidate_name: null,
          term_start: TERM_START,
        },
      ],
    });
    expect(db.writes()).toHaveLength(0);
    expect(db.sent("COMMIT")).toBe(false);
    expect(db.sent("ROLLBACK")).toBe(true);
    expect(db.client.release).toHaveBeenCalledTimes(1);
  });

  it("inserts a new term and commits", async () => {
    const db = fakeDatabase();

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [seat()] },
      pool: db.pool,
    });

    expect(result).toMatchObject({ written: true, inserted: 1, updated: 0, closed: 0 });
    const writes = db.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.text).toMatch(INSERT_TERM);
    // The last value is verified_at: null lets the SQL default it to now().
    expect(writes[0]?.values).toEqual([
      CANDIDATE_ID,
      OFFICE_ID,
      DISTRICT_ID,
      "",
      TERM_START,
      TERM_END,
      false,
      SOURCE_URL,
      null,
    ]);
    expect(db.candidateInserts()).toHaveLength(0);
    expect(db.sent("COMMIT")).toBe(true);
    expect(db.client.release).toHaveBeenCalledTimes(1);
  });

  it("updates the stored row instead of inserting when the same payload runs again", async () => {
    const db = fakeDatabase({ terms: [term()] });

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [seat({ verified_at: "2027-01-05" })] },
      pool: db.pool,
    });

    expect(result).toMatchObject({ written: true, inserted: 0, updated: 1, closed: 0 });
    const writes = db.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.text).toMatch(UPDATE_TERM);
    expect(writes[0]?.values).toEqual([EXISTING_TERM_ID, TERM_END, SOURCE_URL, "2027-01-05T05:00:00.000Z"]);
  });

  it("runs a payload with a full term and its mid-term successor twice with the same outcome", async () => {
    const successorStart = "2028-01-03T17:00:00.000Z";
    const fullTermEnd = "2031-01-03T17:00:00.000Z";
    const rawPayload = {
      seats: [
        seat({ term_end: "2031-01-03T12:00:00-05:00" }),
        seat({
          candidate_id: OTHER_CANDIDATE_ID,
          term_start: "2028-01-03T12:00:00-05:00",
          term_end: "2031-01-03T12:00:00-05:00",
        }),
      ],
    };
    const candidates = [candidate(), candidate({ id: OTHER_CANDIDATE_ID })];

    // First run: the full term goes in, then the successor closes it.
    const first = fakeDatabase({ candidates });
    const firstResult = await runManualOfficeholderRosterWrite({ options: options(), rawPayload, pool: first.pool });

    expect(firstResult).toMatchObject({ written: true, inserted: 2, updated: 0, closed: 1 });
    const firstWrites = first.writes();
    expect(firstWrites).toHaveLength(3);
    expect(firstWrites[0]?.text).toMatch(INSERT_TERM);
    expect(firstWrites[0]?.values.slice(0, 6)).toEqual([
      CANDIDATE_ID,
      OFFICE_ID,
      DISTRICT_ID,
      "",
      TERM_START,
      fullTermEnd,
    ]);
    expect(firstWrites[1]?.text).toMatch(UPDATE_TERM);
    expect(firstWrites[1]?.values).toEqual([NEW_TERM_ID, successorStart]);
    expect(firstWrites[2]?.text).toMatch(INSERT_TERM);
    expect(firstWrites[2]?.values.slice(0, 6)).toEqual([
      OTHER_CANDIDATE_ID,
      OFFICE_ID,
      DISTRICT_ID,
      "",
      successorStart,
      fullTermEnd,
    ]);

    // Second run, against what the first run stored: the first holder's row
    // keeps ending at the successor's start instead of being stretched back.
    const second = fakeDatabase({
      candidates,
      terms: [
        term({ term_end: successorStart }),
        term({
          id: NEW_TERM_ID,
          candidate_id: OTHER_CANDIDATE_ID,
          term_start: successorStart,
          term_end: fullTermEnd,
        }),
      ],
    });
    const secondResult = await runManualOfficeholderRosterWrite({ options: options(), rawPayload, pool: second.pool });

    expect(secondResult).toMatchObject({
      written: true,
      inserted: 0,
      updated: 2,
      closed: 0,
      changes: [
        { action: "update", candidate_id: CANDIDATE_ID, term_end: successorStart },
        { action: "update", candidate_id: OTHER_CANDIDATE_ID, term_end: fullTermEnd },
      ],
    });
    const secondWrites = second.writes();
    expect(secondWrites).toHaveLength(2);
    expect(secondWrites[0]?.text).toMatch(UPDATE_TERM);
    expect(secondWrites[0]?.values).toEqual([EXISTING_TERM_ID, successorStart, SOURCE_URL, null]);
    expect(secondWrites[1]?.text).toMatch(UPDATE_TERM);
    expect(secondWrites[1]?.values).toEqual([NEW_TERM_ID, fullTermEnd, SOURCE_URL, null]);
    expect(second.sent("COMMIT")).toBe(true);
  });

  it("closes the outgoing term at the successor's term_start, then inserts the successor", async () => {
    const db = fakeDatabase({
      terms: [term({ candidate_id: OTHER_CANDIDATE_ID, term_start: "2025-01-03T17:00:00.000Z" })],
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [seat()] },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      written: true,
      inserted: 1,
      updated: 0,
      closed: 1,
      changes: [
        {
          action: "insert",
          closed: { candidate_id: OTHER_CANDIDATE_ID, term_start: "2025-01-03T17:00:00.000Z" },
        },
      ],
    });
    const writes = db.writes();
    expect(writes).toHaveLength(2);
    expect(writes[0]?.text).toMatch(UPDATE_TERM);
    expect(writes[0]?.values).toEqual([EXISTING_TERM_ID, TERM_START]);
    expect(writes[1]?.text).toMatch(INSERT_TERM);
    expect(writes[1]?.values.slice(0, 6)).toEqual([CANDIDATE_ID, OFFICE_ID, DISTRICT_ID, "", TERM_START, TERM_END]);
  });

  it("fails on any other overlap and writes nothing", async () => {
    // A stored term that starts inside the new one cannot be closed for it.
    const laterTerm = fakeDatabase({
      terms: [
        term({
          candidate_id: OTHER_CANDIDATE_ID,
          term_start: "2028-01-03T17:00:00.000Z",
          term_end: "2031-01-03T17:00:00.000Z",
        }),
      ],
    });
    await expect(
      runManualOfficeholderRosterWrite({ options: options(), rawPayload: { seats: [seat()] }, pool: laterTerm.pool })
    ).rejects.toThrow("seats[0] overlaps an existing term for the same seat");
    expect(laterTerm.writes()).toHaveLength(0);
    expect(laterTerm.sent("COMMIT")).toBe(false);
    expect(laterTerm.sent("ROLLBACK")).toBe(true);
    expect(laterTerm.client.release).toHaveBeenCalledTimes(1);

    // Same term_start, different holder.
    const otherHolder = fakeDatabase({ terms: [term({ candidate_id: OTHER_CANDIDATE_ID })] });
    await expect(
      runManualOfficeholderRosterWrite({ options: options(), rawPayload: { seats: [seat()] }, pool: otherHolder.pool })
    ).rejects.toThrow("seats[0] overlaps an existing term for the same seat");
    expect(otherHolder.writes()).toHaveLength(0);
  });

  it("fails the whole payload when a candidate is missing, merged, or deleted", async () => {
    const missing = fakeDatabase({ candidates: [] });
    await expect(
      runManualOfficeholderRosterWrite({ options: options(), rawPayload: { seats: [seat()] }, pool: missing.pool })
    ).rejects.toThrow(`seats[0] candidate_id ${CANDIDATE_ID} not found in public.candidates`);
    expect(missing.writes()).toHaveLength(0);
    expect(missing.sent("COMMIT")).toBe(false);

    const merged = fakeDatabase({ candidates: [candidate({ merged_into_candidate_id: SURVIVING_CANDIDATE_ID })] });
    await expect(
      runManualOfficeholderRosterWrite({ options: options(), rawPayload: { seats: [seat()] }, pool: merged.pool })
    ).rejects.toThrow(`was merged into ${SURVIVING_CANDIDATE_ID}`);
    expect(merged.writes()).toHaveLength(0);
    expect(merged.sent("COMMIT")).toBe(false);

    const deleted = fakeDatabase({ candidates: [candidate({ deleted_at: "2026-12-01 00:00:00+00" })] });
    await expect(
      runManualOfficeholderRosterWrite({ options: options(), rawPayload: { seats: [seat()] }, pool: deleted.pool })
    ).rejects.toThrow(`seats[0] candidate_id ${CANDIDATE_ID} is deleted`);
    expect(deleted.writes()).toHaveLength(0);
  });

  it("writes a confirmed vacancy as a row with no candidate", async () => {
    const db = fakeDatabase();

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [seat({ candidate_id: undefined, vacancy: true })] },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      written: true,
      inserted: 1,
      changes: [{ candidate_id: null, candidate_action: null, new_candidate_name: null }],
    });
    const writes = db.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.values).toEqual([null, OFFICE_ID, DISTRICT_ID, "", TERM_START, TERM_END, true, SOURCE_URL, null]);
  });

  it("links a new_candidate to the one live candidate with the same name and creates no profile", async () => {
    // The stored name carries a roster footnote marker; normalization ignores it.
    const db = fakeDatabase({
      candidates: [
        candidate(),
        candidate({ id: OTHER_CANDIDATE_ID, first_name: "Alex", last_name: "Rivera *", display_name: "Alex Rivera *" }),
      ],
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [newCandidateSeat()] },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      written: true,
      inserted: 1,
      updated: 0,
      candidates_created: 0,
      changes: [
        {
          action: "insert",
          candidate_id: OTHER_CANDIDATE_ID,
          candidate_action: "matched",
          new_candidate_name: "Alex Rivera",
        },
      ],
    });
    expect(db.candidateInserts()).toHaveLength(0);
    const writes = db.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.text).toMatch(INSERT_TERM);
    expect(writes[0]?.values).toEqual([
      OTHER_CANDIDATE_ID,
      OFFICE_ID,
      DISTRICT_ID,
      "",
      TERM_START,
      TERM_END,
      false,
      SOURCE_URL,
      null,
    ]);
    expect(db.sent("COMMIT")).toBe(true);
  });

  it("matches a new_candidate on display_name in either direction", async () => {
    // The stored display_name equals the payload's first + last name.
    const storedDisplayName = fakeDatabase({
      candidates: [
        candidate({ id: OTHER_CANDIDATE_ID, first_name: "Alexander", last_name: "Rivera", display_name: "Alex Rivera" }),
      ],
    });
    const first = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [newCandidateSeat()] },
      pool: storedDisplayName.pool,
    });
    expect(first).toMatchObject({
      candidates_created: 0,
      changes: [{ candidate_id: OTHER_CANDIDATE_ID, candidate_action: "matched" }],
    });
    expect(storedDisplayName.candidateInserts()).toHaveLength(0);

    // The payload's display_name equals the stored first + last name.
    const payloadDisplayName = fakeDatabase({
      candidates: [candidate({ id: OTHER_CANDIDATE_ID, ...ALEX_RIVERA, display_name: "A. Rivera" })],
    });
    const second = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [newCandidateSeat({ first_name: "Alexander", display_name: "Alex Rivera" })] },
      pool: payloadDisplayName.pool,
    });
    expect(second).toMatchObject({
      candidates_created: 0,
      changes: [{ candidate_id: OTHER_CANDIDATE_ID, candidate_action: "matched", new_candidate_name: "Alex Rivera" }],
    });
    expect(payloadDisplayName.candidateInserts()).toHaveLength(0);
  });

  it("matches a new_candidate whose display_name equals the stored display_name", async () => {
    // Neither first + last name equals the shared display name.
    const db = fakeDatabase({
      candidates: [
        candidate(),
        candidate({ id: OTHER_CANDIDATE_ID, first_name: "Robert J.", last_name: "Smith", display_name: "Bob Smith" }),
      ],
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: {
        seats: [newCandidateSeat({ first_name: "Robert", last_name: "Smith", display_name: "Bob Smith" })],
      },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      written: true,
      inserted: 1,
      candidates_created: 0,
      changes: [{ candidate_id: OTHER_CANDIDATE_ID, candidate_action: "matched", new_candidate_name: "Bob Smith" }],
    });
    expect(db.candidateInserts()).toHaveLength(0);
    expect(db.writes()[0]?.values[0]).toBe(OTHER_CANDIDATE_ID);
  });

  it("resolves a later seat that uses the display name an earlier seat gave a matched candidate", async () => {
    // Stored as William Jones. The first seat matches him and calls him Bill
    // Jones; the second seat names Bill Jones and must reach the same row, on
    // this run and on every re-run (no candidate row is created either time).
    const db = fakeDatabase({
      candidates: [
        candidate(),
        candidate({
          id: OTHER_CANDIDATE_ID,
          first_name: "William",
          last_name: "Jones",
          display_name: "William Jones",
        }),
      ],
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: {
        seats: [
          newCandidateSeat(
            { first_name: "William", last_name: "Jones", display_name: "Bill Jones" },
            { seat_label: "Seat 1" }
          ),
          newCandidateSeat({ first_name: "Bill", last_name: "Jones" }, { seat_label: "Seat 2" }),
        ],
      },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      written: true,
      inserted: 2,
      candidates_created: 0,
      changes: [
        { seat: "seats[0]", candidate_id: OTHER_CANDIDATE_ID, candidate_action: "matched" },
        { seat: "seats[1]", candidate_id: OTHER_CANDIDATE_ID, candidate_action: "matched" },
      ],
    });
    expect(db.candidateInserts()).toHaveLength(0);
    const writes = db.writes();
    expect(writes).toHaveLength(2);
    expect(writes[0]?.values.slice(0, 4)).toEqual([OTHER_CANDIDATE_ID, OFFICE_ID, DISTRICT_ID, "Seat 1"]);
    expect(writes[1]?.values.slice(0, 4)).toEqual([OTHER_CANDIDATE_ID, OFFICE_ID, DISTRICT_ID, "Seat 2"]);
  });

  it("matches an accented name however the accent is encoded", async () => {
    // Stored with "e" plus a combining accent; the payload uses the single
    // code point "é".
    const decomposed = fakeDatabase({
      candidates: [
        candidate({
          id: OTHER_CANDIDATE_ID,
          first_name: "Jose\u0301",
          last_name: "Rivera",
          display_name: "Jose\u0301 Rivera",
        }),
      ],
    });
    const first = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [newCandidateSeat({ first_name: "Jos\u00e9" })] },
      pool: decomposed.pool,
    });
    expect(first).toMatchObject({
      candidates_created: 0,
      changes: [{ candidate_id: OTHER_CANDIDATE_ID, candidate_action: "matched" }],
    });
    expect(decomposed.candidateInserts()).toHaveLength(0);

    // Stored with the single code point; the payload has no accent at all.
    const precomposed = fakeDatabase({
      candidates: [
        candidate({
          id: OTHER_CANDIDATE_ID,
          first_name: "Jos\u00e9",
          last_name: "Rivera",
          display_name: "Jos\u00e9 Rivera",
        }),
      ],
    });
    const second = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [newCandidateSeat({ first_name: "Jose" })] },
      pool: precomposed.pool,
    });
    expect(second).toMatchObject({
      candidates_created: 0,
      changes: [{ candidate_id: OTHER_CANDIDATE_ID, candidate_action: "matched" }],
    });
    expect(precomposed.candidateInserts()).toHaveLength(0);
  });

  it("fails the whole payload when a new_candidate matches two live candidates", async () => {
    const db = fakeDatabase({
      candidates: [
        candidate(),
        candidate({ id: OTHER_CANDIDATE_ID, ...ALEX_RIVERA }),
        candidate({ id: SURVIVING_CANDIDATE_ID, ...ALEX_RIVERA }),
      ],
    });

    await expect(
      runManualOfficeholderRosterWrite({
        options: options(),
        rawPayload: { seats: [newCandidateSeat()] },
        pool: db.pool,
      })
    ).rejects.toThrow(
      `seats[0] new_candidate Alex Rivera matches more than one live candidate in ${DISTRICT_STATE} ` +
        `(${OTHER_CANDIDATE_ID}, ${SURVIVING_CANDIDATE_ID}); put the right candidate_id in the payload`
    );
    expect(db.candidateInserts()).toHaveLength(0);
    expect(db.writes()).toHaveLength(0);
    expect(db.sent("COMMIT")).toBe(false);
    expect(db.sent("ROLLBACK")).toBe(true);
    expect(db.client.release).toHaveBeenCalledTimes(1);
  });

  it("creates a new person when the only same-name candidate is ruled out", async () => {
    const db = fakeDatabase({
      candidates: [candidate(), candidate({ id: OTHER_CANDIDATE_ID, ...ALEX_RIVERA })],
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [newCandidateSeat({ different_person_from: [OTHER_CANDIDATE_ID] })] },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      inserted: 1,
      candidates_created: 1,
      name_matches: [],
      changes: [{ candidate_id: NEW_CANDIDATE_ID, candidate_action: "created" }],
    });
    expect(db.writes()[0]?.values[0]).toBe(NEW_CANDIDATE_ID);
  });

  it("matches the person it created, not the one ruled out, when the payload runs again", async () => {
    const db = fakeDatabase({
      candidates: [
        candidate({ id: OTHER_CANDIDATE_ID, ...ALEX_RIVERA }),
        candidate({ id: NEW_CANDIDATE_ID, ...ALEX_RIVERA }),
      ],
      terms: [term({ candidate_id: NEW_CANDIDATE_ID })],
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [newCandidateSeat({ different_person_from: [OTHER_CANDIDATE_ID] })] },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      inserted: 0,
      updated: 1,
      candidates_created: 0,
      name_matches: [],
      changes: [{ candidate_id: NEW_CANDIDATE_ID, candidate_action: "matched" }],
    });
  });

  it("fails when a ruled-out id is not a candidate the name matches", async () => {
    const db = fakeDatabase({
      candidates: [candidate(), candidate({ id: OTHER_CANDIDATE_ID, ...ALEX_RIVERA })],
    });

    await expect(
      runManualOfficeholderRosterWrite({
        options: options(),
        rawPayload: { seats: [newCandidateSeat({ different_person_from: [CANDIDATE_ID] })] },
        pool: db.pool,
      })
    ).rejects.toThrow(`different_person_from ${CANDIDATE_ID} is not a live candidate`);
    expect(db.candidateInserts()).toHaveLength(0);
    expect(db.writes()).toHaveLength(0);
    expect(db.sent("COMMIT")).toBe(false);
  });

  it("looks up only new links made by name for the name_matches review list", async () => {
    const db = fakeDatabase({
      candidates: [candidate(), candidate({ id: OTHER_CANDIDATE_ID, ...ALEX_RIVERA })],
    });

    await runManualOfficeholderRosterWrite({
      options: options({ write: false }),
      rawPayload: { seats: [seat({ seat_label: "A" }), newCandidateSeat({}, { seat_label: "B" })] },
      pool: db.pool,
    });

    const lookups = db.client.query.mock.calls.filter(([text]) => text.includes("WITH linked AS"));
    expect(lookups).toHaveLength(1);
    expect(lookups[0]?.[1]).toEqual([["seats[1]"], [OTHER_CANDIDATE_ID], [OFFICE_ID], [DISTRICT_ID]]);
  });

  it("creates a minimal candidate when nobody matches and gives the new term that id", async () => {
    const db = fakeDatabase();

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [newCandidateSeat({ party: "Dem" })] },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      written: true,
      inserted: 1,
      updated: 0,
      candidates_created: 1,
      changes: [
        {
          action: "insert",
          candidate_id: NEW_CANDIDATE_ID,
          candidate_action: "created",
          new_candidate_name: "Alex Rivera",
        },
      ],
    });
    const candidateInserts = db.candidateInserts();
    expect(candidateInserts).toHaveLength(1);
    expect(candidateInserts[0]?.values).toEqual([
      "Alex",
      "Rivera",
      "Alex Rivera",
      "Democratic",
      DISTRICT_STATE,
      JSON.stringify([NEW_CANDIDATE_SOURCE_URL]),
    ]);
    const writes = db.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.text).toMatch(INSERT_TERM);
    expect(writes[0]?.values).toEqual([
      NEW_CANDIDATE_ID,
      OFFICE_ID,
      DISTRICT_ID,
      "",
      TERM_START,
      TERM_END,
      false,
      SOURCE_URL,
      null,
    ]);
    expect(db.sent("COMMIT")).toBe(true);
  });

  it("inserts nothing in a dry run for a new_candidate it would create", async () => {
    const db = fakeDatabase();

    const result = await runManualOfficeholderRosterWrite({
      options: options({ write: false }),
      rawPayload: { seats: [newCandidateSeat()] },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      written: false,
      inserted: 1,
      updated: 0,
      candidates_created: 1,
      changes: [
        { action: "insert", candidate_id: null, candidate_action: "created", new_candidate_name: "Alex Rivera" },
      ],
    });
    expect(db.candidateInserts()).toHaveLength(0);
    expect(db.writes()).toHaveLength(0);
    expect(db.sent("COMMIT")).toBe(false);
    expect(db.sent("ROLLBACK")).toBe(true);
  });

  it("keeps a would-create person apart from a stored vacancy in a dry run", async () => {
    // Neither has a candidate id, but they are not the same holder.
    const db = fakeDatabase({ terms: [term({ candidate_id: null })] });

    await expect(
      runManualOfficeholderRosterWrite({
        options: options({ write: false }),
        rawPayload: { seats: [newCandidateSeat()] },
        pool: db.pool,
      })
    ).rejects.toThrow("seats[0] overlaps an existing term for the same seat");
    expect(db.candidateInserts()).toHaveLength(0);
    expect(db.writes()).toHaveLength(0);
  });

  it("creates one candidate for the same person on two seats", async () => {
    const rawPayload = {
      seats: [
        newCandidateSeat({}, { seat_label: "Seat 1" }),
        newCandidateSeat({ first_name: "ALEX", last_name: "rivera" }, { seat_label: "Seat 2" }),
      ],
    };

    const db = fakeDatabase();
    const result = await runManualOfficeholderRosterWrite({ options: options(), rawPayload, pool: db.pool });

    expect(result).toMatchObject({
      written: true,
      inserted: 2,
      candidates_created: 1,
      changes: [
        { seat: "seats[0]", candidate_id: NEW_CANDIDATE_ID, candidate_action: "created" },
        { seat: "seats[1]", candidate_id: NEW_CANDIDATE_ID, candidate_action: "created" },
      ],
    });
    const candidateInserts = db.candidateInserts();
    expect(candidateInserts).toHaveLength(1);
    // No party in the payload: stored as "Unknown".
    expect(candidateInserts[0]?.values).toEqual([
      "Alex",
      "Rivera",
      "Alex Rivera",
      "Unknown",
      DISTRICT_STATE,
      JSON.stringify([NEW_CANDIDATE_SOURCE_URL]),
    ]);
    const writes = db.writes();
    expect(writes).toHaveLength(2);
    expect(writes[0]?.values.slice(0, 4)).toEqual([NEW_CANDIDATE_ID, OFFICE_ID, DISTRICT_ID, "Seat 1"]);
    expect(writes[1]?.values.slice(0, 4)).toEqual([NEW_CANDIDATE_ID, OFFICE_ID, DISTRICT_ID, "Seat 2"]);

    // The dry run plans the same single create.
    const dry = fakeDatabase();
    const dryResult = await runManualOfficeholderRosterWrite({
      options: options({ write: false }),
      rawPayload,
      pool: dry.pool,
    });
    expect(dryResult).toMatchObject({
      written: false,
      inserted: 2,
      candidates_created: 1,
      changes: [
        { candidate_id: null, candidate_action: "created" },
        { candidate_id: null, candidate_action: "created" },
      ],
    });
    expect(dry.candidateInserts()).toHaveLength(0);
    expect(dry.writes()).toHaveLength(0);
  });

  it("creates two candidates for two people whose names differ only by suffix or middle name", async () => {
    // Wentworth: father and son on the same council. Mount Holly / Gaston: two
    // David Moores with different middle names. Same first + last name key.
    const db = fakeDatabase({ candidates: [candidate()] });
    let nextId = 0;
    db.client.query.mockImplementation(async (text: string, values: unknown[] = []) => {
      if (INSERT_CANDIDATE.test(text)) {
        nextId += 1;
        return {
          rows: [{ id: `00000000-0000-4000-8000-00000000010${nextId}` }],
        };
      }
      if (text.includes("FROM public.offices")) return { rows: [{ id: OFFICE_ID }] };
      if (text.includes("FROM public.districts")) return { rows: [{ id: DISTRICT_ID, state: DISTRICT_STATE }] };
      if (text.includes("FROM public.candidates") && text.includes("WHERE state = $1")) {
        return { rows: values[0] === DISTRICT_STATE ? [candidate()] : [] };
      }
      if (text.includes("FROM public.candidates")) return { rows: [candidate()] };
      if (INSERT_TERM.test(text)) return { rows: [{ id: NEW_TERM_ID }] };
      return { rows: [] };
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: {
        seats: [
          newCandidateSeat(
            {
              first_name: "Robert",
              last_name: "Paschal",
              display_name: "Robert Dennis Paschal Jr.",
            },
            { seat_label: "Seat 1" }
          ),
          newCandidateSeat(
            {
              first_name: "Robert",
              last_name: "Paschal",
              display_name: "Robert Dennis Paschal III",
            },
            { seat_label: "Seat 2" }
          ),
          newCandidateSeat(
            {
              first_name: "David",
              last_name: "Moore",
              display_name: "David Brent Moore",
            },
            { seat_label: "Seat 3" }
          ),
          newCandidateSeat(
            {
              first_name: "David",
              last_name: "Moore",
              display_name: "David Andrew Moore",
            },
            { seat_label: "Seat 4" }
          ),
        ],
      },
      pool: db.pool,
    });

    expect(result.candidates_created).toBe(4);
    expect(new Set(result.changes.map((change) => change.candidate_id)).size).toBe(4);
    expect(result.changes.every((change) => change.candidate_action === "created")).toBe(true);
  });

  it("still resolves one person whose names add or drop a suffix, middle initial, or nickname", async () => {
    const db = fakeDatabase();
    const result = await runManualOfficeholderRosterWrite({
      options: options({ write: false }),
      rawPayload: {
        seats: [
          newCandidateSeat(
            {
              first_name: "Marvin",
              last_name: "Garris",
              display_name: "Marvin Dale (Bubba) Garris Jr.",
            },
            { seat_label: "Seat 1" }
          ),
          newCandidateSeat(
            {
              first_name: "Marvin",
              last_name: "Garris",
              display_name: "Marvin D. Garris",
            },
            { seat_label: "Seat 2" }
          ),
          newCandidateSeat(
            {
              first_name: "Marvin",
              last_name: "Garris",
              display_name: "Marvin Garris Jr.",
            },
            { seat_label: "Seat 3" }
          ),
        ],
      },
      pool: db.pool,
    });

    expect(result.candidates_created).toBe(1);
    expect(result.changes.map((change) => change.candidate_action)).toEqual(["created", "created", "created"]);
  });

  it("reads titles, quoted nicknames, two-word first names and Last, First names the same way every time", async () => {
    // Each pair is one person and must give one profile.
    const samePerson: [Record<string, unknown>, Record<string, unknown>][] = [
      [
        {
          first_name: "Anne-Marie",
          last_name: "Roy",
          display_name: "Dr. Anne-Marie Roy",
        },
        {
          first_name: "Anne-Marie",
          last_name: "Roy",
          display_name: "Dr. Anne-Marie Roy",
        },
      ],
      [
        {
          first_name: "Robert",
          last_name: "Smith",
          display_name: "Robert 'Bob' James Smith",
        },
        {
          first_name: "Robert",
          last_name: "Smith",
          display_name: "Robert James Smith",
        },
      ],
      [
        {
          first_name: "Sean",
          last_name: "O'Brien",
          display_name: "Sean Patrick O'Brien",
        },
        {
          first_name: "Sean",
          last_name: "O'Brien",
          display_name: "Sean P. O'Brien",
        },
      ],
    ];
    for (const [one, two] of samePerson) {
      const db = fakeDatabase();
      const result = await runManualOfficeholderRosterWrite({
        options: options({ write: false }),
        rawPayload: {
          seats: [newCandidateSeat(one, { seat_label: "Seat 1" }), newCandidateSeat(two, { seat_label: "Seat 2" })],
        },
        pool: db.pool,
      });
      expect(result.candidates_created).toBe(1);
    }

    // Each pair is two people and must give two profiles.
    const twoPeople: [Record<string, unknown>, Record<string, unknown>][] = [
      [
        {
          first_name: "David",
          last_name: "Moore",
          display_name: "Moore, David Brent",
        },
        {
          first_name: "David",
          last_name: "Moore",
          display_name: "Moore, David Andrew",
        },
      ],
      [
        {
          first_name: "David",
          last_name: "Moore",
          display_name: "David Alan James Moore",
        },
        {
          first_name: "David",
          last_name: "Moore",
          display_name: "David Alan Paul Moore",
        },
      ],
      [
        {
          first_name: "John",
          last_name: "Smith",
          display_name: "John Smith V",
        },
        {
          first_name: "John",
          last_name: "Smith",
          display_name: "John Smith VI",
        },
      ],
    ];
    for (const [one, two] of twoPeople) {
      const db = fakeDatabase();
      const result = await runManualOfficeholderRosterWrite({
        options: options({ write: false }),
        rawPayload: {
          seats: [newCandidateSeat(one, { seat_label: "Seat 1" }), newCandidateSeat(two, { seat_label: "Seat 2" })],
        },
        pool: db.pool,
      });
      expect(result.candidates_created).toBe(2);
    }
  });

  it("never links a new_candidate to a stored candidate with a different suffix or middle name", async () => {
    const db = fakeDatabase({
      candidates: [
        candidate({
          id: OTHER_CANDIDATE_ID,
          first_name: "Lewis",
          last_name: "Hoggard",
          display_name: "Lewis Canonchet Hoggard III",
        }),
        candidate({
          id: SURVIVING_CANDIDATE_ID,
          first_name: "Mary",
          last_name: "Van Dyke",
          display_name: "Mary Ann Van Dyke",
        }),
      ],
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options({ write: false }),
      rawPayload: {
        seats: [
          newCandidateSeat(
            {
              first_name: "Lewis",
              last_name: "Hoggard",
              display_name: "Lewis Wynne Hoggard",
            },
            { seat_label: "Seat 1" }
          ),
          // A two-word last name is not a middle name: this is the stored person.
          newCandidateSeat(
            {
              first_name: "Mary",
              last_name: "Van Dyke",
              display_name: "Mary Van Dyke",
            },
            { seat_label: "Seat 2" }
          ),
        ],
      },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      candidates_created: 1,
      changes: [
        { candidate_id: null, candidate_action: "created" },
        { candidate_id: SURVIVING_CANDIDATE_ID, candidate_action: "matched" },
      ],
    });
  });

  it("re-runs a payload with two same-name people and matches each to their own stored row", async () => {
    // What the first run stored for the two Paschals.
    const JR_ID = "00000000-0000-4000-8000-0000000001a1";
    const III_ID = "00000000-0000-4000-8000-0000000001a2";
    const db = fakeDatabase({
      candidates: [
        candidate({
          id: JR_ID,
          first_name: "Robert",
          last_name: "Paschal",
          display_name: "Robert Dennis Paschal Jr.",
        }),
        candidate({
          id: III_ID,
          first_name: "Robert",
          last_name: "Paschal",
          display_name: "Robert Dennis Paschal III",
        }),
      ],
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options({ write: false }),
      rawPayload: {
        seats: [
          newCandidateSeat(
            {
              first_name: "Robert",
              last_name: "Paschal",
              display_name: "Robert Dennis Paschal III",
            },
            { seat_label: "Seat 2" }
          ),
          newCandidateSeat(
            {
              first_name: "Robert",
              last_name: "Paschal",
              display_name: "Robert Dennis Paschal Jr.",
            },
            { seat_label: "Seat 1" }
          ),
        ],
      },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      candidates_created: 0,
      changes: [
        { candidate_id: III_ID, candidate_action: "matched" },
        { candidate_id: JR_ID, candidate_action: "matched" },
      ],
    });
  });

  it("matches the candidate it created when the same payload runs again and updates the term", async () => {
    // What the first run stored: the created candidate and their term.
    const db = fakeDatabase({
      candidates: [candidate(), candidate({ id: NEW_CANDIDATE_ID, ...ALEX_RIVERA })],
      terms: [term({ candidate_id: NEW_CANDIDATE_ID })],
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [newCandidateSeat({ party: "Dem" })] },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      written: true,
      inserted: 0,
      updated: 1,
      closed: 0,
      candidates_created: 0,
      changes: [{ action: "update", candidate_id: NEW_CANDIDATE_ID, candidate_action: "matched" }],
    });
    expect(db.candidateInserts()).toHaveLength(0);
    const writes = db.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.text).toMatch(UPDATE_TERM);
    expect(writes[0]?.values).toEqual([EXISTING_TERM_ID, TERM_END, SOURCE_URL, null]);
    expect(db.sent("COMMIT")).toBe(true);
  });

  it("never matches a deleted, merged, or out-of-state candidate", async () => {
    const db = fakeDatabase({
      candidates: [
        candidate({ id: OTHER_CANDIDATE_ID, ...ALEX_RIVERA, deleted_at: "2026-12-01 00:00:00+00" }),
        candidate({ id: SURVIVING_CANDIDATE_ID, ...ALEX_RIVERA, merged_into_candidate_id: CANDIDATE_ID }),
        candidate({ id: OUT_OF_STATE_CANDIDATE_ID, ...ALEX_RIVERA, state: "SC" }),
      ],
    });

    const result = await runManualOfficeholderRosterWrite({
      options: options(),
      rawPayload: { seats: [newCandidateSeat()] },
      pool: db.pool,
    });

    expect(result).toMatchObject({
      written: true,
      inserted: 1,
      candidates_created: 1,
      changes: [{ candidate_id: NEW_CANDIDATE_ID, candidate_action: "created" }],
    });
    expect(db.candidateInserts()).toHaveLength(1);
    expect(db.writes()[0]?.values[0]).toBe(NEW_CANDIDATE_ID);
  });
});
