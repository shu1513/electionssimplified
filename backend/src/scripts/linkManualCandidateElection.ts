// Guarded single-link creation: puts an EXISTING candidate on an existing
// election by id, for a race research missed them on.
//
// manual:candidate-profile:write cannot do this safely for a finished
// contest: written through the earlier race it resets that link's outcome to
// 'declared', and written to the later race it can mint a second profile when
// the first one has no unique identifier to match on (live 2026-12-23:
// Honolulu Council District IV, whose second-place primary finisher was ruled
// ineligible, so the third-place finisher went on to November).
//
// Guard rails, all of which must pass before the row is written:
// - the candidate exists and was not merged into another profile;
// - the election exists, is an office race and has no certified result (a
//   'declared' link added after certification would never get its outcome);
// - the pair is not linked yet, so an existing status is never touched;
// - the candidate is already linked to another election for the SAME office
//   and district, which is what shows the id names the right person;
// - local-database guard, single transaction, --dry-run (executes everything
//   and rolls back).
//
// The new link is always 'declared' and no follower notification is created.
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { loadProjectEnv } from "../config/env.js";
import { requireLocalDatabaseTarget } from "./localDatabaseGuard.js";
import { assertKnownCliFlags } from "./manualCliFlags.js";

type QueryResultLike<T> = { rows: T[]; rowCount?: number | null };

export type LinkCandidateElectionClient = {
  query<T = unknown>(text: string, values?: unknown[]): Promise<QueryResultLike<T>>;
};

export type LinkCandidateElectionOptions = {
  candidateId: string;
  electionId: string;
  dryRun: boolean;
};

export type LinkCandidateElectionResult = {
  action: "linked";
  dryRun: boolean;
  linkId: string;
  candidateId: string;
  candidateName: string;
  electionId: string;
  electionTitle: string;
  electionDate: string;
  sameRaceElectionId: string;
};

type CandidateRow = { name: string; merged_into_candidate_id: string | null };

type ElectionRow = {
  official_ballot_title: string;
  election_date: string;
  race_type: string;
  office_id: string | null;
  district_id: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function usage(): string {
  return [
    "Link one existing candidate to one existing election research missed them on.",
    "",
    "Usage:",
    "  npm run manual:candidate-elections:link -- --candidate-id uuid --election-id uuid \\",
    "      --reason text --source-url https://... [--dry-run]",
    "",
    "The candidate must already be linked to another election for the same",
    "office and district. The new link is 'declared'; existing links are never",
    "changed. For a wrong link, use manual:candidate-elections:unlink.",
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

export async function runLinkCandidateElection(
  client: LinkCandidateElectionClient,
  options: LinkCandidateElectionOptions
): Promise<LinkCandidateElectionResult> {
  const candidateId = options.candidateId.toLowerCase();
  const electionId = options.electionId.toLowerCase();
  const { dryRun } = options;

  await client.query("BEGIN");
  try {
    const candidate = (
      await client.query<CandidateRow>(
        `
          SELECT coalesce(display_name, concat_ws(' ', first_name, last_name)) AS name,
                 merged_into_candidate_id
          FROM public.candidates
          WHERE id = $1::uuid
          FOR UPDATE
        `,
        [candidateId]
      )
    ).rows[0];
    if (!candidate) throw new Error(`Candidate not found: ${candidateId}`);
    if (candidate.merged_into_candidate_id) {
      throw new Error(
        `Candidate ${candidateId} was merged into ${candidate.merged_into_candidate_id}; link that profile instead.`
      );
    }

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
      throw new Error(`Election ${electionId} is not an office race with a known office; refusing the link.`);
    }

    const existing = (
      await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM public.candidate_elections WHERE candidate_id = $1::uuid AND election_id = $2::uuid`,
        [candidateId, electionId]
      )
    ).rows[0];
    if (existing) {
      throw new Error(`Already linked: ${existing.id} (status '${existing.status}'); nothing was changed.`);
    }

    const certified = await client.query<{ id: string }>(
      `
        SELECT id
        FROM public.election_results
        WHERE election_id = $1::uuid AND result_status = 'certified'
        LIMIT 1
      `,
      [electionId]
    );
    if (certified.rows[0]) {
      throw new Error(
        `Election ${electionId} already has a certified result, so a new link would stay 'declared'. ` +
          "Resolve the result first (user decision), then re-run."
      );
    }

    const sameRace = (
      await client.query<{ election_id: string }>(
        `
          SELECT ce.election_id
          FROM public.candidate_elections ce
          JOIN public.elections e ON e.id = ce.election_id
          WHERE ce.candidate_id = $1::uuid
            AND e.office_id = $2::uuid
            AND e.district_id = $3::uuid
          ORDER BY e.election_date DESC
          LIMIT 1
        `,
        [candidateId, election.office_id, election.district_id]
      )
    ).rows[0];
    if (!sameRace) {
      throw new Error(
        `Candidate ${candidateId} (${candidate.name}) has no link to another election for this office and district, ` +
          "so nothing here shows they are the right person. Use the roster and profile writers instead."
      );
    }

    const inserted = await client.query<{ id: string }>(
      `
        INSERT INTO public.candidate_elections (candidate_id, election_id)
        VALUES ($1::uuid, $2::uuid)
        RETURNING id
      `,
      [candidateId, electionId]
    );
    const linkId = inserted.rows[0]?.id;
    if (!linkId) throw new Error("The link insert returned no row");

    await client.query(dryRun ? "ROLLBACK" : "COMMIT");
    return {
      action: "linked",
      dryRun,
      linkId,
      candidateId,
      candidateName: candidate.name,
      electionId,
      electionTitle: election.official_ballot_title,
      electionDate: election.election_date,
      sameRaceElectionId: sameRace.election_id,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function main(): Promise<void> {
  assertKnownCliFlags("manual:candidate-elections:link", process.argv.slice(2), [
    { name: "--candidate-id", value: "space" },
    { name: "--election-id", value: "space" },
    { name: "--reason", value: "space" },
    { name: "--source-url", value: "space" },
    { name: "--dry-run", value: "none" },
  ]);
  loadProjectEnv();

  const candidateId = requireFlag("--candidate-id");
  const electionId = requireFlag("--election-id");
  const reason = requireFlag("--reason");
  const sourceUrl = requireFlag("--source-url");
  const dryRun = process.argv.includes("--dry-run");
  for (const [name, value] of [
    ["--candidate-id", candidateId],
    ["--election-id", electionId],
  ] as const) {
    if (!UUID_RE.test(value)) throw new Error(`Invalid ${name}: ${value}`);
  }
  if (reason.length < 20) {
    throw new Error("--reason must explain the missed candidacy in at least 20 characters");
  }
  if (new URL(sourceUrl).protocol !== "https:") throw new Error("--source-url must use HTTPS");

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required for manual candidate-election link");
  requireLocalDatabaseTarget(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    const result = await runLinkCandidateElection(client, { candidateId, electionId, dryRun });
    console.log(JSON.stringify({ ...result, reason, sourceUrl }, null, 2));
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
