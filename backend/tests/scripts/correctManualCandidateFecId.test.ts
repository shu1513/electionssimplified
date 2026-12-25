import { describe, expect, it, vi } from "vitest";

import { runCorrectFecId } from "../../src/scripts/correctManualCandidateFecId.js";

const CANDIDATE_ID = "11111111-1111-4111-8111-111111111111";
const PEER_ID = "22222222-2222-4222-8222-222222222222";
const WRONG = "H0MN06113";
const RIGHT = "H4MN06087";
const SOURCE_URL = `https://www.fec.gov/data/candidate/${RIGHT}/`;

function buildClient(row: Record<string, unknown> | null = {}, holders: unknown[] = []) {
  const calls: { text: string; values: unknown[] }[] = [];
  const query = vi.fn(async (text: string, values?: unknown[]) => {
    calls.push({ text, values: values ?? [] });
    if (text.includes("FOR UPDATE")) {
      return {
        rows: row
          ? [
              {
                display_name: "Tom Emmer",
                fec_ids: [WRONG],
                profile_sources: ["https://example.com/profile"],
                deleted_at: null,
                merged_into_candidate_id: null,
                ...row,
              },
            ]
          : [],
      };
    }
    if (text.includes("AS other")) return { rows: holders };
    return { rows: [] };
  });
  const client = { query } as unknown as Parameters<typeof runCorrectFecId>[0];
  return { client, calls, update: () => calls.find((call) => call.text.includes("UPDATE public.candidates")) };
}

function options(overrides: Partial<Parameters<typeof runCorrectFecId>[1]> = {}) {
  return {
    candidateId: CANDIDATE_ID,
    wrongFecId: WRONG,
    rightFecId: RIGHT,
    sourceUrl: SOURCE_URL,
    dryRun: false,
    ...overrides,
  };
}

describe("runCorrectFecId", () => {
  it("replaces only the wrong ID and appends the FEC source", async () => {
    const { client, calls, update } = buildClient({ fec_ids: ["S2MN00001", "h0mn06113"] });

    const result = await runCorrectFecId(client, options());

    expect(result).toMatchObject({
      alreadyCorrected: false,
      sourceAppended: true,
      fecIds: { new: ["S2MN00001", RIGHT] },
    });
    expect(update()!.values).toEqual([
      CANDIDATE_ID,
      JSON.stringify(["S2MN00001", RIGHT]),
      JSON.stringify(["https://example.com/profile", SOURCE_URL]),
    ]);
    expect(calls.at(-1)!.text).toBe("COMMIT");
  });

  it("does not store the right ID twice when both are present", async () => {
    const { client } = buildClient({ fec_ids: [WRONG, RIGHT] });
    expect((await runCorrectFecId(client, options())).fecIds.new).toEqual([RIGHT]);
  });

  it("drops FEC pages of the wrong ID from the sources and keeps the rest", async () => {
    const stale = `https://www.fec.gov/data/candidate/${WRONG}/?cycle=2026`;
    const { client, update } = buildClient({ profile_sources: ["https://example.com/profile", stale] });

    const result = await runCorrectFecId(client, options());

    expect(result.sourcesDropped).toEqual([stale]);
    expect(update()!.values[2]).toBe(JSON.stringify(["https://example.com/profile", SOURCE_URL]));
  });

  it("rolls back a dry run", async () => {
    const { client, calls } = buildClient();
    await runCorrectFecId(client, options({ dryRun: true }));
    expect(calls.at(-1)!.text).toBe("ROLLBACK");
    expect(calls.some((call) => call.text === "COMMIT")).toBe(false);
  });

  it("reports an already corrected row without rewriting it", async () => {
    const { client, update } = buildClient({ fec_ids: [RIGHT], profile_sources: [SOURCE_URL] });
    expect((await runCorrectFecId(client, options())).alreadyCorrected).toBe(true);
    expect(update()).toBeUndefined();
  });

  it.each([
    ["a missing candidate", null, [], /not found/],
    ["a merged candidate", { merged_into_candidate_id: PEER_ID }, [], /merged into/],
    ["a deleted candidate", { deleted_at: "2026-01-01" }, [], /soft-deleted/],
    ["a row without the wrong ID", { fec_ids: ["H0MN00001"] }, [], /does not carry/],
    ["a right ID held by someone else", {}, [{ id: PEER_ID }], /already carries/],
  ])("refuses %s", async (_label, row, holders, message) => {
    const { client, calls, update } = buildClient(row, holders);
    await expect(runCorrectFecId(client, options())).rejects.toThrow(message);
    expect(update()).toBeUndefined();
    expect(calls.at(-1)!.text).toBe("ROLLBACK");
  });

  it.each([
    [{ rightFecId: "S4MN06087" }, /different office types/],
    [{ rightFecId: WRONG }, /are the same/],
    [{ rightFecId: "H4MN" }, /not an FEC candidate ID/],
    [{ sourceUrl: `https://www.fec.gov/data/candidate/${WRONG}/` }, /must be the/],
    [{ sourceUrl: `https://example.com/${RIGHT}/` }, /must be the/],
  ])("refuses bad input %j before touching the database", async (overrides, message) => {
    const { client, calls } = buildClient();
    await expect(runCorrectFecId(client, options(overrides))).rejects.toThrow(message);
    expect(calls).toHaveLength(0);
  });
});
