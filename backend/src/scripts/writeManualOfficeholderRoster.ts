import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Pool, type PoolClient } from "pg";

import { loadProjectEnv } from "../config/env.js";
import {
  parseOfficeholderRosterPayload,
  type OfficeholderRosterSeat,
} from "../contracts/officeholderRosterPayloadContract.js";
import { requireLocalDatabaseTarget } from "./localDatabaseGuard.js";
import { assertKnownCliFlags } from "./manualCliFlags.js";

// Manual (no AI provider) writer for who holds each seat today
// (public.officeholder_terms). One payload is one transaction: any error
// fails the whole payload.
//
// Seats are applied in payload order. For each one:
//   - same seat, same term_start, same holder already stored: refresh
//     term_end, source_url and verified_at (safe to re-run). If the payload
//     also lists a later term for the seat that starts inside this one, the
//     refreshed term ends where that one starts, as it did after the first
//     run;
//   - otherwise, a stored term that started earlier and is still running at
//     the new term_start is closed at that instant, and the new term is
//     inserted;
//   - any other overlap with a stored term is an error.
//
// Without --write nothing is written: the seat rows are read, the same
// decisions are made in memory, and the plan is printed.

export type ManualOfficeholderRosterScriptOptions = {
  file: string;
  write: boolean;
};

export type OfficeholderRosterChange = {
  // Position in the payload, e.g. "seats[0]".
  seat: string;
  action: "insert" | "update";
  office_id: string;
  district_id: string;
  seat_label: string;
  candidate_id: string | null;
  term_start: string;
  // The term_end stored for this row; see termEndBeforePayloadSuccessor.
  term_end: string;
  // The outgoing term this insert closed at term_start, if any.
  closed: { candidate_id: string | null; term_start: string } | null;
};

export type ManualOfficeholderRosterWriteResult = {
  written: boolean;
  inserted: number;
  updated: number;
  closed: number;
  changes: OfficeholderRosterChange[];
};

type SeatTermRow = {
  // null = planned earlier in this dry run; not in the database.
  id: string | null;
  candidate_id: string | null;
  term_start: string;
  term_end: string;
};

type CandidateCheckRow = {
  id: string;
  merged_into_candidate_id: string | null;
  deleted_at: string | null;
};

function usage(): string {
  return [
    "Usage:",
    "  npm run manual:officeholder-roster:write -- --file payload.json [--write]",
    "",
    "Without --write this is a dry run: it validates the payload and prints what would change.",
    "",
    "Payload shape:",
    '  { "seats": [ { "office_id": "uuid", "district_id": "uuid", "seat_label": "", "candidate_id": "uuid",',
    '                 "term_start": "2027-01-01", "term_end": "2029-01-01", "source_url": "https://..." } ] }',
    '  Use "vacancy": true instead of candidate_id for a confirmed vacancy.',
    "",
    "See backend/src/contracts/officeholderRosterPayloadContract.ts.",
  ].join("\n");
}

function readValueFlag(args: readonly string[], name: string): string | null {
  const prefix = `${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline) {
    const value = inline.slice(prefix.length);
    if (value.trim().length === 0) {
      throw new Error(`Missing value for ${name}.\n${usage()}`);
    }
    return value;
  }

  const index = args.indexOf(name);
  if (index >= 0) {
    const value = args[index + 1];
    if (!value || value.startsWith("--") || value.trim().length === 0) {
      throw new Error(`Missing value for ${name}.\n${usage()}`);
    }
    return value;
  }

  return null;
}

function readBooleanFlag(args: readonly string[], name: string): boolean {
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline) {
    throw new Error(`Boolean flag must not include a value: ${name}`);
  }
  const index = args.indexOf(name);
  if (index < 0) {
    return false;
  }
  const next = args[index + 1];
  if (next && !next.startsWith("--")) {
    throw new Error(`Boolean flag must not include a value: ${name}`);
  }
  return true;
}

export function parseManualOfficeholderRosterScriptArgs(
  args: readonly string[]
): ManualOfficeholderRosterScriptOptions {
  const file = readValueFlag(args, "--file")?.trim() ?? "";
  if (file.length === 0) {
    throw new Error(`Missing --file.\n${usage()}`);
  }
  return {
    file,
    write: readBooleanFlag(args, "--write"),
  };
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required for manual officeholder roster write`);
  }
  return value;
}

function uniqueIds(ids: readonly (string | null)[]): string[] {
  return [...new Set(ids.filter((id): id is string => id !== null))];
}

async function assertReferencesExist(client: PoolClient, seats: readonly OfficeholderRosterSeat[]): Promise<void> {
  const offices = await client.query<{ id: string }>(
    `
      SELECT id::text AS id
      FROM public.offices
      WHERE id = ANY($1::uuid[])
    `,
    [uniqueIds(seats.map((seat) => seat.office_id))]
  );
  const districts = await client.query<{ id: string }>(
    `
      SELECT id::text AS id
      FROM public.districts
      WHERE id = ANY($1::uuid[])
    `,
    [uniqueIds(seats.map((seat) => seat.district_id))]
  );
  const candidates = await client.query<CandidateCheckRow>(
    `
      SELECT
        id::text AS id,
        merged_into_candidate_id::text AS merged_into_candidate_id,
        deleted_at::text AS deleted_at
      FROM public.candidates
      WHERE id = ANY($1::uuid[])
    `,
    [uniqueIds(seats.map((seat) => seat.candidate_id))]
  );

  const officeIds = new Set(offices.rows.map((row) => row.id));
  const districtIds = new Set(districts.rows.map((row) => row.id));
  const candidatesById = new Map(candidates.rows.map((row) => [row.id, row]));

  const problems: string[] = [];
  seats.forEach((seat, index) => {
    const label = `seats[${index}]`;
    if (!officeIds.has(seat.office_id)) {
      problems.push(`${label} office_id ${seat.office_id} not found in public.offices`);
    }
    if (!districtIds.has(seat.district_id)) {
      problems.push(`${label} district_id ${seat.district_id} not found in public.districts`);
    }
    if (seat.candidate_id) {
      const candidate = candidatesById.get(seat.candidate_id);
      if (!candidate) {
        problems.push(`${label} candidate_id ${seat.candidate_id} not found in public.candidates`);
      } else if (candidate.merged_into_candidate_id) {
        problems.push(
          `${label} candidate_id ${seat.candidate_id} was merged into ${candidate.merged_into_candidate_id}; use the surviving candidate`
        );
      } else if (candidate.deleted_at) {
        problems.push(`${label} candidate_id ${seat.candidate_id} is deleted`);
      }
    }
  });

  if (problems.length > 0) {
    throw new Error(`Officeholder roster payload failed database checks: ${problems.join("; ")}`);
  }
}

async function lockSeatTerms(client: PoolClient, seat: OfficeholderRosterSeat): Promise<SeatTermRow[]> {
  // Instants come back as UTC ISO strings, the same form the contract emits.
  const result = await client.query<SeatTermRow>(
    `
      SELECT
        id::text AS id,
        candidate_id::text AS candidate_id,
        to_char(term_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS term_start,
        to_char(term_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS term_end
      FROM public.officeholder_terms
      WHERE office_id = $1::uuid
        AND district_id = $2::uuid
        AND seat_label = $3
      FOR UPDATE
    `,
    [seat.office_id, seat.district_id, seat.seat_label]
  );
  return result.rows;
}

// The term_end to keep on a stored row when its payload entry runs again.
// When the payload also lists a later term for the same seat that starts
// inside this one (a holder's full term plus a mid-term successor), the first
// run closed this row at the successor's term_start. A re-run must keep that
// close instead of stretching the row back over the successor.
function termEndBeforePayloadSuccessor(
  seat: OfficeholderRosterSeat,
  seats: readonly OfficeholderRosterSeat[]
): string {
  const start = Date.parse(seat.term_start);
  let termEnd = seat.term_end;
  for (const other of seats) {
    if (
      other.office_id === seat.office_id &&
      other.district_id === seat.district_id &&
      other.seat_label === seat.seat_label &&
      Date.parse(other.term_start) > start &&
      Date.parse(other.term_start) < Date.parse(termEnd)
    ) {
      termEnd = other.term_start;
    }
  }
  return termEnd;
}

async function applySeat(input: {
  client: PoolClient;
  seat: OfficeholderRosterSeat;
  label: string;
  // The whole payload, to find later terms for the same seat.
  seats: readonly OfficeholderRosterSeat[];
  // The seat's terms as of this point in the payload; kept in step with what
  // this run wrote (or, in a dry run, would have written).
  terms: SeatTermRow[];
  write: boolean;
}): Promise<OfficeholderRosterChange> {
  const { client, seat, label, seats, terms, write } = input;
  const start = Date.parse(seat.term_start);

  const same = terms.find(
    (term) => Date.parse(term.term_start) === start && term.candidate_id === seat.candidate_id
  );
  const termEnd = same ? termEndBeforePayloadSuccessor(seat, seats) : seat.term_end;
  const end = Date.parse(termEnd);

  const outgoing = same
    ? undefined
    : terms.find((term) => Date.parse(term.term_start) < start && Date.parse(term.term_end) > start);
  const conflict = terms.find(
    (term) =>
      term !== same &&
      term !== outgoing &&
      Date.parse(term.term_start) < end &&
      Date.parse(term.term_end) > start
  );
  if (conflict) {
    throw new Error(
      `${label} overlaps an existing term for the same seat ` +
        `(term ${conflict.id ?? "from this payload"}, holder ${conflict.candidate_id ?? "vacancy"}, ` +
        `${conflict.term_start} to ${conflict.term_end}); fix that row or the payload dates`
    );
  }

  const change = {
    seat: label,
    office_id: seat.office_id,
    district_id: seat.district_id,
    seat_label: seat.seat_label,
    candidate_id: seat.candidate_id,
    term_start: seat.term_start,
    term_end: termEnd,
  };

  if (same) {
    if (write) {
      await client.query(
        `
          UPDATE public.officeholder_terms
          SET
            term_end = $2::timestamptz,
            source_url = $3,
            verified_at = COALESCE($4::timestamptz, now()),
            updated_at = now()
          WHERE id = $1::uuid
        `,
        [same.id, termEnd, seat.source_url, seat.verified_at]
      );
    }
    same.term_end = termEnd;
    return { ...change, action: "update", closed: null };
  }

  if (outgoing) {
    // Close before insert: the exclusion constraint is checked per statement.
    if (write) {
      await client.query(
        `
          UPDATE public.officeholder_terms
          SET
            term_end = $2::timestamptz,
            updated_at = now()
          WHERE id = $1::uuid
        `,
        [outgoing.id, seat.term_start]
      );
    }
    outgoing.term_end = seat.term_start;
  }

  let id: string | null = null;
  if (write) {
    const inserted = await client.query<{ id: string }>(
      `
        INSERT INTO public.officeholder_terms
          (candidate_id, office_id, district_id, seat_label, term_start, term_end, is_vacancy, source_url, verified_at)
        VALUES
          ($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz, $6::timestamptz, $7, $8, COALESCE($9::timestamptz, now()))
        RETURNING id::text AS id
      `,
      [
        seat.candidate_id,
        seat.office_id,
        seat.district_id,
        seat.seat_label,
        seat.term_start,
        seat.term_end,
        seat.candidate_id === null,
        seat.source_url,
        seat.verified_at,
      ]
    );
    id = inserted.rows[0]?.id ?? null;
  }
  terms.push({ id, candidate_id: seat.candidate_id, term_start: seat.term_start, term_end: seat.term_end });

  return {
    ...change,
    action: "insert",
    closed: outgoing ? { candidate_id: outgoing.candidate_id, term_start: outgoing.term_start } : null,
  };
}

export async function runManualOfficeholderRosterWrite(input: {
  options: ManualOfficeholderRosterScriptOptions;
  rawPayload: unknown;
  pool: Pool;
}): Promise<ManualOfficeholderRosterWriteResult> {
  const parsed = parseOfficeholderRosterPayload(input.rawPayload);
  if (!parsed.ok) {
    throw new Error(`Officeholder roster payload failed validation: ${parsed.reason}`);
  }
  const { seats } = parsed.payload;
  const { write } = input.options;

  const client = await input.pool.connect();
  try {
    await client.query("BEGIN");
    await assertReferencesExist(client, seats);

    const termsBySeat = new Map<string, SeatTermRow[]>();
    const changes: OfficeholderRosterChange[] = [];
    for (const [index, seat] of seats.entries()) {
      const seatKey = JSON.stringify([seat.office_id, seat.district_id, seat.seat_label]);
      let terms = termsBySeat.get(seatKey);
      if (!terms) {
        terms = await lockSeatTerms(client, seat);
        termsBySeat.set(seatKey, terms);
      }
      changes.push(await applySeat({ client, seat, label: `seats[${index}]`, seats, terms, write }));
    }

    // A dry run sent no writes; the rollback only releases the row locks.
    await client.query(write ? "COMMIT" : "ROLLBACK");

    return {
      written: write,
      inserted: changes.filter((change) => change.action === "insert").length,
      updated: changes.filter((change) => change.action === "update").length,
      closed: changes.filter((change) => change.closed !== null).length,
      changes,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  assertKnownCliFlags("manual:officeholder-roster:write", argv, [
    { name: "--file", value: "both" },
    { name: "--write", value: "none" },
  ]);
  loadProjectEnv();
  const options = parseManualOfficeholderRosterScriptArgs(argv);
  const rawPayload = JSON.parse(await readFile(options.file, "utf8")) as unknown;

  const databaseUrl = requireEnv("DATABASE_URL");
  requireLocalDatabaseTarget(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const result = await runManualOfficeholderRosterWrite({ options, rawPayload, pool });
    console.log(JSON.stringify({ file: options.file, ...result }, null, 2));
  } finally {
    await pool.end();
  }
}

const entrypoint = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (entrypoint === import.meta.url) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error("manual officeholder roster write failed:", message);
    process.exitCode = 1;
  });
}
