// Guarded correction of who advanced from a certified primary: swaps ONE
// advancing candidate for another, by id.
//
// The certified count can be right while its reading is wrong. Live
// 2026-12-23: Honolulu Council District IV's second-place primary finisher
// was ruled ineligible after the count was certified, so the third-place
// finisher went on to November. manual:election-results:write cannot record
// that without an official page it can fetch, and the count's own source
// does not mention the ruling.
//
// What changes, in one transaction:
// - the certified election_results row's winners list: the ineligible
//   candidate's entry is replaced;
// - the two candidate_elections statuses: 'advanced' <-> 'lost';
// - raw_result.corrections gains an entry with the previous winners, the
//   reason and the evidence (its source type is recorded as given, so a news
//   report is never presented as official).
//
// The vote notes, source_url, source_type, attempt counters and checked
// timestamps stay as they were. No URL is fetched and no notification is
// created.
//
// Guard rails, all of which must pass before anything is written:
// - office race with a certified, fully matched 'advanced' result;
// - the outgoing candidate is a listed winner with status 'advanced', the
//   incoming one is not listed and has status 'lost';
// - the incoming candidate is linked to a later election for the same office
//   and district, and the outgoing one is not, so the correction agrees with
//   the race that followed;
// - local-database guard, --dry-run (executes everything and rolls back).
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { loadProjectEnv } from "../config/env.js";
import { requireLocalDatabaseTarget } from "./localDatabaseGuard.js";
import { assertKnownCliFlags } from "./manualCliFlags.js";

type QueryResultLike<T> = { rows: T[]; rowCount?: number | null };

export type CorrectAdvancingClient = {
  query<T = unknown>(text: string, values?: unknown[]): Promise<QueryResultLike<T>>;
};

const SOURCE_TYPES = ["official", "news", "other"] as const;
type SourceType = (typeof SOURCE_TYPES)[number];

export type CorrectAdvancingOptions = {
  electionId: string;
  outCandidateId: string;
  inCandidateId: string;
  reason: string;
  sourceUrl: string;
  sourceType: SourceType;
  dryRun: boolean;
};

type Winner = {
  candidate_id?: string | null;
  candidate_election_id?: string | null;
  candidate_name: string;
  party?: string | null;
};

export type CorrectAdvancingResult = {
  action: "corrected";
  dryRun: boolean;
  electionId: string;
  electionTitle: string;
  electionDate: string;
  resultId: string;
  previousWinners: Winner[];
  winners: Winner[];
};

type ElectionRow = {
  official_ballot_title: string;
  election_date: string;
  race_type: string;
  office_id: string | null;
  district_id: string;
};

type ResultRow = { id: string; outcome: string; match_status: string; winners: Winner[] };

type LinkRow = { id: string; candidate_id: string; status: string; name: string; party: string | null };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function usage(): string {
  return [
    "Swap one wrongly recorded advancing candidate on a certified primary result.",
    "",
    "Usage:",
    "  npm run manual:election-results:correct-advancing -- --election-id uuid \\",
    "      --out-candidate-id uuid --in-candidate-id uuid --reason text \\",
    "      --source-url https://... --source-type official|news|other [--dry-run]",
    "",
    "The vote count and its source are kept. The source URL is recorded, not fetched.",
  ].join("\n");
}

function requireFlag(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index < 0 ? undefined : process.argv[index + 1];
  if (!value?.trim() || value.startsWith("--")) {
    throw new Error(`Missing ${name}.\n${usage()}`);
  }
  return value.trim();
}

export async function runCorrectAdvancingCandidates(
  client: CorrectAdvancingClient,
  options: CorrectAdvancingOptions
): Promise<CorrectAdvancingResult> {
  const electionId = options.electionId.toLowerCase();
  const outId = options.outCandidateId.toLowerCase();
  const inId = options.inCandidateId.toLowerCase();
  const { dryRun } = options;
  if (outId === inId) throw new Error("The outgoing and incoming candidates are the same");

  await client.query("BEGIN");
  try {
    const election = (
      await client.query<ElectionRow>(
        `
          SELECT official_ballot_title, election_date::text AS election_date, race_type, office_id, district_id
          FROM public.elections
          WHERE id = $1::uuid
          FOR UPDATE
        `,
        [electionId]
      )
    ).rows[0];
    if (!election) throw new Error(`Election not found: ${electionId}`);
    if (election.race_type !== "office" || !election.office_id) {
      throw new Error(`Election ${electionId} is not an office race with a known office.`);
    }

    const result = (
      await client.query<ResultRow>(
        `
          SELECT id, outcome, match_status, winners
          FROM public.election_results
          WHERE election_id = $1::uuid AND pass_type = 'certified' AND result_status = 'certified'
          FOR UPDATE
        `,
        [electionId]
      )
    ).rows[0];
    if (!result) throw new Error(`Election ${electionId} has no certified result to correct.`);
    if (result.outcome !== "advanced" || result.match_status !== "matched") {
      throw new Error(
        `The certified result is '${result.outcome}' / '${result.match_status}'; only a fully matched 'advanced' result can be corrected here.`
      );
    }

    const links = (
      await client.query<LinkRow>(
        `
          SELECT ce.id, ce.candidate_id, ce.status, c.party,
                 coalesce(c.display_name, concat_ws(' ', c.first_name, c.last_name)) AS name
          FROM public.candidate_elections ce
          JOIN public.candidates c ON c.id = ce.candidate_id
          WHERE ce.election_id = $1::uuid AND ce.candidate_id = ANY($2::uuid[])
          FOR UPDATE OF ce
        `,
        [electionId, [outId, inId]]
      )
    ).rows;
    const outLink = links.find((link) => link.candidate_id === outId);
    const inLink = links.find((link) => link.candidate_id === inId);
    if (!outLink) throw new Error(`Candidate ${outId} is not linked to election ${electionId}.`);
    if (!inLink) throw new Error(`Candidate ${inId} is not linked to election ${electionId}.`);
    if (outLink.status !== "advanced") {
      throw new Error(`${outLink.name} has status '${outLink.status}', not 'advanced'; nothing was changed.`);
    }
    if (inLink.status !== "lost") {
      throw new Error(`${inLink.name} has status '${inLink.status}', not 'lost'; nothing was changed.`);
    }

    const names = (winner: Winner, link: LinkRow) =>
      winner.candidate_election_id === link.id || winner.candidate_id === link.candidate_id;
    if (result.winners.filter((winner) => names(winner, outLink)).length !== 1) {
      throw new Error(`${outLink.name} is not listed exactly once among the result's advancing candidates.`);
    }
    if (result.winners.some((winner) => names(winner, inLink))) {
      throw new Error(`${inLink.name} is already listed among the result's advancing candidates.`);
    }

    const laterLinks = (
      await client.query<{ candidate_id: string }>(
        `
          SELECT DISTINCT ce.candidate_id
          FROM public.candidate_elections ce
          JOIN public.elections e ON e.id = ce.election_id
          WHERE ce.candidate_id = ANY($1::uuid[])
            AND ce.status <> 'withdrawn'
            AND e.office_id = $2::uuid
            AND e.district_id = $3::uuid
            AND e.election_date > $4::date
            AND e.election_date <= $4::date + interval '1 year'
        `,
        [[outId, inId], election.office_id, election.district_id, election.election_date]
      )
    ).rows.map((row) => row.candidate_id);
    if (!laterLinks.includes(inId)) {
      throw new Error(`${inLink.name} is not on a later election for this office and district; link them there first.`);
    }
    if (laterLinks.includes(outId)) {
      throw new Error(`${outLink.name} is still on a later election for this office and district; resolve that link first.`);
    }

    const winners = result.winners.map((winner) =>
      names(winner, outLink)
        ? {
            party: inLink.party,
            candidate_id: inId,
            candidate_name: inLink.name,
            candidate_election_id: inLink.id,
          }
        : winner
    );
    const correction = {
      previous_winners: result.winners,
      reason: options.reason,
      source_url: options.sourceUrl,
      source_type: options.sourceType,
    };
    const updatedResult = await client.query(
      `
        UPDATE public.election_results
        SET winners = $2::jsonb,
            raw_result = coalesce(raw_result, '{}'::jsonb) || jsonb_build_object(
              'corrections',
              coalesce(raw_result->'corrections', '[]'::jsonb)
                || jsonb_build_array($3::jsonb || jsonb_build_object('corrected_at', now()))
            )
        WHERE id = $1::uuid
      `,
      [result.id, JSON.stringify(winners), JSON.stringify(correction)]
    );
    const updatedLinks = await client.query(
      `
        UPDATE public.candidate_elections
        SET status = CASE WHEN id = $1::uuid THEN 'lost' ELSE 'advanced' END
        WHERE id IN ($1::uuid, $2::uuid)
      `,
      [outLink.id, inLink.id]
    );
    if (updatedResult.rowCount !== 1 || updatedLinks.rowCount !== 2) {
      throw new Error("Unexpected number of rows updated; nothing was changed.");
    }

    await client.query(dryRun ? "ROLLBACK" : "COMMIT");
    return {
      action: "corrected",
      dryRun,
      electionId,
      electionTitle: election.official_ballot_title,
      electionDate: election.election_date,
      resultId: result.id,
      previousWinners: result.winners,
      winners,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function main(): Promise<void> {
  assertKnownCliFlags("manual:election-results:correct-advancing", process.argv.slice(2), [
    { name: "--election-id", value: "space" },
    { name: "--out-candidate-id", value: "space" },
    { name: "--in-candidate-id", value: "space" },
    { name: "--reason", value: "space" },
    { name: "--source-url", value: "space" },
    { name: "--source-type", value: "space" },
    { name: "--dry-run", value: "none" },
  ]);
  loadProjectEnv();

  const electionId = requireFlag("--election-id");
  const outCandidateId = requireFlag("--out-candidate-id");
  const inCandidateId = requireFlag("--in-candidate-id");
  const reason = requireFlag("--reason");
  const sourceUrl = requireFlag("--source-url");
  const sourceTypeValue = requireFlag("--source-type");
  const dryRun = process.argv.includes("--dry-run");
  for (const [name, value] of [
    ["--election-id", electionId],
    ["--out-candidate-id", outCandidateId],
    ["--in-candidate-id", inCandidateId],
  ] as const) {
    if (!UUID_RE.test(value)) throw new Error(`Invalid ${name}: ${value}`);
  }
  if (reason.length < 20) throw new Error("--reason must explain the correction in at least 20 characters");
  if (new URL(sourceUrl).protocol !== "https:") throw new Error("--source-url must use HTTPS");
  const sourceType = SOURCE_TYPES.find((type) => type === sourceTypeValue);
  if (!sourceType) throw new Error(`--source-type must be one of ${SOURCE_TYPES.join(", ")}`);

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required for the advancing-candidate correction");
  requireLocalDatabaseTarget(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    const result = await runCorrectAdvancingCandidates(client, {
      electionId,
      outCandidateId,
      inCandidateId,
      reason,
      sourceUrl,
      sourceType,
      dryRun,
    });
    console.log(JSON.stringify({ ...result, reason, sourceUrl, sourceType }, null, 2));
  } finally {
    client.release();
    await pool.end();
  }
}

const entrypoint = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (entrypoint === import.meta.url) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
