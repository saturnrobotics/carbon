"""one-off-runner.ts runs upstream's one-off data scripts once per database.

Each test builds the ops container's layout in a temporary directory: the real
runner and the real ci/src/one-off-scripts.ts, synthetic scripts, and a fake
@supabase/supabase-js whose scriptRun ledger is a JSON file. Node runs the
TypeScript directly (type stripping); a shim stands in for oxnode.
"""

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import prepare_release

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
NODE = shutil.which("node")


def strips_types():
    if not NODE:
        return False
    result = subprocess.run([NODE, "-p", "process.features.typescript"], capture_output=True, text=True)
    return result.returncode == 0 and result.stdout.strip() in {"strip", "transform"}


FAKE_SUPABASE = r"""
const fs = require("node:fs");
const file = process.env.FAKE_LEDGER;
const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (state) => fs.writeFileSync(file, JSON.stringify(state));
exports.createClient = (url, key, options) => {
  const state = read();
  state.clients.push({ url, key, options });
  write(state);
  return {
    from(table) {
      return {
        select(columns) {
          return {
            in(column, names) {
              const state = read();
              state.selects.push({ table, columns, column, names });
              write(state);
              if (state.readError) return Promise.resolve({ data: null, error: { message: state.readError } });
              const rows = state.rows.filter((row) => names.includes(row[column]));
              return Promise.resolve({ data: rows.map((row) => ({ name: row.name })), error: null });
            }
          };
        },
        upsert(row, options) {
          const state = read();
          state.upserts.push({ table, row, options });
          if (!state.rows.some((existing) => existing.name === row.name)) state.rows.push(row);
          write(state);
          return Promise.resolve({ error: null });
        }
      };
    }
  };
};
"""

# A synthetic script: records what it saw, prints 25 lines, exits with CODE.
SCRIPT = """import { appendFileSync, readdirSync } from "node:fs";
appendFileSync(String(process.env.RUN_LOG), JSON.stringify({
  name: "NAME",
  cwd: readdirSync(process.cwd()),
  pgPassword: process.env.PGPASSWORD ?? null,
  databaseUrl: process.env.SUPABASE_DB_URL ?? null,
}) + "\\n");
for (let line = 1; line <= 25; line++) console.log(`NAME line ${line}`);
process.exitCode = CODE;
"""

ENV = {
    "SUPABASE_URL": "http://kong.test:8000",
    "SUPABASE_SERVICE_ROLE_KEY": "synthetic-service-role",
    "SUPABASE_DB_URL": "postgresql://postgres:synthetic@postgres.test:5432/postgres",
    "PGPASSWORD": "synthetic-password",
}


@unittest.skipUnless(strips_types(), "needs Node.js with TypeScript type stripping")
class OneOffRunnerTests(unittest.TestCase):
    def build(self, scripts, ledger=None):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        (root / "package.json").write_text('{"type": "module"}\n')
        for path, source in (("contrib/deploying/gcp-tailscale/one-off-runner.ts", HERE / "one-off-runner.ts"),
                             ("ci/src/one-off-scripts.ts", REPO / "ci/src/one-off-scripts.ts")):
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(source, root / path)
        client = root / "packages/database/node_modules/@supabase/supabase-js"
        client.mkdir(parents=True)
        (root / "packages/database/package.json").write_text('{"name": "@carbon/database"}\n')
        (client / "package.json").write_text('{"name": "@supabase/supabase-js", "main": "index.js"}\n')
        (client / "index.js").write_text(FAKE_SUPABASE)
        folder = root / "scripts/one-off"
        folder.mkdir(parents=True)
        (folder / "README.md").write_text("synthetic\n")
        for name, code in scripts.items():
            (folder / name).write_text(SCRIPT.replace("NAME", name.removesuffix(".ts")).replace("CODE", str(code)))
        bin_dir = root / "bin"
        bin_dir.mkdir()
        (bin_dir / "oxnode").write_text(f'#!/bin/sh\nexec "{NODE}" "$@"\n')
        (bin_dir / "oxnode").chmod(0o755)
        # The runner's own directory carries a .env.local; a script must not see it.
        caller = root / "caller"
        caller.mkdir()
        (caller / ".env.local").write_text("SUPABASE_URL=http://wrong.test\n")
        (root / "ledger.json").write_text(json.dumps({"rows": [], "clients": [], "selects": [], "upserts": [], **(ledger or {})}))
        self.root = root
        return root

    def run_runner(self, **overrides):
        env = {"PATH": f"{self.root / 'bin'}{os.pathsep}{os.environ['PATH']}", "FAKE_LEDGER": str(self.root / "ledger.json"),
               "RUN_LOG": str(self.root / "runs.jsonl"), **ENV, **overrides}
        env = {key: value for key, value in env.items() if value is not None}
        return subprocess.run([NODE, str(self.root / "contrib/deploying/gcp-tailscale/one-off-runner.ts")],
                              cwd=self.root / "caller", env=env, capture_output=True, text=True, timeout=60)

    def ledger(self):
        return json.loads((self.root / "ledger.json").read_text())

    def runs(self):
        log = self.root / "runs.jsonl"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def test_a_completed_script_is_recorded_as_ci_records_it_and_never_runs_again(self):
        self.build({"noop-check.ts": 0})
        result = self.run_runner()
        self.assertEqual(result.returncode, 0, result.stderr)
        ledger = self.ledger()
        self.assertEqual(ledger["clients"], [{"url": ENV["SUPABASE_URL"], "key": ENV["SUPABASE_SERVICE_ROLE_KEY"],
                                              "options": {"auth": {"autoRefreshToken": False, "persistSession": False}}}])
        self.assertEqual(ledger["selects"], [{"table": "scriptRun", "columns": "name", "column": "name", "names": ["noop-check"]}])
        tail = "\n".join(f"noop-check line {line}" for line in range(6, 26))
        self.assertEqual(ledger["upserts"], [{"table": "scriptRun", "row": {"name": "noop-check", "result": {"output": tail}},
                                              "options": {"onConflict": "name", "ignoreDuplicates": True}}])
        self.assertIn("noop-check line 1\n", result.stdout)  # streamed to the deploy log
        # An empty working directory (no .env or .env.local), no raw database
        # password, and the connection the apps use.
        self.assertEqual(self.runs(), [{"name": "noop-check", "cwd": [], "pgPassword": None,
                                        "databaseUrl": ENV["SUPABASE_DB_URL"]}])
        again = self.run_runner()
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertIn("No pending one-off scripts.", again.stdout)
        self.assertEqual(len(self.runs()), 1)
        self.assertEqual(len(self.ledger()["upserts"]), 1)

    def test_a_deferred_script_writes_no_row_and_runs_on_the_next_release(self):
        self.build({"defer-check.ts": 75})
        result = self.run_runner()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("defer-check deferred", result.stderr)
        self.assertEqual(self.ledger()["upserts"], [])
        self.assertEqual(self.run_runner().returncode, 0)
        self.assertEqual(len(self.runs()), 2)

    def test_a_failed_script_fails_the_deploy_after_the_others_run(self):
        self.build({"fail-check.ts": 3, "noop-check.ts": 0})
        result = self.run_runner()
        self.assertEqual(result.returncode, 1)
        self.assertIn("fail-check failed: exited with 3", result.stderr)
        self.assertEqual([run["name"] for run in self.runs()], ["fail-check", "noop-check"])
        self.assertEqual([upsert["row"]["name"] for upsert in self.ledger()["upserts"]], ["noop-check"])
        # The failed script is retried; the completed one is not.
        self.assertEqual(self.run_runner().returncode, 1)
        self.assertEqual([run["name"] for run in self.runs()], ["fail-check", "noop-check", "fail-check"])

    def test_nothing_runs_without_a_readable_ledger_a_clean_folder_or_credentials(self):
        cases = {
            "unreadable ledger": ({"noop-check.ts": 0}, {"readError": "permission denied"}, {},
                                  "Failed to read scriptRun ledger: permission denied"),
            "unexpected file": ({"noop-check.ts": 0, "noop-check.test.ts": 0}, None, {},
                                "Unexpected file(s) in scripts/one-off/: noop-check.test.ts"),
            "no service role key": ({"noop-check.ts": 0}, None, {"SUPABASE_SERVICE_ROLE_KEY": None},
                                    "need SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY"),
            "no API URL": ({"noop-check.ts": 0}, None, {"SUPABASE_URL": None},
                           "need SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY"),
        }
        for label, (scripts, ledger, env, message) in cases.items():
            with self.subTest(label):
                self.build(scripts, ledger)
                result = self.run_runner(**env)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(message, result.stderr)
                self.assertEqual(self.runs(), [])
                self.assertEqual(self.ledger()["upserts"], [])

    def test_no_scripts_is_a_quiet_success(self):
        self.build({})
        result = self.run_runner()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.ledger()["selects"], [])


class OneOffDeployTests(unittest.TestCase):
    def test_maintenance_runs_pending_scripts_after_migrations_before_the_apps_start(self):
        script = (HERE / "host-deploy.sh").read_text()
        block = script[script.index("  maintenance-apply)\n"):]
        block = block[:block.index("\n    ;;\n")]
        migrate = block.index("supabase migration up --include-all")
        seed = block.index("ops pnpm run db:seed")
        runner = block.index("pnpm exec oxnode /repo/contrib/deploying/gcp-tailscale/one-off-runner.ts")
        self.assertTrue(block.endswith("\n    compose up -d"))
        start = block.rindex("compose up -d")
        self.assertLess(migrate, seed)
        self.assertLess(seed, runner)
        self.assertLess(runner, start)
        self.assertRegex(block[runner:start], r'\|\| fail "One-off data scripts failed')
        self.assertIsNone(re.search(r"one-off-runner", script[:script.index("  maintenance-apply)\n")]))

    def test_a_new_one_off_script_requires_a_maintenance_release(self):
        for path in ("scripts/one-off", "ci/src/one-off-scripts.ts", prepare_release.HERE_REL + "one-off-runner.ts"):
            self.assertIn(path, prepare_release.MAINTENANCE_PATHS)
            self.assertTrue((REPO / path).exists())


if __name__ == "__main__":
    unittest.main()
