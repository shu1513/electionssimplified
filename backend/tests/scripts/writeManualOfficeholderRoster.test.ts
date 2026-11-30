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
const EXISTING_TERM_ID = "00000000-0000-4000-8000-0000000000d1";
const NEW_TERM_ID = "00000000-0000-4000-8000-0000000000d2";
const SOURCE_URL = "https://ncleg.gov/Members/Biography/H/800";

const TERM_START = "2027-01-03T17:00:00.000Z";
const TERM_END = "2029-01-03T17:00:00.000Z";

const INSERT_TERM = /INSERT INTO public\.officeholder_terms/;
const UPDATE_TERM = /UPDATE public\.officeholder_terms/;

type FakeCandidate = {
  id: string;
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

function candidate(overrides: Partial<FakeCandidate> = {}): FakeCandidate {
  return {
    id: CANDIDATE_ID,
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
        return { rows: [{ id: DISTRICT_ID }] };
      }
      if (text.includes("FROM public.candidates")) {
        return { rows: candidates };
      }
      if (text.includes("FOR UPDATE")) {
        return { rows: terms.map((row) => ({ ...row })) };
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
      changes: [{ seat: "seats[0]", action: "insert", candidate_id: CANDIDATE_ID, term_start: TERM_START }],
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

    expect(result).toMatchObject({ written: true, inserted: 1, changes: [{ candidate_id: null }] });
    const writes = db.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.values).toEqual([null, OFFICE_ID, DISTRICT_ID, "", TERM_START, TERM_END, true, SOURCE_URL, null]);
  });
});
