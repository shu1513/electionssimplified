import { pathToFileURL } from "node:url";
import { Pool } from "pg";

import { loadProjectEnv } from "../config/env.js";
import { planHoleRepair, planStoredHoleRepair, writeHoleRepair, type StoredBoundary } from "../pipeline/address/boundaryHoleRepair.js";
import { nestExplodedHoles } from "../pipeline/address/localSpecialBoundaryImport.js";
import { requireLocalDatabaseTarget } from "./localDatabaseGuard.js";
import { assertKnownCliFlags } from "./manualCliFlags.js";

// Finds stored local boundaries whose holes were saved as filled land and,
// with --write --reviewed, puts the holes back from the recorded source.
// --districts KEY,KEY looks at those rows alone; the full scan takes a minute or two.
// --stored-rings (with --districts) skips the source, for a one-feature
// boundary whose official map has since been redrawn; check its holes by hand.
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  assertKnownCliFlags("manual:boundary-holes:repair", argv, [
    { name: "--districts", value: "space" },
    { name: "--stored-rings", value: "none" },
    { name: "--write", value: "none" },
    { name: "--reviewed", value: "none" },
  ]);
  const write = argv.includes("--write");
  if (write !== argv.includes("--reviewed")) throw new Error("--write and --reviewed must be supplied together after a reviewed dry run");
  const at = argv.indexOf("--districts");
  const keys = at < 0 ? null : (argv[at + 1] ?? "").split(",").filter(Boolean);
  if (keys?.length === 0) throw new Error("--districts requires at least one district key");
  const storedRings = argv.includes("--stored-rings");
  if (storedRings && !keys) throw new Error("--stored-rings needs --districts");
  loadProjectEnv();
  const databaseUrl = process.env.DATABASE_URL ?? "";
  requireLocalDatabaseTarget(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const today = new Date().toISOString().slice(0, 10);
  const counts: Record<string, number> = {};
  try {
    const ids = await pool.query<{ district_id: string }>(
      `SELECT b.district_id FROM public.local_special_boundaries b JOIN public.districts d ON d.id = b.district_id
       WHERE b.geometry->>'type' = 'MultiPolygon' AND ($1::text[] IS NULL OR d.geoid_compact = ANY($1)) ORDER BY d.geoid_compact`,
      [keys]
    );
    const queue = ids.rows.map((entry) => entry.district_id);
    await Promise.all([0, 1, 2, 3].map(async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        const row = (await pool.query<StoredBoundary>(
          `SELECT b.district_id, d.geoid_compact AS district_key, b.geometry, b.exclusion_geometry,
                  b.boundary_source_url, coalesce(b.review_note, '') AS review_note
           FROM public.local_special_boundaries b JOIN public.districts d ON d.id = b.district_id
           WHERE b.district_id = $1`, [id])).rows[0];
        // Only a boundary showing the pattern is worth asking its server about.
        if (!row || nestExplodedHoles(row.geometry) === row.geometry) continue;
        let line: string;
        try {
          const repair = storedRings
            ? planStoredHoleRepair(row)
            : await planHoleRepair(row, (url) => fetch(url, { signal: AbortSignal.timeout(45_000) }));
          if (write && repair.status === "repaired") await writeHoleRepair(pool, row, repair, today);
          counts[repair.status] = (counts[repair.status] ?? 0) + 1;
          line = `${repair.status}: ${repair.detail}`;
        } catch (error) {
          counts.failed = (counts.failed ?? 0) + 1;
          process.exitCode = 1;
          line = `failed: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`;
        }
        console.log(`${row.district_key} ${line}`);
      }
    }));
    console.log(JSON.stringify({ dryRun: !write, checked: ids.rows.length, ...counts }));
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("Boundary hole repair failed:", error);
    process.exitCode = 1;
  });
}
