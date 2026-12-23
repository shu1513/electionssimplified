import { describe, expect, it, vi } from "vitest";

import { runLinkCandidateElection } from "../../src/scripts/linkManualCandidateElection.js";

const CANDIDATE_ID = "11111111-1111-4111-8111-111111111111";
const ELECTION_ID = "22222222-2222-4222-8222-222222222222";
const PRIMARY_ID = "33333333-3333-4333-8333-333333333333";
const LINK_ID = "44444444-4444-4444-8444-444444444444";
const OFFICE_ID = "55555555-5555-4555-8555-555555555555";
const DISTRICT_ID = "66666666-6666-4666-8666-666666666666";

const election = {
  official_ballot_title: "Honolulu Councilmember, Dist IV",
  election_date: "2026-11-03",
  race_type: "office",
  office_id: OFFICE_ID,
  district_id: DISTRICT_ID,
};

function buildClient(overrides: Record<string, unknown[]> = {}) {
  const responses: Record<string, unknown[]> = {
    "FROM public.candidates": [{ name: "Tara Malia Gregory", merged_into_candidate_id: null }],
    "FROM public.elections\n": [election],
    "SELECT id, status FROM public.candidate_elections": [],
    "FROM public.election_results": [],
    "JOIN public.elections e": [{ election_id: PRIMARY_ID }],
    "INSERT INTO public.candidate_elections": [{ id: LINK_ID }],
    ...overrides,
  };
  const calls: { text: string; values: unknown[] }[] = [];
  const query = vi.fn(async (text: string, values?: unknown[]) => {
    calls.push({ text, values: values ?? [] });
    const key = Object.keys(responses).find((candidate) => text.includes(candidate));
    return { rows: key ? responses[key]! : [] };
  });
  return { client: { query } as Parameters<typeof runLinkCandidateElection>[0], calls };
}

const options = { candidateId: CANDIDATE_ID, electionId: ELECTION_ID, dryRun: false };

describe("runLinkCandidateElection", () => {
  it("adds one link and touches nothing else", async () => {
    const { client, calls } = buildClient();

    const result = await runLinkCandidateElection(client, options);

    expect(result).toMatchObject({ linkId: LINK_ID, sameRaceElectionId: PRIMARY_ID, dryRun: false });
    const writes = calls.filter((call) => /\b(INSERT|DELETE)\b|UPDATE public/.test(call.text));
    expect(writes).toHaveLength(1);
    expect(writes[0]?.values).toEqual([CANDIDATE_ID, ELECTION_ID]);
    expect(calls.at(-1)?.text).toBe("COMMIT");
  });

  it("rolls back a dry run", async () => {
    const { client, calls } = buildClient();

    await runLinkCandidateElection(client, { ...options, dryRun: true });

    expect(calls.at(-1)?.text).toBe("ROLLBACK");
  });

  it.each([
    ["a missing candidate", { "FROM public.candidates": [] }, /Candidate not found/],
    [
      "a merged profile",
      { "FROM public.candidates": [{ name: "Old", merged_into_candidate_id: PRIMARY_ID }] },
      /was merged into/,
    ],
    ["a missing election", { "FROM public.elections\n": [] }, /Election not found/],
    [
      "a ballot measure",
      { "FROM public.elections\n": [{ ...election, race_type: "ballot_measure", office_id: null }] },
      /not an office race/,
    ],
    [
      "an existing link",
      { "SELECT id, status FROM public.candidate_elections": [{ id: LINK_ID, status: "lost" }] },
      /Already linked/,
    ],
    ["a certified race", { "FROM public.election_results": [{ id: LINK_ID }] }, /certified result/],
    ["a candidate from another race", { "JOIN public.elections e": [] }, /right person/],
  ])("refuses %s", async (_label, overrides, message) => {
    const { client, calls } = buildClient(overrides);

    await expect(runLinkCandidateElection(client, options)).rejects.toThrow(message);

    expect(calls.some((call) => call.text.includes("INSERT"))).toBe(false);
    expect(calls.at(-1)?.text).toBe("ROLLBACK");
  });
});
