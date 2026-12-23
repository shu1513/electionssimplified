import { describe, expect, it, vi } from "vitest";

import { runCorrectAdvancingCandidates } from "../../src/scripts/correctManualAdvancingCandidates.js";

const ELECTION_ID = "11111111-1111-4111-8111-111111111111";
const OUT_ID = "22222222-2222-4222-8222-222222222222";
const IN_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_ID = "44444444-4444-4444-8444-444444444444";
const OUT_LINK = "55555555-5555-4555-8555-555555555555";
const IN_LINK = "66666666-6666-4666-8666-666666666666";
const RESULT_ID = "77777777-7777-4777-8777-777777777777";

const election = {
  official_ballot_title: "Honolulu Councilmember, Dist IV",
  election_date: "2026-08-08",
  race_type: "office",
  office_id: "88888888-8888-4888-8888-888888888888",
  district_id: "99999999-9999-4999-8999-999999999999",
};
const first = { party: "Nonpartisan", candidate_id: OTHER_ID, candidate_name: "Trevor Ozawa", candidate_election_id: "x" };
const second = { party: "Nonpartisan", candidate_id: OUT_ID, candidate_name: "Tommy Waters", candidate_election_id: OUT_LINK };
const third = { party: "Nonpartisan", candidate_id: IN_ID, candidate_name: "Tara Malia Gregory", candidate_election_id: IN_LINK };
const result = { id: RESULT_ID, outcome: "advanced", match_status: "matched", winners: [first, second] };
const outLink = { id: OUT_LINK, candidate_id: OUT_ID, status: "advanced", name: "Tommy Waters", party: "Nonpartisan" };
const inLink = { id: IN_LINK, candidate_id: IN_ID, status: "lost", name: "Tara Malia Gregory", party: "Nonpartisan" };

const ELECTION = "FROM public.elections\n";
const RESULT = "FROM public.election_results";
const LINKS = "JOIN public.candidates c";
const LATER = "SELECT DISTINCT ce.candidate_id";

function buildClient(overrides: Record<string, unknown[]> = {}, linkRowCount = 2) {
  const responses: Record<string, unknown[]> = {
    [ELECTION]: [election],
    [RESULT]: [result],
    [LINKS]: [outLink, inLink],
    [LATER]: [{ candidate_id: IN_ID }],
    ...overrides,
  };
  const calls: { text: string; values: unknown[] }[] = [];
  const query = vi.fn(async (text: string, values?: unknown[]) => {
    calls.push({ text, values: values ?? [] });
    if (text.includes("UPDATE public.election_results")) return { rows: [], rowCount: 1 };
    if (text.includes("UPDATE public.candidate_elections")) return { rows: [], rowCount: linkRowCount };
    const key = Object.keys(responses).find((candidate) => text.includes(candidate));
    return { rows: key ? responses[key]! : [] };
  });
  return { client: { query } as Parameters<typeof runCorrectAdvancingCandidates>[0], calls };
}

const options = {
  electionId: ELECTION_ID,
  outCandidateId: OUT_ID,
  inCandidateId: IN_ID,
  reason: "Ruled ineligible after the count was certified",
  sourceUrl: "https://example.org/ruling",
  sourceType: "news" as const,
  dryRun: false,
};

const writesIn = (calls: { text: string; values: unknown[] }[]) =>
  calls.filter((call) => /\b(INSERT|DELETE)\b|UPDATE public/.test(call.text));

describe("runCorrectAdvancingCandidates", () => {
  it("swaps the winner entry and both statuses, and nothing else", async () => {
    const { client, calls } = buildClient();

    const outcome = await runCorrectAdvancingCandidates(client, options);

    expect(outcome.winners).toEqual([first, third]);
    const [resultWrite, linkWrite, ...others] = writesIn(calls);
    expect(others).toEqual([]);
    expect(resultWrite?.values[0]).toBe(RESULT_ID);
    expect(JSON.parse(resultWrite?.values[1] as string)).toEqual([first, third]);
    expect(resultWrite?.text).not.toMatch(/source_url|source_type|retrieved_at/);
    expect(linkWrite?.values).toEqual([OUT_LINK, IN_LINK]);
    expect(calls.at(-1)?.text).toBe("COMMIT");
  });

  it("keeps the previous winners and the evidence with its true source type", async () => {
    const { client, calls } = buildClient();

    await runCorrectAdvancingCandidates(client, options);

    expect(JSON.parse(writesIn(calls)[0]?.values[2] as string)).toEqual({
      previous_winners: [first, second],
      reason: options.reason,
      source_url: options.sourceUrl,
      source_type: "news",
    });
  });

  it("rolls back a dry run", async () => {
    const { client, calls } = buildClient();

    await runCorrectAdvancingCandidates(client, { ...options, dryRun: true });

    expect(calls.at(-1)?.text).toBe("ROLLBACK");
  });

  it("rolls back when an update misses a row", async () => {
    const { client, calls } = buildClient({}, 1);

    await expect(runCorrectAdvancingCandidates(client, options)).rejects.toThrow(/Unexpected number of rows/);

    expect(calls.at(-1)?.text).toBe("ROLLBACK");
  });

  it.each([
    ["a missing election", { [ELECTION]: [] }, /Election not found/],
    ["a ballot measure", { [ELECTION]: [{ ...election, race_type: "ballot_measure" }] }, /not an office race/],
    ["a race without a certified result", { [RESULT]: [] }, /no certified result/],
    ["a race someone won outright", { [RESULT]: [{ ...result, outcome: "won" }] }, /only a fully matched 'advanced'/],
    ["a partly matched result", { [RESULT]: [{ ...result, match_status: "partial" }] }, /only a fully matched/],
    ["an unlinked outgoing candidate", { [LINKS]: [inLink] }, /is not linked/],
    ["an unlinked incoming candidate", { [LINKS]: [outLink] }, /is not linked/],
    ["an outgoing candidate who did not advance", { [LINKS]: [{ ...outLink, status: "lost" }, inLink] }, /not 'advanced'/],
    ["an incoming candidate who withdrew", { [LINKS]: [outLink, { ...inLink, status: "withdrawn" }] }, /not 'lost'/],
    ["an outgoing candidate missing from the winners", { [RESULT]: [{ ...result, winners: [first] }] }, /exactly once/],
    ["an incoming candidate already listed", { [RESULT]: [{ ...result, winners: [second, third] }] }, /already listed/],
    ["an incoming candidate missing from the later race", { [LATER]: [] }, /link them there first/],
    [
      "an outgoing candidate still on the later race",
      { [LATER]: [{ candidate_id: IN_ID }, { candidate_id: OUT_ID }] },
      /still on a later election/,
    ],
  ])("refuses %s", async (_label, overrides, message) => {
    const { client, calls } = buildClient(overrides);

    await expect(runCorrectAdvancingCandidates(client, options)).rejects.toThrow(message);

    expect(writesIn(calls)).toEqual([]);
    expect(calls.at(-1)?.text).toBe("ROLLBACK");
  });
});
