import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { unzipSync } from "fflate";
import { Pool, type PoolClient } from "pg";

import { loadProjectEnv } from "../config/env.js";
import {
  downloadBytes,
  SLDL_BLOCK_EQUIVALENCY_ZIP_URL,
  SLDL_NATIONAL_MEMBER,
  SLDU_BLOCK_EQUIVALENCY_ZIP_URL,
  SLDU_NATIONAL_MEMBER,
} from "./importZctaLegislativeCrosswalk.js";
import { assertKnownCliFlags } from "./manualCliFlags.js";

// One-time correction of the Michigan State Senate district saved to accounts.
//
// Fourteen Senate districts have new lines, in force from noon Eastern on
// January 1, 2027. user_districts keeps district ids and no address, so an
// account saved before then may name the wrong district. Its other saved
// districts say where the address can be: every 2020 Census block with the same
// old Senate district, State House district, county, city and school district.
//   - all those blocks are in one new Senate district: save that one (often it
//     is the district already saved, and nothing changes);
//   - otherwise the new district is unknown: remove the saved Senate district,
//     so the account shows no senator rather than possibly the wrong one. The
//     saved ballot page then asks once for the address (SavedBallotPage.tsx).
//
// Blocks nobody lived in count too: someone may live there now. A city or
// school district that is not saved rules nothing out: address lookups save no
// place for an unincorporated community, but the Census file names one.
//
// A district saved from that moment on is already on the new lines, because
// address lookups switch at the same moment. That includes the rows this script
// inserts, so it is safe to run again.
//
// Usage (dry run unless --apply; --apply is refused before the new lines are
// in force):
//   npm run users:michigan-senate-2027:update -- --data-dir /path/to/cache [--apply]

export const NEW_LINES_EFFECTIVE_AT = "2027-01-01T12:00:00-05:00";

export const REDRAWN_SENATE_GEOIDS: readonly string[] = [
  "26001", "26002", "26003", "26004", "26005", "26006", "26007",
  "26008", "26009", "26010", "26011", "26013", "26023", "26024",
];

const SLDU_2024_ZIP_URL =
  "https://www2.census.gov/programs-surveys/decennial/rdo/mapping-files/2025/2024-state-legislative-bef/sldu24.zip";
const BLOCK_ASSIGNMENT_ZIP_URL =
  "https://www2.census.gov/geo/docs/maps-data/data/baf2020/BlockAssign_ST26_MI.zip";

/** Block GEOID -> the file's code for it; "" where the block has none. */
export type BlockCodes = ReadonlyMap<string, string>;

export type MichiganBlockFiles = {
  oldSenate: BlockCodes;
  newSenate: BlockCodes;
  house: BlockCodes;
  place: BlockCodes;
  school: BlockCodes;
};

/** Michigan's rows of a Census block file: block GEOID first, code last. */
export function parseMichiganBlockCodes(text: string): Map<string, string> {
  const codes = new Map<string, string>();
  for (const line of text.match(/^26[0-9]{13}[,|].*$/gm) ?? []) {
    codes.set(line.slice(0, 15), line.slice(Math.max(line.lastIndexOf(","), line.lastIndexOf("|")) + 1).trim());
  }
  if (codes.size === 0) {
    throw new Error("block file has no Michigan blocks");
  }
  return codes;
}

/** An account's saved Michigan districts, as geoid_compact values. */
export type SavedDistricts = {
  senate: string;
  house: string | null;
  county: string | null;
  place: string | null;
  school: string | null;
};

function savedDistrictsKey(saved: SavedDistricts): string {
  return [saved.senate, saved.house, saved.county, saved.place, saved.school].map((geoid) => geoid ?? "").join("|");
}

/** The new Senate districts found under each combination of saved districts. */
export function buildNewSenateIndex(files: MichiganBlockFiles): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  const changed = new Set<string>();
  const redrawn = new Set(REDRAWN_SENATE_GEOIDS);
  for (const [block, oldCode] of files.oldSenate) {
    const code = (name: Exclude<keyof MichiganBlockFiles, "oldSenate">): string => {
      const value = files[name].get(block);
      if (value === undefined) {
        throw new Error(`block ${block} is missing from the ${name} file`);
      }
      return value;
    };
    const senate = `26${oldCode}`;
    const newSenate = `26${code("newSenate")}`;
    if (senate !== newSenate) {
      changed.add(senate);
    }
    if (!redrawn.has(senate)) {
      continue;
    }
    const house = `26${code("house")}`;
    const county = block.slice(0, 5);
    for (const place of [`26${code("place")}`, null]) {
      for (const school of [`26${code("school")}`, null]) {
        const key = savedDistrictsKey({ senate, house, county, place, school });
        const found = index.get(key);
        if (found) {
          found.add(newSenate);
        } else {
          index.set(key, new Set([newSenate]));
        }
      }
    }
  }
  // A wrong or truncated file must not pass for "nothing moved".
  if ([...changed].sort().join() !== REDRAWN_SENATE_GEOIDS.join()) {
    throw new Error(`block files change Senate districts ${[...changed].sort().join(", ")}; expected ${REDRAWN_SENATE_GEOIDS.join(", ")}`);
  }
  return index;
}

/** The one new Senate district the saved districts allow, or null when unknown. */
export function provenNewSenate(index: ReadonlyMap<string, ReadonlySet<string>>, saved: SavedDistricts): string | null {
  const found = index.get(savedDistrictsKey(saved));
  return found?.size === 1 ? [...found][0] : null;
}

type AccountRow = SavedDistricts & { user_district_id: string; user_id: string };

export type SenateDistrictChange = { user_id: string; from: string; to: string | null };

export type MichiganSenateUpdateResult = {
  applied: boolean;
  accounts_checked: number;
  unchanged: number;
  moved: number;
  removed: number;
  changes: SenateDistrictChange[];
};

export async function updateMichiganSenateUserDistricts(
  client: Pick<PoolClient, "query">,
  index: ReadonlyMap<string, ReadonlySet<string>>,
  apply: boolean,
  effectiveAt: string = NEW_LINES_EFFECTIVE_AT
): Promise<MichiganSenateUpdateResult> {
  await client.query("BEGIN");
  try {
    if (apply) {
      const clock = await client.query<{ in_force: boolean }>("SELECT now() >= $1::timestamptz AS in_force", [
        effectiveAt,
      ]);
      if (!clock.rows[0]?.in_force) {
        throw new Error(`the new Senate lines are not in force until ${effectiveAt}; run without --apply`);
      }
      // The same lock an address save takes, so neither overwrites the other.
      await client.query(
        `
          SELECT u.id
          FROM public.users AS u
          WHERE EXISTS (
            SELECT 1
            FROM public.user_districts AS ud
            JOIN public.districts AS d ON d.id = ud.district_id
            WHERE ud.user_id = u.id
              AND d.district_type = 'state_upper'
              AND d.geoid_compact = ANY($1::text[])
          )
          ORDER BY u.id
          FOR UPDATE
        `,
        [REDRAWN_SENATE_GEOIDS]
      );
    }
    const accounts = await client.query<AccountRow>(
      `
        SELECT
          senate.id::text AS user_district_id,
          senate.user_id::text AS user_id,
          senate_district.geoid_compact AS senate,
          max(d.geoid_compact) FILTER (WHERE d.district_type = 'state_lower') AS house,
          max(d.geoid_compact) FILTER (WHERE d.district_type = 'county') AS county,
          max(d.geoid_compact) FILTER (WHERE d.district_type = 'place') AS place,
          max(d.geoid_compact) FILTER (WHERE d.district_type = 'school_unified') AS school
        FROM public.user_districts AS senate
        JOIN public.districts AS senate_district ON senate_district.id = senate.district_id
        JOIN public.user_districts AS ud ON ud.user_id = senate.user_id
        JOIN public.districts AS d ON d.id = ud.district_id
        WHERE senate_district.district_type = 'state_upper'
          AND senate_district.geoid_compact = ANY($1::text[])
          AND senate.created_at < $2::timestamptz
        GROUP BY senate.id, senate.user_id, senate_district.geoid_compact
        ORDER BY senate.user_id
      `,
      [REDRAWN_SENATE_GEOIDS, effectiveAt]
    );

    const changes: SenateDistrictChange[] = [];
    for (const account of accounts.rows) {
      const to = provenNewSenate(index, account);
      if (to === account.senate) {
        continue;
      }
      changes.push({ user_id: account.user_id, from: account.senate, to });
      if (!apply) {
        continue;
      }
      await client.query("DELETE FROM public.user_districts WHERE id = $1::uuid", [account.user_district_id]);
      if (to !== null) {
        const inserted = await client.query(
          `
            INSERT INTO public.user_districts (user_id, district_id, district_type)
            SELECT $1::uuid, d.id, d.district_type
            FROM public.districts AS d
            WHERE d.district_type = 'state_upper' AND d.geoid_compact = $2
          `,
          [account.user_id, to]
        );
        if (inserted.rowCount !== 1) {
          throw new Error(`Senate district ${to} is not in the districts table`);
        }
      }
    }
    await client.query(apply ? "COMMIT" : "ROLLBACK");
    const removed = changes.filter((change) => change.to === null).length;
    return {
      applied: apply,
      accounts_checked: accounts.rows.length,
      unchanged: accounts.rows.length - changes.length,
      moved: changes.length - removed,
      removed,
      changes,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export async function loadMichiganBlockFiles(dataDir: string): Promise<MichiganBlockFiles> {
  await mkdir(dataDir, { recursive: true });
  const read = async (url: string, name: string, member: string): Promise<Map<string, string>> => {
    const files = unzipSync(await downloadBytes(url, `${dataDir}/${name}`), { filter: (file) => file.name === member });
    if (!files[member]) {
      throw new Error(`${url} has no ${member}`);
    }
    return parseMichiganBlockCodes(new TextDecoder("utf-8").decode(files[member]));
  };
  const assignments = "BlockAssign_ST26_MI";
  return {
    oldSenate: await read(SLDU_2024_ZIP_URL, "sldu24.zip", "NationalSLDU24.txt"),
    newSenate: await read(SLDU_BLOCK_EQUIVALENCY_ZIP_URL, "sldu26.zip", SLDU_NATIONAL_MEMBER),
    house: await read(SLDL_BLOCK_EQUIVALENCY_ZIP_URL, "sldl26.zip", SLDL_NATIONAL_MEMBER),
    place: await read(BLOCK_ASSIGNMENT_ZIP_URL, `${assignments}.zip`, `${assignments}_INCPLACE_CDP.txt`),
    school: await read(BLOCK_ASSIGNMENT_ZIP_URL, `${assignments}.zip`, `${assignments}_SDUNI.txt`),
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  assertKnownCliFlags("users:michigan-senate-2027:update", argv, [
    { name: "--data-dir", value: "space" },
    { name: "--apply", value: "none" },
  ]);
  const dataDir = argv.includes("--data-dir") ? argv[argv.indexOf("--data-dir") + 1] : undefined;
  if (!dataDir) {
    throw new Error("--data-dir <folder for the Census downloads> is required");
  }
  loadProjectEnv();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  const index = buildNewSenateIndex(await loadMichiganBlockFiles(dataDir));
  const proven = [...index.values()].filter((districts) => districts.size === 1).length;
  console.log(`${index.size} combinations of saved districts; ${proven} settle the new Senate district`);

  const { host, pathname } = new URL(databaseUrl);
  console.log(`Database: ${host}${pathname}`);
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const client = await pool.connect();
    try {
      const result = await updateMichiganSenateUserDistricts(client, index, argv.includes("--apply"));
      console.log(JSON.stringify(result, null, 2));
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
