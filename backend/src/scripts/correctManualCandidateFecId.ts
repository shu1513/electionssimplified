// Guarded replacement of one wrong stored FEC candidate ID.
//
// The profile writer only ever adds identifiers (mergeIdentifierLists), so a
// mistyped FEC ID can gain a correct neighbour but never leave the row. The
// wrong one then keeps driving finance sync and roll-call matching (live case:
// Tom Emmer stored as H0MN06113, which FEC does not list; the real ID is
// H4MN06087, so the finance summary stayed empty).
//
// Replaces EXACTLY ONE explicitly named ID on ONE explicitly named candidate.
// All of these must hold before the row changes:
// - the candidate exists, is row-locked, and is neither merged nor deleted;
// - the wrong ID is stored on the row;
// - both IDs are for the same office type (H, S or P);
// - no other live candidate holds the right ID (that is a merge question);
// - the source is the FEC page of the right ID. It is appended to
//   profile_sources, and FEC pages of the wrong ID are dropped from there.
//
// Finance rows are keyed by FEC ID, so nothing is moved: run
// candidates:finance:sync for the right ID afterwards. Rows synced under the
// wrong ID stop being read once no candidate carries it.
//
// Local database only. --dry-run executes everything and rolls back.
// Re-running an applied command reports alreadyCorrected.
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { loadProjectEnv } from "../config/env.js";
import { mergeElectionSource } from "./electionSourceUtils.js";
import { requireLocalDatabaseTarget } from "./localDatabaseGuard.js";
import { assertKnownCliFlags } from "./manualCliFlags.js";

export type CorrectFecIdClient = {
  query<T = unknown>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
};

export type CorrectFecIdOptions = {
  candidateId: string;
  wrongFecId: string;
  rightFecId: string;
  sourceUrl: string;
  dryRun: boolean;
};

export type CorrectFecIdResult = {
  alreadyCorrected: boolean;
  dryRun: boolean;
  candidateId: string;
  displayName: string | null;
  fecIds: { old: string[]; new: string[] };
  sourceAppended: boolean;
  sourcesDropped: string[];
};

type CandidateRow = {
  display_name: string | null;
  fec_ids: unknown;
  profile_sources: unknown;
  deleted_at: string | null;
  merged_into_candidate_id: string | null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FEC_ID_RE = /^[HSP][0-9A-Z]{8}$/;

function usage(): string {
  return [
    "Replace one wrong stored FEC candidate ID with the right one.",
    "",
    "Usage:",
    "  npm run manual:candidates:correct-fec-id -- --candidate-id uuid --wrong-fec-id H0XX00000 --right-fec-id H0XX00001 --source-url https://www.fec.gov/data/candidate/H0XX00001/ --reason text [--dry-run]",
  ].join("\n");
}

function normalizeFecId(value: string, label: string): string {
  const normalized = value.trim().toUpperCase();
  if (!FEC_ID_RE.test(normalized)) {
    throw new Error(`${label} is not an FEC candidate ID: ${value}`);
  }
  return normalized;
}

function assertFecSourceFor(sourceUrl: string, fecId: string): void {
  const url = new URL(sourceUrl);
  const isFecHost = url.hostname === "fec.gov" || url.hostname === "www.fec.gov";
  if (url.protocol !== "https:" || !isFecHost || !url.pathname.toUpperCase().split("/").includes(fecId)) {
    throw new Error(`--source-url must be the https://www.fec.gov page of ${fecId}`);
  }
}

function isFecPageOf(sourceUrl: string, fecId: string): boolean {
  try {
    assertFecSourceFor(sourceUrl, fecId);
    return true;
  } catch {
    return false;
  }
}

export async function runCorrectFecId(
  client: CorrectFecIdClient,
  options: CorrectFecIdOptions
): Promise<CorrectFecIdResult> {
  const candidateId = options.candidateId.toLowerCase();
  const wrongFecId = normalizeFecId(options.wrongFecId, "--wrong-fec-id");
  const rightFecId = normalizeFecId(options.rightFecId, "--right-fec-id");
  if (wrongFecId === rightFecId) throw new Error("--wrong-fec-id and --right-fec-id are the same");
  if (wrongFecId[0] !== rightFecId[0]) {
    throw new Error(`${wrongFecId} and ${rightFecId} are for different office types`);
  }
  assertFecSourceFor(options.sourceUrl, rightFecId);

  await client.query("BEGIN");
  try {
    const candidateResult = await client.query<CandidateRow>(
      `
        SELECT display_name, fec_ids, profile_sources, deleted_at::text, merged_into_candidate_id
        FROM public.candidates
        WHERE id = $1::uuid
        FOR UPDATE
      `,
      [candidateId]
    );
    const candidate = candidateResult.rows[0];
    if (!candidate) throw new Error(`Candidate not found: ${candidateId}`);
    if (candidate.merged_into_candidate_id) {
      throw new Error(
        `Candidate ${candidateId} is merged into ${candidate.merged_into_candidate_id}; correct the surviving row`
      );
    }
    if (candidate.deleted_at) throw new Error(`Candidate ${candidateId} is soft-deleted`);

    const oldIds = Array.isArray(candidate.fec_ids)
      ? candidate.fec_ids.filter((value): value is string => typeof value === "string")
      : [];
    const normalizedOldIds = oldIds.map((value) => value.trim().toUpperCase());
    const alreadyCorrected = !normalizedOldIds.includes(wrongFecId) && normalizedOldIds.includes(rightFecId);
    if (!alreadyCorrected && !normalizedOldIds.includes(wrongFecId)) {
      throw new Error(`Candidate ${candidateId} does not carry ${wrongFecId}; stored: ${oldIds.join(", ") || "none"}`);
    }

    const holder = await client.query<{ id: string }>(
      `
        SELECT other.id
        FROM public.candidates AS other
        CROSS JOIN LATERAL jsonb_array_elements_text(other.fec_ids) AS fec_id(value)
        WHERE other.id <> $1::uuid
          AND other.deleted_at IS NULL
          AND other.merged_into_candidate_id IS NULL
          AND upper(trim(fec_id.value)) = $2
        LIMIT 1
      `,
      [candidateId, rightFecId]
    );
    if (holder.rows[0]) {
      throw new Error(
        `Candidate ${holder.rows[0].id} already carries ${rightFecId}. If the two rows are the same person, use manual:candidates:merge`
      );
    }

    const newIds = [...new Set(normalizedOldIds.map((value) => (value === wrongFecId ? rightFecId : value)))];
    const { sources: mergedSources, appended: sourceAppended } = mergeElectionSource(
      candidate.profile_sources,
      options.sourceUrl
    );
    const sourcesDropped = mergedSources.filter((source) => isFecPageOf(source, wrongFecId));
    const sources = mergedSources.filter((source) => !sourcesDropped.includes(source));

    if (!alreadyCorrected || sourceAppended || sourcesDropped.length > 0) {
      await client.query(
        `
          UPDATE public.candidates
          SET fec_ids = $2::jsonb, profile_sources = $3::jsonb, updated_at = now()
          WHERE id = $1::uuid
        `,
        [candidateId, JSON.stringify(newIds), JSON.stringify(sources)]
      );
    }

    await client.query(options.dryRun ? "ROLLBACK" : "COMMIT");
    return {
      alreadyCorrected,
      dryRun: options.dryRun,
      candidateId,
      displayName: candidate.display_name,
      fecIds: { old: oldIds, new: newIds },
      sourceAppended,
      sourcesDropped,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

function requireFlag(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index < 0 ? undefined : process.argv[index + 1]?.trim();
  if (!value || value.startsWith("--")) throw new Error(`Missing ${name}.\n${usage()}`);
  return value;
}

async function main(): Promise<void> {
  assertKnownCliFlags("manual:candidates:correct-fec-id", process.argv.slice(2), [
    { name: "--candidate-id", value: "space" },
    { name: "--wrong-fec-id", value: "space" },
    { name: "--right-fec-id", value: "space" },
    { name: "--source-url", value: "space" },
    { name: "--reason", value: "space" },
    { name: "--dry-run", value: "none" },
  ]);
  loadProjectEnv();

  const candidateId = requireFlag("--candidate-id");
  if (!UUID_RE.test(candidateId)) throw new Error(`Invalid --candidate-id: ${candidateId}`);
  const reason = requireFlag("--reason");
  if (reason.length < 20) throw new Error("--reason must explain the correction in at least 20 characters");
  const options: CorrectFecIdOptions = {
    candidateId,
    wrongFecId: requireFlag("--wrong-fec-id"),
    rightFecId: requireFlag("--right-fec-id"),
    sourceUrl: requireFlag("--source-url"),
    dryRun: process.argv.includes("--dry-run"),
  };

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required for manual FEC ID correction");
  requireLocalDatabaseTarget(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    console.log(JSON.stringify({ ...(await runCorrectFecId(client, options)), reason }, null, 2));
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
