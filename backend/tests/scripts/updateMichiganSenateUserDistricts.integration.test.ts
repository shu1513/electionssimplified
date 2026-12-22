import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { updateMichiganSenateUserDistricts } from "../../src/scripts/updateMichiganSenateUserDistricts.js";

// Needs a throwaway database with the schema and Michigan's districts rows:
// the script checks every account in it.
const databaseUrl = process.env.USER_DISTRICTS_INTEGRATION_DATABASE_URL;
const describeIntegration =
  process.env.USER_DISTRICTS_INTEGRATION === "true" && databaseUrl ? describe : describe.skip;

const MOVES = "aaaaaaaa-0001-4aaa-8aaa-aaaaaaaaaaaa";
const STAYS = "aaaaaaaa-0002-4aaa-8aaa-aaaaaaaaaaaa";
const UNKNOWN = "aaaaaaaa-0003-4aaa-8aaa-aaaaaaaaaaaa";
const SAVED_LATER = "aaaaaaaa-0004-4aaa-8aaa-aaaaaaaaaaaa";
const NOT_REDRAWN = "aaaaaaaa-0005-4aaa-8aaa-aaaaaaaaaaaa";
const USERS = [MOVES, STAYS, UNKNOWN, SAVED_LATER, NOT_REDRAWN];

const EFFECTIVE_AT = "2026-06-01T12:00:00-04:00";
const BEFORE = "2026-05-31T12:00:00-04:00";
const AFTER = "2026-06-02T12:00:00-04:00";
const INDEX = new Map([
  ["26008|26008|26163|2622000|", new Set(["26003"])],
  ["26003|26009|26163|2622000|", new Set(["26003"])],
  ["26001|26001|26163|2622000|", new Set(["26001", "26003"])],
]);

describeIntegration("updateMichiganSenateUserDistricts integration", () => {
  let pool: Pool;

  async function save(userId: string, senate: string, house: string, createdAt: string): Promise<void> {
    await pool.query("INSERT INTO public.users (id, first_name, email) VALUES ($1::uuid, 'Test', $1::text || '@example.test')", [userId]);
    await pool.query(
      `
        INSERT INTO public.user_districts (user_id, district_id, district_type, created_at)
        SELECT $1, id, district_type, $2 FROM public.districts
        WHERE (district_type, geoid_compact) IN
          (('state_upper', $3), ('state_lower', $4), ('county', '26163'), ('place', '2622000'))
      `,
      [userId, createdAt, senate, house]
    );
  }

  async function savedSenate(): Promise<Record<string, string | null>> {
    const { rows } = await pool.query<{ user_id: string; senate: string | null; others: number }>(
      `
        SELECT ud.user_id::text,
          max(d.geoid_compact) FILTER (WHERE d.district_type = 'state_upper') AS senate,
          count(*) FILTER (WHERE d.district_type <> 'state_upper')::int AS others
        FROM public.user_districts ud JOIN public.districts d ON d.id = ud.district_id
        WHERE ud.user_id = ANY($1::uuid[]) GROUP BY 1
      `,
      [USERS]
    );
    expect(rows.every((row) => row.others === 3)).toBe(true);
    return Object.fromEntries(rows.map((row) => [row.user_id, row.senate]));
  }

  async function run(apply: boolean) {
    const client = await pool.connect();
    try {
      return await updateMichiganSenateUserDistricts(client, INDEX, apply, EFFECTIVE_AT);
    } finally {
      client.release();
    }
  }

  const cleanup = () => pool.query("DELETE FROM public.users WHERE id = ANY($1::uuid[])", [USERS]);

  beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl });
  });
  beforeEach(async () => {
    await cleanup();
    await save(MOVES, "26008", "26008", BEFORE);
    await save(STAYS, "26003", "26009", BEFORE);
    await save(UNKNOWN, "26001", "26001", BEFORE);
    await save(SAVED_LATER, "26008", "26008", AFTER);
    await save(NOT_REDRAWN, "26021", "26077", BEFORE);
  });
  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  const ORIGINAL = { [MOVES]: "26008", [STAYS]: "26003", [UNKNOWN]: "26001", [SAVED_LATER]: "26008", [NOT_REDRAWN]: "26021" };
  const SUMMARY = { accounts_checked: 3, unchanged: 1, moved: 1, removed: 1 };

  it("changes nothing in a dry run", async () => {
    expect(await run(false)).toMatchObject({ applied: false, ...SUMMARY });
    expect(await savedSenate()).toEqual(ORIGINAL);
  });

  it("moves the proven district, removes the unknown one, and changes nothing when run again", async () => {
    expect(await run(true)).toMatchObject({ applied: true, ...SUMMARY });
    const expected = { ...ORIGINAL, [MOVES]: "26003", [UNKNOWN]: null };
    expect(await savedSenate()).toEqual(expected);

    expect(await run(true)).toMatchObject({ accounts_checked: 1, moved: 0, removed: 0 });
    expect(await savedSenate()).toEqual(expected);
  });
});
