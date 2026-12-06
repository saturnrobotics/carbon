// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { datasetKeys } from "./datasets/index.ts";

const require = createRequire(import.meta.url);
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const script = path.join(packageRoot, "src/check-datasets.ts");
// The package's TypeScript runner, as `pnpm db:check:datasets` runs the script.
const oxnode = path.join(packageRoot, "node_modules/.bin/oxnode");
// Each case starts the real CLI, which loads every dataset: 4-6 s on a CI
// runner. The child gets its own limit inside the test's, so a hung run fails
// with the child's status rather than a test timeout.
const CHILD_TIMEOUT_MS = 25_000;
const TEST_TIMEOUT_MS = 30_000;

function runCheck(databaseUrl: string | undefined, args: string[] = []) {
  const directory = mkdtempSync(path.join(tmpdir(), "carbon-dataset-check-"));
  const preload = path.join(directory, "pool.cjs");
  // Exercise the real CLI and verifier while preventing any database access.
  // Pool construction without config is always an error in this fixture.
  writeFileSync(
    preload,
    `require(${JSON.stringify(require.resolve("dotenv"))}).config = () => ({ parsed: {} });
const pg = require(${JSON.stringify(require.resolve("pg"))});
pg.Pool = class {
  constructor() {
    if (!process.env.SUPABASE_DB_URL?.trim()) throw new Error('Pool constructed without configuration');
  }
  on() {}
  async connect() {
    return {
      async query(sql) {
        if (sql === 'BEGIN') throw new Error('Synthetic dataset schema failure');
        if (sql.includes('FROM "user"')) return { rows: [{ id: 'system' }] };
        return { rows: [] };
      },
      release() {}
    };
  }
  async end() {}
};`
  );
  try {
    return spawnSync(oxnode, ["--require", preload, script, "--", ...args], {
      cwd: packageRoot,
      encoding: "utf8",
      timeout: CHILD_TIMEOUT_MS,
      // Dotenv is disabled in the child so real local credentials cannot
      // affect either absent-configuration or configured-database cases.
      env: { ...process.env, SUPABASE_DB_URL: databaseUrl }
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("check-datasets", { timeout: TEST_TIMEOUT_MS }, () => {
  it.each([
    { label: "unset", databaseUrl: undefined },
    { label: "0 characters", databaseUrl: "" },
    { label: "3 characters", databaseUrl: "   " }
  ])(
    "reports missing database configuration without constructing a pool ($label)",
    ({ databaseUrl }) => {
      const result = runCheck(databaseUrl);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(
        /Dataset drift check skipped.*SUPABASE_DB_URL/
      );
      expect(result.stdout + result.stderr).not.toMatch(
        /includes|Pool constructed/
      );
    }
  );

  it("invalid dataset selection still blocks without a database", () => {
    const result = runCheck("", ["--dataset", "unknown-example"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/No such dataset/);
    expect(result.stdout).not.toMatch(/skipped/);
  });

  it("a configured database still runs verification and blocks on dataset failure", () => {
    const result = runCheck(
      "postgresql://example:synthetic@127.0.0.1:5432/example"
    );
    expect(result.status, result.stdout).toBe(1);
    expect(result.stdout).toContain(
      `Checking ${datasetKeys().length} dataset(s)`
    );
    expect(result.stderr).toMatch(/Synthetic dataset schema failure/);
    expect(result.stdout).not.toMatch(/skipped/);
  });
});
