import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Pool, type PoolClient } from "pg";

import { loadProjectEnv } from "../config/env.js";
import {
  parseOfficeholderRosterPayload,
  type OfficeholderRosterSeat,
} from "../contracts/officeholderRosterPayloadContract.js";
import { canonicalizeParty } from "../pipeline/candidates/candidatePartyCanonicalization.js";
import { normalizeCandidateName } from "../utils/candidateIdentity.js";
import { requireLocalDatabaseTarget } from "./localDatabaseGuard.js";
import { assertKnownCliFlags } from "./manualCliFlags.js";

// Manual (no AI provider) writer for who holds each seat today
// (public.officeholder_terms). One payload is one transaction: any error
// fails the whole payload.
//
// A seat that names its holder with new_candidate is first resolved to a
// candidate, before any term is touched: the one live candidate with the same
// normalized name in the district's state is linked; two or more is an error
// (the payload must say which, with candidate_id); none creates a minimal
// public.candidates row. The same person on several seats resolves once.
// Sharing a name is not enough when the two names clearly belong to different
// people: different suffixes (Jr. / III) or different middle names (David
// Brent Moore / David Andrew Moore) never match; see nameDetailsConflict.
// When the names alone cannot tell two people apart, the payload says so:
// new_candidate.different_person_from lists the candidates who were checked and
// are someone else. The result's name_matches lists every seat about to be
// linked by name alone, with what that candidate ran for or holds, so a dry run
// can be reviewed before --write.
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
  // null = vacancy, or a new_candidate that a dry run would create.
  candidate_id: string | null;
  // existing = candidate_id from the payload; matched = new_candidate found in
  // public.candidates; created = new_candidate inserted (dry run: would be
  // inserted). null = vacancy.
  candidate_action: "existing" | "matched" | "created" | null;
  // display_name of the new_candidate; null for candidate_id and vacancy seats.
  new_candidate_name: string | null;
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
  // Candidate profiles created for new_candidate seats (dry run: would be).
  candidates_created: number;
  // Every new_candidate linked to a stored candidate by name for a term not yet
  // stored. Check each one is the same person before --write.
  name_matches: OfficeholderRosterNameMatch[];
  changes: OfficeholderRosterChange[];
};

export type OfficeholderRosterNameMatch = {
  seat: string;
  // The seat being filled, as "office, district".
  seat_name: string;
  new_candidate_name: string;
  candidate_id: string;
  candidate_name: string;
  candidate_party: string | null;
  // What the stored candidate ran for or holds, newest first.
  candidate_known_for: string[];
};

type SeatTermRow = {
  // null = planned earlier in this dry run; not in the database.
  id: string | null;
  candidate_id: string | null;
  // Who holds the term, for same-holder checks; see SeatHolder.holder_key.
  holder_key: string | null;
  term_start: string;
  term_end: string;
};

type CandidateCheckRow = {
  id: string;
  merged_into_candidate_id: string | null;
  deleted_at: string | null;
};

type CandidateNameRow = {
  id: string;
  first_name: string | null;
  last_name: string | null;
  display_name: string | null;
};

// A live candidate in one state, reduced to what name matching needs.
type StateCandidate = {
  // null = a dry run would create this person; not in the database.
  id: string | null;
  // Every name the person goes by, as name keys (see nameKey): the stored
  // first_name + " " + last_name and display_name, plus both names from every
  // payload seat already resolved to this person.
  names: Set<string>;
  // Suffix and middle names from every one of those names, to tell apart two
  // people who share a name key; see nameDetailsConflict.
  details: NameDetail[];
  // The payload seat that created this person in this run; null = already stored.
  created_by: string | null;
};

// What a full name says beyond first + last name.
type NameDetail = {
  // Middle names or initials, in order, as name keys (["dennis"], ["d"]).
  middles: string[];
  // "jr", "sr", "ii", "iii", "iv", "v" or "vi".
  suffix: string | null;
};

// The holder of one payload seat, once new_candidate is resolved.
type SeatHolder = {
  candidate_id: string | null;
  candidate_action: OfficeholderRosterChange["candidate_action"];
  new_candidate_name: string | null;
  // The candidate id, or null for a vacancy. A person a dry run would create
  // has no id yet, so a placeholder that no stored term can carry stands in:
  // they stay distinct from every stored holder and from a vacancy.
  holder_key: string | null;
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
    "  For a holder with no candidate profile yet, use new_candidate instead of candidate_id:",
    '    "new_candidate": { "first_name": "Jane", "last_name": "Doe", "source_url": "https://..." }',
    '  ("display_name" and "party" are optional). The one live candidate with the same name in the',
    "  district's state is linked; when there is none, a minimal profile is created. Names whose",
    "  suffixes (Jr. / III) or middle names differ are different people and never match.",
    "  The dry run lists every link made by name under name_matches: check each one. When the stored",
    '  candidate is someone else, add "different_person_from": ["<that candidate_id>"] to new_candidate.',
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

// The form names are compared in. normalizeCandidateName drops every non-ASCII
// character, so "é" typed as one code point and as "e" plus a combining accent
// would give different keys ("jos", "jose"). Accents are split off and dropped
// first: both spellings, and plain "Jose", give "jose".
function nameKey(value: string): string {
  return normalizeCandidateName(value.normalize("NFD").replace(/\p{M}/gu, ""));
}

const NAME_SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v", "vi"]);
const NAME_TITLES = new Set(["dr", "mr", "mrs", "ms", "rev", "hon", "judge", "sheriff"]);

function words(value: string): string[] {
  return nameKey(value)
    .split(" ")
    .filter((word) => word.length > 0);
}

function withoutSuffix(list: string[]): {
  words: string[];
  suffix: string | null;
} {
  const last = list.at(-1);
  if (list.length >= 2 && last && NAME_SUFFIXES.has(last)) {
    return { words: list.slice(0, -1), suffix: last };
  }
  return { words: list, suffix: null };
}

// Reads the suffix and middle names from a full name, given the person's first
// and last name. Nicknames in parentheses or quotes are left out ("Marvin
// (Bubba) Garris", "Robert 'Bob' Smith"; an apostrophe inside a word, as in
// O'Brien, stays), and so are titles (Dr.). "Last, First Middle" is read in
// that order. Middle names are the words between the first word of the first
// name and the last name, so a two-word last name (Van Dyke) is never taken
// for a middle name. The same rule reads every name of a person (a first_name
// that holds a middle name, "Anne-Marie"), so one person's names agree with
// each other. A full name that does not start with the first word of the
// first name and end with the last name gives no middle names.
function nameDetail(fullName: string, firstName: string, lastName: string): NameDetail {
  const { words: last, suffix: lastSuffix } = withoutSuffix(words(lastName));
  const first = words(firstName)[0];
  let text = fullName.replace(
    /\([^)]*\)|"[^"]*"|\u201c[^\u201d]*\u201d|(^|\s)['\u2018][^'\u2018\u2019\s][^'\u2018\u2019]*['\u2019](?=\s|$)/g,
    " "
  );
  const comma = text.indexOf(",");
  if (comma >= 0) {
    const before = words(text.slice(0, comma));
    if (before.length > 0 && before.join(" ") === last.join(" ")) {
      text = `${text.slice(comma + 1)} ${text.slice(0, comma)}`;
    }
  }
  let list = words(text);
  while (list.length > 0 && NAME_TITLES.has(list[0] ?? "")) {
    list = list.slice(1);
  }
  const { words: core, suffix: fullSuffix } = withoutSuffix(list);
  const suffix = fullSuffix ?? lastSuffix;
  const endsWithLast =
    last.length > 0 &&
    core.length > last.length &&
    last.every((word, index) => core[core.length - last.length + index] === word);
  const given = endsWithLast ? core.slice(0, core.length - last.length) : [];
  return {
    middles: first !== undefined && given[0] === first ? given.slice(1) : [],
    suffix,
  };
}

// True when two names that share a name key still belong to different people:
// both carry a suffix and the suffixes differ, or, middle name by middle name
// for as many as both carry, the initials differ or both spell the name out
// differently. A middle initial matches a middle name with that initial; a
// name without a suffix or middle name conflicts with nothing.
function nameDetailsConflict(a: NameDetail, b: NameDetail): boolean {
  if (a.suffix && b.suffix && a.suffix !== b.suffix) {
    return true;
  }
  const shared = Math.min(a.middles.length, b.middles.length);
  for (let index = 0; index < shared; index += 1) {
    const x = a.middles[index] ?? "";
    const y = b.middles[index] ?? "";
    if (x[0] !== y[0] || (x.length > 1 && y.length > 1 && x !== y)) {
      return true;
    }
  }
  return false;
}

// Every live candidate in the state. Names are compared in TypeScript, not in
// SQL: stored names carry roster footnote markers ("Oberlander *") that an
// equality filter on last_name would miss.
async function loadLiveStateCandidates(client: PoolClient, state: string): Promise<StateCandidate[]> {
  const result = await client.query<CandidateNameRow>(
    `
      SELECT
        id::text AS id,
        first_name,
        last_name,
        display_name
      FROM public.candidates
      WHERE state = $1
        AND deleted_at IS NULL
        AND merged_into_candidate_id IS NULL
    `,
    [state]
  );
  return result.rows.map((row) => ({
    id: row.id,
    names: new Set(
      [nameKey(`${row.first_name ?? ""} ${row.last_name ?? ""}`), nameKey(row.display_name ?? "")].filter(
        (name) => name.length > 0
      )
    ),
    details: [
      nameDetail(`${row.first_name ?? ""} ${row.last_name ?? ""}`, row.first_name ?? "", row.last_name ?? ""),
      nameDetail(row.display_name ?? "", row.first_name ?? "", row.last_name ?? ""),
    ],
    created_by: null,
  }));
}

// Gives every payload seat its holder. A new_candidate is matched to the one
// live candidate in the district's state who shares a name with it (first +
// last name or display name, on either side) and whose names do not show a
// different person (nameDetailsConflict), or created. A created person
// joins the state's list, and every resolved seat adds its names to the
// person it resolved to, so the same person on a later seat resolves to the
// same entry whichever of those names that seat uses.
async function resolveSeatHolders(input: {
  client: PoolClient;
  seats: readonly OfficeholderRosterSeat[];
  write: boolean;
}): Promise<{ resolved: { seat: OfficeholderRosterSeat; holder: SeatHolder }[]; candidatesCreated: number }> {
  const { client, seats, write } = input;
  const statesByDistrict = new Map<string, string | null>();
  const candidatesByState = new Map<string, StateCandidate[]>();
  let candidatesCreated = 0;

  const newCandidateSeats = seats.filter((seat) => seat.new_candidate !== null);
  if (newCandidateSeats.length > 0) {
    // Two runs must not both look, find nobody, and create the same person.
    // Held until COMMIT or ROLLBACK.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('manual-officeholder-roster:new_candidate'))");
    const districts = await client.query<{ id: string; state: string | null }>(
      `
        SELECT
          id::text AS id,
          state
        FROM public.districts
        WHERE id = ANY($1::uuid[])
      `,
      [uniqueIds(newCandidateSeats.map((seat) => seat.district_id))]
    );
    for (const row of districts.rows) {
      statesByDistrict.set(row.id, row.state);
    }
  }

  const resolved: { seat: OfficeholderRosterSeat; holder: SeatHolder }[] = [];
  for (const [index, seat] of seats.entries()) {
    const person = seat.new_candidate;
    if (!person) {
      resolved.push({
        seat,
        holder: {
          candidate_id: seat.candidate_id,
          candidate_action: seat.candidate_id ? "existing" : null,
          new_candidate_name: null,
          holder_key: seat.candidate_id,
        },
      });
      continue;
    }

    const label = `seats[${index}]`;
    const state = statesByDistrict.get(seat.district_id);
    if (!state) {
      throw new Error(
        `${label} district_id ${seat.district_id} has no state in public.districts, so new_candidate ` +
          `${person.display_name} cannot be matched or created; use candidate_id`
      );
    }
    const fullName = nameKey(`${person.first_name} ${person.last_name}`);
    if (fullName.length === 0) {
      throw new Error(
        `${label} new_candidate ${person.display_name} has no letters or digits (a-z, 0-9) in first_name and ` +
          `last_name to match on; use candidate_id`
      );
    }
    const personNames = [fullName, nameKey(person.display_name)].filter((name) => name.length > 0);
    const personDetails = [
      nameDetail(`${person.first_name} ${person.last_name}`, person.first_name, person.last_name),
      nameDetail(person.display_name, person.first_name, person.last_name),
    ];

    let stateCandidates = candidatesByState.get(state);
    if (!stateCandidates) {
      stateCandidates = await loadLiveStateCandidates(client, state);
      candidatesByState.set(state, stateCandidates);
    }

    const sameName = stateCandidates.filter(
      (row) =>
        personNames.some((name) => row.names.has(name)) &&
        !row.details.some((detail) => personDetails.some((own) => nameDetailsConflict(detail, own)))
    );
    // An id that excludes nobody is most likely a typo, and the holder would
    // then be linked to the very person the payload meant to rule out.
    const unmatchedId = person.different_person_from.find((id) => !sameName.some((row) => row.id === id));
    if (unmatchedId !== undefined) {
      throw new Error(
        `${label} new_candidate ${person.display_name} different_person_from ${unmatchedId} is not a live ` +
          `candidate in ${state} that this name matches; fix or remove that id`
      );
    }
    const matches = sameName.filter((row) => row.id === null || !person.different_person_from.includes(row.id));
    if (matches.length > 1) {
      const ids = matches.map((row) => row.id ?? `the new candidate from ${row.created_by}`);
      throw new Error(
        `${label} new_candidate ${person.display_name} matches more than one live candidate in ${state} ` +
          `(${ids.join(", ")}); put the right candidate_id in the payload instead of new_candidate, or list ` +
          `the ones who are someone else in different_person_from`
      );
    }

    let candidate = matches[0];
    if (!candidate) {
      let id: string | null = null;
      if (write) {
        const inserted = await client.query<{ id: string }>(
          `
            INSERT INTO public.candidates
              (first_name, last_name, display_name, party, state, profile_sources)
            VALUES
              ($1, $2, $3, $4, $5, $6::jsonb)
            RETURNING id::text AS id
          `,
          [
            person.first_name,
            person.last_name,
            person.display_name,
            canonicalizeParty(person.party),
            state,
            JSON.stringify([person.source_url]),
          ]
        );
        id = inserted.rows[0]?.id ?? null;
        if (!id) {
          throw new Error(`${label} new_candidate ${person.display_name}: insert into public.candidates returned no id`);
        }
      }
      candidate = { id, names: new Set(), details: [], created_by: label };
      stateCandidates.push(candidate);
      candidatesCreated += 1;
    }
    for (const name of personNames) {
      candidate.names.add(name);
    }
    candidate.details.push(...personDetails);

    resolved.push({
      seat,
      holder: {
        candidate_id: candidate.id,
        candidate_action: candidate.created_by ? "created" : "matched",
        new_candidate_name: person.display_name,
        holder_key: candidate.id ?? `new candidate from ${candidate.created_by}`,
      },
    });
  }

  return { resolved, candidatesCreated };
}

// The links a person must check: inserts whose holder was found by name. A
// term already stored for that holder was checked when it was first written.
async function loadNameMatches(
  client: PoolClient,
  changes: readonly OfficeholderRosterChange[]
): Promise<OfficeholderRosterNameMatch[]> {
  const linked = changes.filter((change) => change.action === "insert" && change.candidate_action === "matched");
  if (linked.length === 0) {
    return [];
  }
  const result = await client.query<Omit<OfficeholderRosterNameMatch, "new_candidate_name">>(
    `
      WITH linked AS (
        SELECT *
        FROM unnest($1::text[], $2::uuid[], $3::uuid[], $4::uuid[]) WITH ORDINALITY
          AS l(seat, candidate_id, office_id, district_id, position)
      ),
      known AS (
        SELECT
          ce.candidate_id,
          e.election_date::timestamptz AS at,
          'ran ' || e.election_date::text || ': ' || e.official_ballot_title || ', ' || d.name AS what
        FROM public.candidate_elections ce
        JOIN public.elections e ON e.id = ce.election_id
        JOIN public.districts d ON d.id = e.district_id
        WHERE ce.candidate_id = ANY($2::uuid[])
        UNION ALL
        SELECT
          t.candidate_id,
          t.term_start,
          'holds from ' || t.term_start::date::text || ': ' || o.canonical_name || ', ' || d.name
        FROM public.officeholder_terms t
        JOIN public.offices o ON o.id = t.office_id
        JOIN public.districts d ON d.id = t.district_id
        WHERE t.candidate_id = ANY($2::uuid[])
          -- now() is this transaction's start: leaves out terms this run wrote.
          AND t.created_at < now()
      )
      SELECT
        l.seat,
        o.canonical_name || ', ' || d.name AS seat_name,
        c.id::text AS candidate_id,
        c.display_name AS candidate_name,
        c.party AS candidate_party,
        ARRAY(
          SELECT k.what FROM known k WHERE k.candidate_id = c.id ORDER BY k.at DESC, k.what
        ) AS candidate_known_for
      FROM linked l
      JOIN public.offices o ON o.id = l.office_id
      JOIN public.districts d ON d.id = l.district_id
      JOIN public.candidates c ON c.id = l.candidate_id
      ORDER BY l.position
    `,
    [
      linked.map((change) => change.seat),
      linked.map((change) => change.candidate_id),
      linked.map((change) => change.office_id),
      linked.map((change) => change.district_id),
    ]
  );
  const names = new Map(linked.map((change) => [change.seat, change.new_candidate_name ?? ""]));
  return result.rows.map((row) => ({ ...row, new_candidate_name: names.get(row.seat) ?? "" }));
}

async function lockSeatTerms(client: PoolClient, seat: OfficeholderRosterSeat): Promise<SeatTermRow[]> {
  // Instants come back as UTC ISO strings, the same form the contract emits.
  const result = await client.query<Omit<SeatTermRow, "holder_key">>(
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
  return result.rows.map((row) => ({ ...row, holder_key: row.candidate_id }));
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
  holder: SeatHolder;
  label: string;
  // The whole payload, to find later terms for the same seat.
  seats: readonly OfficeholderRosterSeat[];
  // The seat's terms as of this point in the payload; kept in step with what
  // this run wrote (or, in a dry run, would have written).
  terms: SeatTermRow[];
  write: boolean;
}): Promise<OfficeholderRosterChange> {
  const { client, seat, holder, label, seats, terms, write } = input;
  const start = Date.parse(seat.term_start);

  const same = terms.find(
    (term) => Date.parse(term.term_start) === start && term.holder_key === holder.holder_key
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
        `(term ${conflict.id ?? "from this payload"}, holder ${conflict.holder_key ?? "vacancy"}, ` +
        `${conflict.term_start} to ${conflict.term_end}); fix that row or the payload dates`
    );
  }

  const change = {
    seat: label,
    office_id: seat.office_id,
    district_id: seat.district_id,
    seat_label: seat.seat_label,
    candidate_id: holder.candidate_id,
    candidate_action: holder.candidate_action,
    new_candidate_name: holder.new_candidate_name,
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
        holder.candidate_id,
        seat.office_id,
        seat.district_id,
        seat.seat_label,
        seat.term_start,
        seat.term_end,
        // Only a vacancy has no candidate_action.
        holder.candidate_action === null,
        seat.source_url,
        seat.verified_at,
      ]
    );
    id = inserted.rows[0]?.id ?? null;
  }
  terms.push({
    id,
    candidate_id: holder.candidate_id,
    holder_key: holder.holder_key,
    term_start: seat.term_start,
    term_end: seat.term_end,
  });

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
    const { resolved, candidatesCreated } = await resolveSeatHolders({ client, seats, write });

    const termsBySeat = new Map<string, SeatTermRow[]>();
    const changes: OfficeholderRosterChange[] = [];
    for (const [index, { seat, holder }] of resolved.entries()) {
      const seatKey = JSON.stringify([seat.office_id, seat.district_id, seat.seat_label]);
      let terms = termsBySeat.get(seatKey);
      if (!terms) {
        terms = await lockSeatTerms(client, seat);
        termsBySeat.set(seatKey, terms);
      }
      changes.push(await applySeat({ client, seat, holder, label: `seats[${index}]`, seats, terms, write }));
    }

    const nameMatches = await loadNameMatches(client, changes);

    // A dry run sent no writes; the rollback only releases the locks.
    await client.query(write ? "COMMIT" : "ROLLBACK");

    return {
      written: write,
      inserted: changes.filter((change) => change.action === "insert").length,
      updated: changes.filter((change) => change.action === "update").length,
      closed: changes.filter((change) => change.closed !== null).length,
      candidates_created: candidatesCreated,
      name_matches: nameMatches,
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
