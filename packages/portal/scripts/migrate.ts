// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { resolve } from "node:path";
import pg from "pg";
import { portalPoolConfig } from "../src/database.server";
import { applyPortalMigrations } from "../src/migrations.server";
import { getDisposableLocalDatabaseUrl } from "../src/test/database";

const disposable = process.argv.includes("--disposable");
const connectionString = disposable
  ? getDisposableLocalDatabaseUrl()
  : process.env.PORTAL_MIGRATION_DATABASE_URL;
if (!connectionString)
  throw new Error("Dedicated migration database configuration required");
const pool = new pg.Pool(
  portalPoolConfig({ connectionString, max: 1, connectionTimeoutMillis: 5000 })
);
try {
  const client = await pool.connect();
  try {
    const { applied, extensions } = await applyPortalMigrations(
      client,
      resolve(import.meta.dirname, "../migrations")
    );
    console.log(
      JSON.stringify({ applied, unchanged: applied.length === 0, extensions })
    );
  } finally {
    client.release();
  }
} finally {
  await pool.end();
}
