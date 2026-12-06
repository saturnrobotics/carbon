// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Runs every scripts/one-off/*.ts that this database has no scriptRun row for,
// once migrations are applied and before the new release serves traffic
// (host-deploy.sh maintenance-apply, in the ops container).
//
// Upstream runs these from CI (runPendingScripts in ci/src/migrations.ts), and
// this host has no CI workspace. That function is not exported, and its module
// migrates every workspace on import, so this is the same loop over the same
// helpers from ci/src/one-off-scripts.ts: discovery, the ledger read and the
// exit-code contract. Keep the two in step.
//
//   0      completed: upsert the script's scriptRun row, as CI does
//   75     deferred: warn and write no row; the next maintenance release reruns it
//   other  failed: write no row; the remaining scripts still run, then exit 1
//
// Where it differs from CI, it fails closed:
// - Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY fails instead of skipping.
// - Each script runs in an empty working directory, so no .env or .env.local
//   (scripts/lib/local-script-config.ts lets .env.local override the passed
//   environment) can replace production's.
// - PGPASSWORD is withheld, as CI withholds SUPABASE_DB_PASSWORD. Scripts get
//   SUPABASE_DB_URL, the connection the apps use.
// - Output streams to the deploy log while the script runs. The last 20 lines
//   are recorded, as CI records them.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverOneOffScripts,
  type OneOffScript,
  oneOffScriptOutcome,
  selectPendingScripts
} from "../../../ci/src/one-off-scripts.ts";

type Environment = Record<string, string | undefined>;
type Run = { exitCode: number | undefined; output: string };

// Scripts resolve @supabase/supabase-js through the database workspace too.
const fromDatabase = createRequire(
  new URL("../../../packages/database/package.json", import.meta.url)
);
const { createClient } = fromDatabase("@supabase/supabase-js");

// Bounds memory for a chatty script; only the last 20 lines are recorded.
const KEPT_OUTPUT = 64 * 1024;

async function run(script: OneOffScript, env: Environment): Promise<Run> {
  const cwd = mkdtempSync(join(tmpdir(), "carbon-one-off-"));
  try {
    return await new Promise<Run>((resolve, reject) => {
      const child = spawn("oxnode", [script.path], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "inherit"]
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => {
        process.stdout.write(chunk);
        output = (output + chunk.toString()).slice(-KEPT_OUTPUT);
      });
      child.on("error", reject);
      child.on("close", (code: number | null) =>
        resolve({ exitCode: code ?? undefined, output })
      );
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error(
      "One-off scripts need SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY."
    );
    return 1;
  }
  const ledger = createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false }
  });

  // Throws on an unexpected file in scripts/one-off/ or an unreadable ledger:
  // without the ledger there is no telling what has already run.
  const pending = await selectPendingScripts(ledger, discoverOneOffScripts());
  if (pending.length === 0) {
    console.log("No pending one-off scripts.");
    return 0;
  }

  const env: Environment = { ...process.env };
  delete env.PGPASSWORD;

  let succeeded = true;
  for (const script of pending) {
    console.log(`Running one-off script ${script.name}`);
    try {
      const result = await run(script, env);
      const outcome = oneOffScriptOutcome(result.exitCode);
      if (outcome === "deferred") {
        console.warn(
          `One-off script ${script.name} deferred; it runs again on the next maintenance release.`
        );
        continue;
      }
      if (outcome === "failed") {
        throw new Error(`exited with ${result.exitCode ?? "a signal"}`);
      }
      const tail = result.output.trim().split("\n").slice(-20).join("\n");

      // ignoreDuplicates: a row may already exist from a retried insert whose
      // first attempt landed. The run is recorded either way; keep that row.
      const { error } = await ledger
        .from("scriptRun")
        .upsert(
          { name: script.name, result: { output: tail } },
          { onConflict: "name", ignoreDuplicates: true }
        );
      if (error) {
        throw new Error(
          `ran but could not be recorded: ${error.message}. It runs again on the next maintenance release.`
        );
      }
      console.log(`Completed one-off script ${script.name}`);
    } catch (error) {
      console.error(
        `One-off script ${script.name} failed:`,
        error instanceof Error ? error.message : error
      );
      succeeded = false;
    }
  }
  if (!succeeded) {
    console.error(
      "One or more one-off scripts failed. They are unrecorded and run again on the next maintenance release."
    );
  }
  return succeeded ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(
      "One-off scripts did not run:",
      error instanceof Error ? error.message : error
    );
    process.exitCode = 1;
  }
);
