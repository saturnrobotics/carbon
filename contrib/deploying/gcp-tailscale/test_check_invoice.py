import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
import os
import shutil
import subprocess

from check_invoice import DATABASE_KEYS, ROOT, check_environment, commands


class InvoiceCheckTest(unittest.TestCase):
    def test_default_does_not_use_inherited_database_or_provider_credentials(self):
        environment = {key: "postgresql://remote/private" for key in DATABASE_KEYS}
        environment["MERCURY_API_TOKEN"] = "example-test-token"
        result = check_environment(environment)
        self.assertTrue(all(key not in result for key in DATABASE_KEYS))
        self.assertEqual(result["MERCURY_API_TOKEN"], "")
        self.assertEqual(result["INVOICE_INTAKE_ENABLED"], "false")
        self.assertIn("--exclude", commands()[-1])

    def test_no_step_builds_the_shared_preset_and_jobs_tests_run_last(self):
        # @carbon/config has no build script: its Vitest preset is source.
        for integration in (False, True):
            with self.subTest(integration=integration):
                sequence = commands(integration)
                self.assertTrue(all("build" not in command for command in sequence))
                self.assertEqual(sequence[-1][1:3], ["--filter", "@carbon/jobs"])
                self.assertTrue(all("@carbon/jobs" not in command for command in commands(integration, erp_only=True)))

    def test_database_fixture_budget_is_bounded_and_does_not_change_unit_tests(self):
        for erp_only in (False, True):
            with self.subTest(erp_only=erp_only):
                integration = commands(integration=True, erp_only=erp_only)
                erp = next(command for command in integration if "apps/erp" in command)
                self.assertIn("--testTimeout=30000", erp)
                self.assertNotIn("--retry", erp)
                self.assertTrue(all("--testTimeout=30000" not in command for command in commands(erp_only=erp_only)))

    def test_integration_rejects_missing_remote_and_unix_socket_databases(self):
        for value in ("", "postgresql://example.com/invoices", "postgresql:///invoices"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                check_environment(dict.fromkeys(DATABASE_KEYS, value), True)
        result = check_environment(dict.fromkeys(DATABASE_KEYS, "postgresql://localhost:55432/invoice_test"), True)
        self.assertEqual(len(commands(True)), 2)
        self.assertTrue(result[DATABASE_KEYS[0]].endswith("invoice_test"))

    def test_app_environment_loading_is_ci_only(self):
        with TemporaryDirectory() as directory:
            source = Path(directory) / "test.env"
            source.write_text('SUPABASE_DB_URL="postgresql://localhost:55432/invoice_test" # generated local URL\n')
            with self.assertRaises(ValueError):
                check_environment({}, True, source)
            result = check_environment({"GITHUB_ACTIONS": "true"}, True, source)
            self.assertTrue(all(result[key].endswith("invoice_test") for key in DATABASE_KEYS))

    def test_public_template_bootstraps_real_environment_symlinks(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            targets = [root / "apps" / app for app in ("erp", "mes", "academy", "starter")]
            targets += [root / "packages" / package for package in ("database", "jobs", "kv")]
            targets.append(root / "packages/database/supabase/functions")
            for target in targets:
                target.mkdir(parents=True, exist_ok=True)
            (root / ".env.local").write_text('ERP_URL="http://localhost:3000"\n')
            command = [str(ROOT / "node_modules/.bin/oxnode"), str(ROOT / "scripts/setup-env-files.ts")]
            # Upstream accepts a missing .env when SESSION_SECRET is set (cloud
            # environments), and CI sets it; this template has neither.
            environment = {key: value for key, value in os.environ.items() if key != "SESSION_SECRET"}
            missing = subprocess.run(command, cwd=root, env=environment, capture_output=True, text=True)
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn("No .env file found", missing.stderr)

            shutil.copyfile(ROOT / ".env.example", root / ".env")
            completed = subprocess.run(command, cwd=root, env=environment, capture_output=True, text=True, check=True)
            self.assertNotIn("Failed to create symlink", completed.stderr)
            for target in targets:
                for name in (".env", ".env.local"):
                    self.assertTrue((target / name).is_symlink())
                    self.assertEqual((target / name).resolve(), root / name)
            self.assertEqual((root / ".env").read_bytes(), (ROOT / ".env.example").read_bytes())


if __name__ == "__main__":
    unittest.main()
