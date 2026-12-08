"""Security and upgrade invariants for the rendered deployment, without a DB."""

import contextlib
import importlib.util
import io
import json
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import urllib.parse

import yaml

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
spec = importlib.util.spec_from_file_location("carbon_render", HERE / "render.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class PrivateStackTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name)
        self.output = self.state / "prepared"
        self.config = {
            "ERP_HOST": "erp.example.com", "MES_HOST": "mes.example.com",
            "SUPABASE_HOST": "api.example.com", "DNS_DOMAIN": "example.com",
            "AUTH_ALLOWED_GOOGLE_DOMAIN": "example.com", "TAILSCALE_IP": "100.72.10.8",
            "DEPLOY_REVISION": "a" * 40, "GOOGLE_CLIENT_ID": "unit-test-client",
            "GOOGLE_CLIENT_SECRET": "unit-test-secret-not-a-real-credential",
            "SOURCE_CODE_URL": "https://github.com/example/carbon/tree/" + "a" * 40,
        }
        module.render(self.config, REPO, self.output, self.state)
        self.stack = json.loads((self.output / "compose.json").read_text())

    def test_erp_health_probe_sends_configured_host_and_checks_dependency_health(self):
        self.check_application_health_probe("erp", "healthy")

    def test_mes_health_probe_sends_configured_host_and_checks_dependency_health(self):
        self.check_application_health_probe("mes", "healthy")

    def test_health_probes_expect_the_status_each_app_route_returns(self):
        # Upstream owns the health routes. When one changes the status it
        # returns, the probe would mark the app unhealthy and fail the deploy
        # after migrations, with the apps down.
        routes = {"erp": "apps/erp/app/routes/health.ts",
                  "mes": "apps/mes/app/routes/_public+/health.tsx"}
        for service, route in routes.items():
            with self.subTest(service=service):
                probe = " ".join(self.stack["services"][service]["healthcheck"]["test"])
                expected = re.search(r"\.status === '([a-z]+)'", probe).group(1)
                source = (REPO / route).read_text()
                self.assertIsNotNone(re.search(r'status:[^,}]*"' + expected + '"', source),
                                     f"{route} no longer returns status {expected!r}; update render.py's probe")

    def check_application_health_probe(self, service, healthy_status):
        responses = [(200, json.dumps({"status": healthy_status}), 0),
                     (200, '{"status":"degraded"}', 1),
                     (500, '{"status":"healthy"}', 1),
                     (302, '{"status":"healthy"}', 1),
                     (200, 'not json', 1),
                     (200, 'x' * 4097, 1)]
        requests = []

        class HealthHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append((self.path, self.headers.get("Host")))
                status, body = self.server.probe_response
                self.send_response(status)
                self.end_headers()
                self.wfile.write(body.encode())

            def log_message(self, format, *args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), HealthHandler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for status, body, expected in responses:
                    with self.subTest(status=status, body=body):
                        server.probe_response = (status, body)
                        result = subprocess.run(
                            self.stack["services"][service]["healthcheck"]["test"][1:],
                            env={**os.environ, service.upper() + "_URL": f"https://{service}.example.com",
                                 "PORT": str(server.server_port)},
                            capture_output=True, text=True, timeout=10,
                        )
                        self.assertEqual(result.returncode, expected, result.stderr)
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(requests, [("/health", f"{service}.example.com")] * len(responses))

    def test_inngest_discovers_and_calls_the_canonical_private_erp_origin(self):
        for app in ("erp", "mes"):
            self.assertEqual(self.stack["services"][app]["environment"]["INNGEST_SERVE_HOST"],
                             "https://erp.example.com")
        command = self.stack["services"]["inngest"]["command"]
        self.assertEqual(command[command.index("--sdk-url") + 1],
                         "https://erp.example.com/api/inngest")

    def test_preview_matches_real_render_without_writes_or_secret_generation(self):
        config = {**self.config, "POSTGRES_PRIVATE_IP": "10.73.0.2", "POSTGRES_CLIENT_CIDRS": ["10.81.0.0/26"],
                  "PAYMENT_SYNC_COMPANY_ID": "synthetic-company", "MERCURY_API_TOKEN": "synthetic-token"}
        module.render(config, REPO, self.output, self.state)
        expected = json.loads((self.output / "compose.json").read_text())
        before = {str(path.relative_to(self.state)): path.read_bytes()
                  for path in self.state.rglob("*") if path.is_file()}
        with patch.object(module, "write_private", side_effect=AssertionError("preview wrote a file")), \
             patch.object(module, "initialize_secrets", side_effect=AssertionError("preview initialized secrets")), \
             patch.object(module.private_postgres, "certificates", side_effect=AssertionError("preview issued certificates")):
            stack, files = module.render(config, REPO, self.output, self.state, materialize=False)
        self.assertEqual(stack, expected)
        self.assertEqual(files[str(self.output.resolve() / "Caddyfile")], (self.output / "Caddyfile").read_text())
        self.assertEqual(before, {str(path.relative_to(self.state)): path.read_bytes()
                                 for path in self.state.rglob("*") if path.is_file()})

    def test_invoice_inference_is_server_only_and_preserves_private_ingress(self):
        config = {**self.config, "PROJECT_ID": "example-project", "INVOICE_INTAKE_ENABLED": "true",
                  "INVOICE_AI_PROJECT": "example-project", "INVOICE_AI_LOCATION": "us",
                  "INVOICE_AI_PRICE_VERIFIED_AT": "2026-09-06",
                  "INVOICE_AI_INPUT_PRICE_USD_PER_MILLION": "1.65", "INVOICE_AI_OUTPUT_PRICE_USD_PER_MILLION": "9.90"}
        module.render(config, REPO, self.output, self.state)
        stack = json.loads((self.output / "compose.json").read_text())
        self.assertEqual(stack["services"]["erp"]["environment"]["INVOICE_AI_LOCATION"], "us")
        for name, service in stack["services"].items():
            if name != "erp":
                self.assertNotIn("INVOICE_AI_PROJECT", service.get("environment", {}))
        self.assertEqual([name for name, service in stack["services"].items() if "ports" in service], ["caddy"])

    def test_portal_receiver_inputs_change_only_the_erp_service(self):
        registry = json.dumps({"version": 1, "receiver": {"id": "carbon-erp", "audience": "https://erp.example.com"}, "callers": [{"callerId": "portal-query", "serviceAccountSubject": "synthetic-subject-1", "sourceIapAudience": "/projects/0/global/backendServices/0", "operations": ["portal_resolveItems"], "capabilities": ["portal.read"], "requiredAccessLevels": []}]})
        config = {**self.config, "PORTAL_RECEIVER_AUDIENCE": "https://erp.example.com", "PORTAL_TRUSTED_CALLERS_JSON": registry}
        stack, files = module.render(config, REPO, self.output, self.state, materialize=False)
        secret = str(self.state / "secrets/portal_trusted_callers_json")
        self.assertEqual(files.pop(secret), registry)
        self.assertNotIn("synthetic-subject-1", json.dumps(stack))
        erp, baseline_erp = stack["services"]["erp"], self.stack["services"]["erp"]
        self.assertEqual(erp["environment"].pop("PORTAL_RECEIVER_AUDIENCE"), "https://erp.example.com")
        self.assertEqual(erp["environment"].pop("PORTAL_TRUSTED_CALLERS_JSON"), "__PORTAL_TRUSTED_CALLERS_JSON__")
        self.assertEqual(baseline_erp["environment"].pop("PORTAL_RECEIVER_AUDIENCE"), "")
        self.assertEqual(baseline_erp["environment"].pop("PORTAL_TRUSTED_CALLERS_JSON"), "")
        self.assertEqual(erp["secrets"], baseline_erp["secrets"] + ["portal_trusted_callers_json"])
        erp["secrets"] = baseline_erp["secrets"]
        self.assertEqual(stack["secrets"].pop("portal_trusted_callers_json"), {"file": secret})
        self.assertEqual(stack, self.stack)
        self.assertNotIn("PORTAL_RECEIVER_AUDIENCE", self.stack["services"]["mes"]["environment"])
        self.assertNotIn("PORTAL_TRUSTED_CALLERS_JSON", self.stack["services"]["mes"]["environment"])

    HQ = {"HQ_SIGN_IN_ENABLED": "true", "HQ_ISSUER": "https://hq.example.com",
          "HQ_OIDC_CARBON_SECRET": "synthetic-hq-client-secret-" + "x" * 16}

    def test_hq_sign_in_is_off_by_default_and_staged_inputs_change_nothing(self):
        for app in ("erp", "mes"):
            self.assertEqual(self.stack["services"][app]["environment"]["AUTH_PROVIDERS"], "google")
        for name in ("gotrue", "gotrue-bootstrap"):
            self.assertFalse([key for key in self.stack["services"][name]["environment"] if "KEYCLOAK" in key or "SESSIONS" in key])
            # The template's hour-long access tokens are kept until HQ is on.
            self.assertEqual(self.stack["services"][name]["environment"]["GOTRUE_JWT_EXP"], "3600")
        self.assertNotIn("hq_oidc_carbon_secret", self.stack["secrets"])
        staged = {**self.config, **self.HQ, "HQ_SIGN_IN_ENABLED": "false"}
        warnings = io.StringIO()
        with contextlib.redirect_stderr(warnings):
            stack, files = module.render(staged, REPO, self.output, self.state, materialize=False)
        self.assertEqual(stack, self.stack)
        self.assertEqual(warnings.getvalue(), "")
        self.assertNotIn(self.HQ["HQ_OIDC_CARBON_SECRET"], json.dumps(files))

    def test_hq_sign_in_keeps_google_as_break_glass_and_changes_only_auth(self):
        warnings = io.StringIO()
        with contextlib.redirect_stderr(warnings):
            stack, files = module.render({**self.config, **self.HQ}, REPO, self.output, self.state, materialize=False)
        # Before cutover a person HQ denies can still choose Google: say so.
        self.assertEqual(warnings.getvalue().splitlines(), [module.hq_sign_in.GATING_WARNING])
        self.assertIn("applies only once Google sign-in is off (cutover)", module.hq_sign_in.GATING_WARNING)
        secret = str(self.state / "secrets/hq_oidc_carbon_secret")
        self.assertEqual(files.pop(secret), self.HQ["HQ_OIDC_CARBON_SECRET"])
        self.assertNotIn(self.HQ["HQ_OIDC_CARBON_SECRET"], json.dumps(stack))
        auth, baseline_auth = stack["services"]["gotrue"], self.stack["services"]["gotrue"]
        self.assertEqual(baseline_auth["environment"].pop("GOTRUE_JWT_EXP"), "3600")
        self.assertEqual({key: auth["environment"].pop(key) for key in list(auth["environment"])
                          if "KEYCLOAK" in key or "SESSIONS" in key or key == "GOTRUE_JWT_EXP"}, {
            "GOTRUE_EXTERNAL_KEYCLOAK_ENABLED": "true",
            "GOTRUE_EXTERNAL_KEYCLOAK_CLIENT_ID": "carbon",
            "GOTRUE_EXTERNAL_KEYCLOAK_SECRET": "__HQ_OIDC_CARBON_SECRET__",
            "GOTRUE_EXTERNAL_KEYCLOAK_URL": "https://hq.example.com/oidc/keycloak",
            "GOTRUE_EXTERNAL_KEYCLOAK_REDIRECT_URI": "https://api.example.com/auth/v1/callback",
            # HQ revocation reaches Carbon: refreshes stop after these limits.
            "GOTRUE_SESSIONS_TIMEBOX": "12h",
            "GOTRUE_SESSIONS_INACTIVITY_TIMEOUT": "2h",
            # HQ plan 0006B (B6, Q6): API access ends within one 15-minute token.
            "GOTRUE_JWT_EXP": "900",
        })
        self.assertEqual(auth["environment"]["GOTRUE_EXTERNAL_GOOGLE_ENABLED"], "true")
        self.assertEqual(auth["secrets"], baseline_auth["secrets"] + ["hq_oidc_carbon_secret"])
        auth["secrets"] = baseline_auth["secrets"]
        self.assertEqual(stack["secrets"].pop("hq_oidc_carbon_secret"), {"file": secret})
        for app in ("erp", "mes"):
            self.assertEqual(stack["services"][app]["environment"].pop("AUTH_PROVIDERS"), "hq,google")
            self.stack["services"][app]["environment"].pop("AUTH_PROVIDERS")
        # Bootstrap, the apps and every other service are otherwise byte-identical.
        self.assertEqual(stack, self.stack)

    def test_hq_cutover_disables_google_but_keeps_its_credentials_for_break_glass(self):
        config = {**self.config, **self.HQ, "GOOGLE_SIGN_IN_ENABLED": "false"}
        warnings = io.StringIO()
        with contextlib.redirect_stderr(warnings):
            module.render(config, REPO, self.output, self.state)
        self.assertEqual(warnings.getvalue(), "")
        stack = json.loads((self.output / "compose.json").read_text())
        auth = stack["services"]["gotrue"]
        self.assertEqual(auth["environment"]["GOTRUE_EXTERNAL_GOOGLE_ENABLED"], "false")
        self.assertEqual(auth["environment"]["GOTRUE_EXTERNAL_KEYCLOAK_ENABLED"], "true")
        self.assertEqual(auth["environment"]["GOTRUE_SESSIONS_TIMEBOX"], "12h")
        self.assertEqual(auth["environment"]["GOTRUE_SESSIONS_INACTIVITY_TIMEOUT"], "2h")
        self.assertEqual(auth["environment"]["GOTRUE_JWT_EXP"], "900")
        self.assertIn("google_client_secret", auth["secrets"])
        for app in ("erp", "mes"):
            self.assertEqual(stack["services"][app]["environment"]["AUTH_PROVIDERS"], "hq")
            self.assertNotIn("hq_oidc_carbon_secret", stack["services"][app].get("secrets", []))
        bootstrap = stack["services"]["gotrue-bootstrap"]
        self.assertEqual(bootstrap["environment"]["GOTRUE_EXTERNAL_GOOGLE_ENABLED"], "false")
        self.assertEqual(bootstrap["environment"]["GOTRUE_JWT_EXP"], "3600")
        self.assertFalse([key for key in bootstrap["environment"] if "KEYCLOAK" in key or "SESSIONS" in key])
        self.assertNotIn("hq_oidc_carbon_secret", bootstrap["secrets"])
        self.assertEqual([name for name, service in stack["services"].items() if "hq_oidc_carbon_secret" in service.get("secrets", [])], ["gotrue"])
        path = self.state / "secrets/hq_oidc_carbon_secret"
        self.assertEqual(path.read_text(), self.HQ["HQ_OIDC_CARBON_SECRET"])
        self.assertEqual(path.stat().st_mode & 0o777, 0o444)
        self.assertNotIn(self.HQ["HQ_OIDC_CARBON_SECRET"], (self.output / "compose.json").read_text())
        subprocess.run(["docker", "compose", "--file", str(self.output / "compose.json"), "config", "--quiet"], check=True)

    def test_hq_access_token_lifetime_leaves_carbons_refresh_window_room(self):
        # ERP and MES refresh a token once REFRESH_ACCESS_TOKEN_THRESHOLD seconds
        # or less remain (server), and the browser provider at its own hard-coded
        # ten minutes. A lifetime at or under either would refresh on every
        # request and redirect every page load to itself.
        def seconds(path, pattern):
            match = re.search(pattern, (REPO / path).read_text())
            self.assertIsNotNone(match, f"{path} no longer declares its refresh threshold")
            return eval(match[1], {"__builtins__": {}})  # a literal such as 60 * 10

        thresholds = [
            seconds("packages/env/src/index.ts", r"export const REFRESH_ACCESS_TOKEN_THRESHOLD = ([0-9 *]+);"),
            seconds("packages/auth/src/lib/supabase/provider.tsx", r"canRefresh && expiresAt - ([0-9 *]+) < now\)"),
        ]
        lifetime = int(module.hq_sign_in.ACCESS_TOKEN_LIFETIME)
        self.assertEqual(lifetime, 900)
        for threshold in thresholds:
            self.assertGreaterEqual(lifetime - threshold, 300, "keep at least five minutes between refreshes")

    def test_hq_sign_in_inputs_fail_closed_without_echoing_the_secret(self):
        cases = [
            {"HQ_SIGN_IN_ENABLED": "1"}, {"HQ_SIGN_IN_ENABLED": True}, {"GOOGLE_SIGN_IN_ENABLED": "no"},
            {"HQ_ISSUER": ""}, {"HQ_ISSUER": "http://hq.example.com"}, {"HQ_ISSUER": "https://hq.example.com/"},
            {"HQ_ISSUER": "https://hq.example.com/oidc/keycloak"}, {"HQ_ISSUER": "https://HQ.example.com"},
            {"HQ_ISSUER": "https://hq.example.com:8443"}, {"HQ_ISSUER": "https://user@hq.example.com"},
            {"HQ_OIDC_CARBON_SECRET": ""}, {"HQ_OIDC_CARBON_SECRET": "too-short-synthetic-secret"},
            {"HQ_OIDC_CARBON_SECRET": "replace-with-the-hq-oidc-client-secret-or-remove-this-key"},
            {"HQ_OIDC_CARBON_SECRET": "synthetic secret with spaces and enough length"},
            {"HQ_OIDC_CARBON_SECRET": "synthetic-hq-client-secret\n" + "x" * 32},
            {"HQ_SIGN_IN_ENABLED": "false", "GOOGLE_SIGN_IN_ENABLED": "false"},
        ]
        for changes in cases:
            with self.subTest(changes=changes):
                with patch.object(module, "initialize_secrets") as initialize:
                    with self.assertRaises(ValueError) as raised:
                        module.render({**self.config, **self.HQ, **changes}, REPO, self.output, self.state)
                    initialize.assert_not_called()
                self.assertNotIn("synthetic-hq-client-secret", str(raised.exception))

    CLAIM = {"AUTHZ_API_CLAIM_REQUIRED": "true"}
    GATED_PATHS = {"/rest/v1/": "api:supabase.rest", "/storage/v1/": "api:supabase.storage",
                   "/realtime/v1/": "api:supabase.realtime", "/realtime/v1/api": "api:supabase.realtime",
                   "/functions/v1/": "api:supabase.functions"}
    OPEN_PATHS = {"/verify", "/auth/v1/verify", "/auth/v1/callback", "/auth/v1/authorize", "/auth/v1/"}

    def render_quietly(self, config):
        with contextlib.redirect_stderr(io.StringIO()):
            return module.render(config, REPO, self.output, self.state, materialize=False)

    def test_authz_api_claim_is_off_by_default_and_its_staged_input_changes_nothing(self):
        gateway = yaml.safe_load((self.output / "kong.yml").read_text())
        # While the claim is off, the only pre-function is the storage gate.
        checks = {service["name"]: plugin["config"]["access"] for service in gateway["services"]
                  for plugin in service.get("plugins", []) if plugin["name"] == "pre-function"}
        self.assertEqual(checks, {"storage-v1": [(HERE / "auth/kong-storage-gate.lua").read_text()]})
        kong = self.stack["services"]["kong"]["environment"]
        self.assertEqual(kong["KONG_PLUGINS"], "request-transformer,cors,key-auth,acl,basic-auth,pre-function")
        self.assertEqual({key: value for key, value in kong.items() if "UNTRUSTED" in key}, {"KONG_UNTRUSTED_LUA": "sandbox"})
        for config in (self.config, {**self.config, **self.HQ}):
            with self.subTest(hq=config is not self.config):
                baseline = self.render_quietly(config)
                self.assertEqual(self.render_quietly({**config, "AUTHZ_API_CLAIM_REQUIRED": "false"}), baseline)

    def test_authz_api_claim_needs_hq_sign_in_and_fails_closed(self):
        for changes in ({"AUTHZ_API_CLAIM_REQUIRED": "true"}, {**self.HQ, "AUTHZ_API_CLAIM_REQUIRED": True},
                        {**self.HQ, "AUTHZ_API_CLAIM_REQUIRED": "1"}, {**self.HQ, "AUTHZ_API_CLAIM_REQUIRED": "yes"},
                        {**self.HQ, "HQ_SIGN_IN_ENABLED": "false", "AUTHZ_API_CLAIM_REQUIRED": "true"}):
            with self.subTest(changes=changes):
                with patch.object(module, "initialize_secrets") as initialize:
                    with self.assertRaisesRegex(ValueError, "AUTHZ_API_CLAIM_REQUIRED") as raised:
                        module.render({**self.config, **changes}, REPO, self.output, self.state)
                    initialize.assert_not_called()
                self.assertNotIn("synthetic-hq-client-secret", str(raised.exception))

    def test_authz_api_claim_gates_every_api_route_and_changes_only_the_gateway(self):
        baseline, baseline_files = self.render_quietly({**self.config, **self.HQ})
        stack, files = self.render_quietly({**self.config, **self.HQ, **self.CLAIM})
        path = str(self.output.resolve() / "kong.yml")
        gateway = yaml.safe_load(files.pop(path))
        source = (HERE / "auth/kong-authz-api.lua").read_text()
        gate = (HERE / "auth/kong-storage-gate.lua").read_text()
        required = {}
        for service in gateway["services"]:
            checks = [plugin for plugin in service.get("plugins", []) if plugin["name"] == "pre-function"]
            for route in service["routes"]:
                self.assertNotIn("plugins", route)
                for prefix in route["paths"]:
                    required[prefix] = checks
        self.assertEqual(set(required), set(self.GATED_PATHS) | self.OPEN_PATHS)
        for prefix in self.OPEN_PATHS:  # GoTrue issues and refreshes the tokens
            self.assertEqual(required[prefix], [], prefix)
        for prefix, resource in self.GATED_PATHS.items():
            with self.subTest(prefix=prefix):
                # Storage's gate (storage_api.py) runs first, in the same plugin.
                first = [gate] if prefix == "/storage/v1/" else []
                self.assertEqual(required[prefix], [{"name": "pre-function", "config": {
                    "access": first + ['local REQUIRED = "' + resource + '"\n' + source]}}])
        # Without the claim checks the gateway is the one rendered without the claim.
        for service in gateway["services"]:
            for plugin in service.pop("plugins", []):
                if plugin["name"] == "pre-function":
                    plugin["config"]["access"] = [check for check in plugin["config"]["access"] if "local REQUIRED" not in check]
                    if not plugin["config"]["access"]:
                        continue
                service.setdefault("plugins", []).append(plugin)
        self.assertEqual(gateway, yaml.safe_load(baseline_files.pop(path)))
        self.assertEqual(files, baseline_files)
        kong = stack["services"]["kong"]["environment"]
        self.assertEqual({key: kong[key] for key in ("KONG_PLUGINS", "KONG_UNTRUSTED_LUA")}, {
            "KONG_PLUGINS": "request-transformer,cors,key-auth,acl,basic-auth,pre-function",
            "KONG_UNTRUSTED_LUA": "sandbox",
        })
        # Only Kong's JSON decoder enters the sandbox: no I/O, no secret.
        self.assertEqual(kong.pop("KONG_UNTRUSTED_LUA_SANDBOX_REQUIRES"), "cjson.safe")
        self.assertEqual(stack, baseline)
        self.assertNotIn("jwt_secret", stack["services"]["kong"].get("secrets", []))
        self.assertNotIn(self.HQ["HQ_OIDC_CARBON_SECRET"], json.dumps(gateway))

    def test_authz_api_claim_refuses_a_gateway_it_cannot_classify(self):
        claim = module.authz_api_claim
        config = {**self.HQ, "AUTHZ_API_CLAIM_REQUIRED": "true"}
        # The gateway as render.py hands it to the claim, before the storage gate.
        rendered = yaml.safe_load((HERE / "kong.yml").read_text())
        rendered["services"] = [service for service in rendered["services"] if service["name"] not in ("meta", "auth-v1-sso")]
        check = {"name": "pre-function", "config": {"access": ["return"]}}

        def changed(edit):
            copy = json.loads(json.dumps(rendered))
            edit(copy)
            return copy

        def rest(gateway):
            return next(service for service in gateway["services"] if service["name"] == "rest-v1")

        claim.configure(config, changed(lambda g: None), {"environment": {"KONG_PLUGINS": "cors"}}, REPO)
        cases = {
            # An upstream added later (here the admin API) has no rule yet.
            "unclassified upstream": changed(lambda g: g["services"].append({"name": "pg-meta", "url": "http://meta:8080/", "routes": []})),
            "service without url": changed(lambda g: g["services"].append({"name": "rest-v2", "host": "postgrest", "routes": []})),
            # A more specific (route) or second configuration would replace the check.
            "route-level override": changed(lambda g: rest(g)["routes"][0].setdefault("plugins", []).append(check)),
            "service-level override": changed(lambda g: rest(g).setdefault("plugins", []).append(check)),
            "global override": changed(lambda g: g.setdefault("plugins", []).append(check)),
        }
        for label, candidate in cases.items():
            with self.subTest(label), self.assertRaises(ValueError):
                claim.configure(config, candidate, {"environment": {"KONG_PLUGINS": "cors"}}, REPO)
        gateway, kong = changed(lambda g: None), {"environment": {"KONG_PLUGINS": "cors"}}
        claim.configure({**config, "AUTHZ_API_CLAIM_REQUIRED": "false"}, gateway, kong, REPO)
        self.assertEqual((gateway, kong), (rendered, {"environment": {"KONG_PLUGINS": "cors"}}))
        with self.assertRaises(ValueError):
            claim.function('api:supabase.rest" .. os.exit() .. "', "")

    def test_storage_runs_a_patched_release_with_unused_protocols_off(self):
        # GHSA-8rrf-w776-x75g (fixed in 1.80.2) and GHSA-67rp-h2mf-ph72 (1.80.1).
        api = module.storage_api
        storage = self.stack["services"]["storage"]
        self.assertEqual(api.PATCHED, (1, 80, 2))
        self.assertEqual(storage["image"], "supabase/storage-api:v1.84.17")
        self.assertGreaterEqual(api.version(storage["image"]), api.PATCHED)
        upstream = yaml.safe_load((REPO / "contrib/deploying/simple-docker-caddy/docker-compose.prod.yml").read_text())
        expected = {**upstream["services"]["storage"]["environment"],
                    "S3_PROTOCOL_ENABLED": "false", "ICEBERG_ENABLED": "false", "VECTOR_ENABLED": "false"}
        self.assertEqual(storage["environment"], expected)

    def test_storage_pin_never_moves_backwards_and_unknown_images_fail_closed(self):
        api = module.storage_api
        for upstream, expected in (("supabase/storage-api:v1.58.4", api.IMAGE), (api.IMAGE, api.IMAGE),
                                   ("supabase/storage-api:v1.84.9", api.IMAGE),
                                   ("supabase/storage-api:v1.90.0", "supabase/storage-api:v1.90.0"),
                                   ("supabase/storage-api:v2.0.0", "supabase/storage-api:v2.0.0")):
            with self.subTest(upstream=upstream):
                storage = {"image": upstream, "environment": {"S3_PROTOCOL_ENABLED": "true"}}
                api.configure(storage)
                self.assertEqual(storage, {"image": expected, "environment": api.DISABLED})
        for image in ("supabase/storage-api:latest", "supabase/storage-api@sha256:" + "a" * 64,
                      "example.com/storage-api:v9.0.0", "supabase/storage-api:v1.90", None):
            with self.subTest(image=image), self.assertRaises(ValueError):
                api.configure({"image": image, "environment": {}})

    def test_storage_gate_is_the_only_change_to_upstreams_gateway(self):
        gateway = yaml.safe_load((self.output / "kong.yml").read_text())
        gate = {"name": "pre-function", "config": {"access": [(HERE / "auth/kong-storage-gate.lua").read_text()]}}
        storage = [service for service in gateway["services"] if urllib.parse.urlsplit(service["url"]).hostname == "storage"]
        self.assertEqual([service["name"] for service in storage], ["storage-v1"])
        self.assertEqual(storage[0]["plugins"], [{"name": "cors"}, gate])
        storage[0]["plugins"].remove(gate)
        upstream = yaml.safe_load((HERE / "kong.yml").read_text())
        upstream["services"] = [service for service in upstream["services"] if service["name"] not in ("meta", "auth-v1-sso")]
        self.assertEqual(gateway, upstream)

    def test_storage_gate_refuses_a_gateway_it_cannot_judge(self):
        api = module.storage_api
        upstream = yaml.safe_load((HERE / "kong.yml").read_text())
        check = {"name": "pre-function", "config": {"access": ["return"]}}

        def storage(gateway):
            return next(service for service in gateway["services"] if service["name"] == "storage-v1")

        def changed(edit):
            copy = json.loads(json.dumps(upstream))
            edit(copy)
            return copy

        def kong():
            return {"environment": {"KONG_PLUGINS": "cors"}}

        gateway, environment = changed(lambda g: None), kong()
        api.configure_gateway(gateway, environment, REPO)
        self.assertEqual(environment, {"environment": {"KONG_PLUGINS": "cors,pre-function", "KONG_UNTRUSTED_LUA": "sandbox"}})
        cases = {
            "no storage service": changed(lambda g: g["services"].remove(storage(g))),
            "storage named by host": changed(lambda g: (storage(g).pop("url"), storage(g).update(host="storage", port=5000))),
            "storage under a path": changed(lambda g: storage(g).update(url="http://storage:5000/v1/")),
            "route-level plugin": changed(lambda g: storage(g)["routes"][0].setdefault("plugins", []).append(check)),
            "path rewrite": changed(lambda g: storage(g)["plugins"].append({"name": "request-transformer", "config": {"replace": {"uri": "/s3/"}}})),
            "global pre-function": changed(lambda g: g.setdefault("plugins", []).append(check)),
        }
        for label, candidate in cases.items():
            with self.subTest(label), self.assertRaises(ValueError):
                api.configure_gateway(candidate, kong(), REPO)

    def test_only_tailnet_https_is_published(self):
        published = [(name, svc["ports"]) for name, svc in self.stack["services"].items() if "ports" in svc]
        self.assertEqual(published, [("caddy", [{"target": 443, "published": "443", "host_ip": "100.72.10.8", "protocol": "tcp"}])])
        self.assertEqual(self.stack["networks"]["internal"]["driver"], "bridge")
        self.assertNotIn("network_mode", self.stack["services"]["caddy"])

    def test_tailscale_mode_output_is_byte_identical_with_or_without_the_mode_key(self):
        before = {str(path.relative_to(self.output)): path.read_bytes() for path in self.output.rglob("*") if path.is_file()}
        module.render({**self.config, "INGRESS_MODE": "tailscale"}, REPO, self.output, self.state)
        after = {str(path.relative_to(self.output)): path.read_bytes() for path in self.output.rglob("*") if path.is_file()}
        self.assertEqual(before, after)
        # The proxy configuration predates private-lb mode; keep it exactly.
        self.assertEqual((self.output / "Caddyfile").read_text(), TAILSCALE_CADDYFILE)
        caddy = self.stack["services"]["caddy"]
        self.assertEqual(caddy["networks"], {"internal": {"aliases": ["erp.example.com", "mes.example.com", "api.example.com"]}})
        self.assertEqual(caddy["volumes"][0]["source"], str(self.output.resolve() / "Caddyfile"))
        self.assertEqual(caddy["volumes"][-1], {"type": "bind", "source": str(self.state / "tls"), "target": "/tls", "read_only": True})
        self.assertNotIn("healthz", json.dumps(self.stack))
        with self.assertRaises(KeyError):  # tailscale mode still requires the tailnet address
            module.render({key: value for key, value in self.config.items() if key != "TAILSCALE_IP"}, REPO, self.output, self.state)

    def test_each_application_keeps_its_own_config_digest(self):
        config = {**self.config, "RELEASE_PLAN": {"services": {
            "erp": {"config_digest": "sha256:" + "1" * 64},
            "mes": {"config_digest": "sha256:" + "2" * 64},
        }}}
        module.render(config, REPO, self.output, self.state)
        stack = json.loads((self.output / "compose.json").read_text())
        self.assertEqual(stack["services"]["erp"]["labels"]["com.carbon.release.config-digest"], "sha256:" + "1" * 64)
        self.assertEqual(stack["services"]["mes"]["labels"]["com.carbon.release.config-digest"], "sha256:" + "2" * 64)

    def test_public_addresses_and_config_injection_are_rejected(self):
        for ip in ("0.0.0.0", "127.0.0.1", "192.168.1.2", "::", "100.128.0.1"):
            with self.subTest(ip=ip), self.assertRaises(ValueError):
                module.render({**self.config, "TAILSCALE_IP": ip}, REPO, self.output, self.state)
        with self.assertRaises(ValueError):
            module.render({**self.config, "ERP_HOST": "erp.example.com { respond 200 }"}, REPO, self.output, self.state)

    def test_kong_replaces_upstreams_envoy_gateway(self):
        services = self.stack["services"]
        self.assertNotIn("gateway", services)
        kong = services["kong"]
        self.assertEqual(kong["image"], "kong:2.8.1")
        self.assertEqual(kong["volumes"], [{"type": "bind", "source": str(self.output.resolve() / "kong.yml"),
                                            "target": "/home/kong/kong.yml", "read_only": True}])
        self.assertEqual(kong["healthcheck"]["test"], ["CMD", "kong", "health"])
        self.assertEqual(services["edge-runtime"]["environment"]["SUPABASE_URL"], "http://kong:8000")
        self.assertNotRegex(json.dumps(self.stack), r"\bgateway:\d")
        self.assertNotIn("envoy", json.dumps(self.stack))
        self.assertIn("reverse_proxy kong:8000", (self.output / "Caddyfile").read_text())

    def test_kong_gateway_fails_closed_on_an_unexpected_upstream(self):
        gateway = module.kong_gateway

        def upstream(**changes):
            services = {"gateway": {"image": "envoyproxy/envoy:v1.39.1"},
                        "edge-runtime": {"environment": {"SUPABASE_URL": "http://gateway:8000"}}}
            services.update(changes)
            return services

        services = upstream()
        gateway.configure(services, Path("/prepared/kong.yml"))
        self.assertEqual(services["edge-runtime"]["environment"]["SUPABASE_URL"], "http://kong:8000")
        cases = {
            "no gateway": {"gateway": None},
            "not envoy": {"gateway": {"image": "kong:3.9.0"}},
            "kong already present": {"kong": {"image": "kong:2.8.1"}},
            "gateway named outside environment": {"studio": {"command": ["--api", "http://gateway:8000"]}},
        }
        for label, changes in cases.items():
            services = upstream(**changes)
            if services["gateway"] is None:
                del services["gateway"]
            with self.subTest(label), self.assertRaisesRegex(ValueError, "kong_gateway.py"):
                gateway.configure(services, Path("/prepared/kong.yml"))

    def test_vendored_kong_routes_are_upstreams_last_kong_table(self):
        routes = yaml.safe_load((HERE / "kong.yml").read_text())
        self.assertEqual([service["name"] for service in routes["services"]], [
            "auth-verify", "auth-v1-open", "auth-v1-open-callback", "auth-v1-open-authorize", "auth-v1",
            "auth-v1-sso", "rest-v1", "realtime-v1-ws", "realtime-v1-rest", "storage-v1", "functions-v1", "meta"])
        rendered = module.kong_gateway.routes(REPO)
        self.assertEqual([service["name"] for service in rendered["services"]],
                         [service["name"] for service in routes["services"] if service["name"] not in ("meta", "auth-v1-sso")])
        self.assertEqual(REPO / module.kong_gateway.SOURCE, HERE / "kong.yml")

    def test_supavisor_is_omitted_and_the_apps_connect_directly(self):
        services = self.stack["services"]
        self.assertNotIn("supavisor", services)
        self.assertNotIn("supavisor", json.dumps(self.stack))
        for app in ("erp", "mes"):
            env = services[app]["environment"]
            self.assertNotIn("SUPABASE_DB_POOLER_URL", env)
            self.assertTrue(env["SUPABASE_DB_URL"].startswith("postgresql://postgres:__POSTGRES_PASSWORD__@postgres:5432/"))
        self.assertFalse(any("03-pooler.sh" in json.dumps(volume) for volume in services["postgres"]["volumes"]))
        self.assertFalse({"supavisor_secret_key_base", "supavisor_vault_enc_key"} & set(self.stack["secrets"]))
        for label, edit in {
            "no supavisor": lambda s: s.pop("supavisor"),
            "no pooler URL": lambda s: s["mes"]["environment"].pop("SUPABASE_DB_POOLER_URL"),
            "no init script": lambda s: s["postgres"].update(volumes=[]),
            "another caller": lambda s: s.update(worker={"environment": {"DB": "postgres://x@supavisor:6543/postgres"}}),
        }.items():
            upstream = {
                "supavisor": {}, "postgres": {"volumes": [{"type": "bind", "source": "/r/contrib/deploying/simple-docker-caddy/postgres/03-pooler.sh"}]},
                **{app: {"environment": {"SUPABASE_DB_POOLER_URL": "postgresql://postgres.carbon:p@supavisor:6543/postgres"}} for app in ("erp", "mes")},
            }
            edit(upstream)
            with self.subTest(label), self.assertRaisesRegex(ValueError, "supavisor.py"):
                module.supavisor.omit(upstream)

    def test_imgproxy_serves_storage_transforms_privately(self):
        services = self.stack["services"]
        self.assertEqual(services["storage"]["environment"]["IMGPROXY_URL"], "http://imgproxy:5001")
        self.assertEqual(services["storage"]["environment"]["ENABLE_IMAGE_TRANSFORMATION"], "true")
        self.assertNotIn("ports", services["imgproxy"])
        self.assertEqual(services["imgproxy"]["healthcheck"]["test"], ["CMD", "imgproxy", "health"])

    def test_email_is_off_unless_a_resend_key_is_supplied(self):
        for app in ("erp", "mes"):
            env = self.stack["services"][app]["environment"]
            # The generated placeholder must never reach the app's Resend fallback.
            self.assertNotIn("RESEND_API_KEY", env)
            self.assertNotIn("DISABLE_RESEND", env)
            self.assertNotIn("resend_api_key", self.stack["services"][app]["secrets"])
            self.assertEqual(env["SMTP_FROM"], "Carbon <no-reply@example.com>")
            self.assertEqual(env.get("SMTP_HOST", ""), "")
        stack, _ = self.render_quietly({**self.config, "RESEND_API_KEY": "synthetic-resend-key", "RESEND_DOMAIN": "mail.example.com"})
        erp, mes = stack["services"]["erp"], stack["services"]["mes"]
        self.assertEqual(erp["environment"]["RESEND_API_KEY"], "__RESEND_API_KEY__")
        self.assertIn("resend_api_key", erp["secrets"])
        self.assertNotIn("RESEND_API_KEY", mes["environment"])
        self.assertNotIn("resend_api_key", mes["secrets"])
        for service in (erp, mes):
            self.assertEqual(service["environment"]["SMTP_FROM"], "Carbon <no-reply@mail.example.com>")
        self.assertNotIn("synthetic-resend-key", json.dumps(stack))

    def test_no_database_admin_api_is_routed(self):
        self.assertNotIn("studio", self.stack["services"])
        self.assertNotIn("meta", self.stack["services"])
        gateway = yaml.safe_load((self.output / "kong.yml").read_text())
        self.assertFalse(any(service["name"] == "meta" for service in gateway["services"]))

    def test_mes_callback_query_is_allowlisted_without_a_host_or_path_wildcard(self):
        allowed = self.stack["services"]["gotrue"]["environment"]["GOTRUE_URI_ALLOW_LIST"].split(",")
        self.assertEqual(
            allowed,
            [
                "https://erp.example.com",
                "https://erp.example.com/callback",
                "https://mes.example.com",
                "https://mes.example.com/callback",
                "https://mes.example.com/callback[?]redirectTo=**",
            ],
        )

    def test_google_policy_and_bootstrap_isolation(self):
        auth = self.stack["services"]["gotrue"]
        self.assertEqual(auth["environment"]["GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED"], "true")
        self.assertEqual(auth["environment"]["GOTRUE_EXTERNAL_EMAIL_ENABLED"], "false")
        bootstrap = self.stack["services"]["gotrue-bootstrap"]
        self.assertEqual(bootstrap["profiles"], ["bootstrap"])
        self.assertEqual(bootstrap["environment"]["GOTRUE_EXTERNAL_GOOGLE_ENABLED"], "false")
        self.assertNotIn("ports", bootstrap)
        for app in ("erp", "mes"):
            self.assertEqual(self.stack["services"][app]["environment"]["AUTH_PROVIDERS"], "google")

    def test_session_cookie_is_scoped_to_the_app_parent_not_the_email_domain(self):
        config = {
            **self.config,
            "ERP_HOST": "erp.hq.example.com", "MES_HOST": "mes.hq.example.com",
            "AUTH_ALLOWED_GOOGLE_DOMAIN": "mail.example.net",
        }
        module.render(config, REPO, self.output, self.state)
        stack = json.loads((self.output / "compose.json").read_text())
        for app in ("erp", "mes"):
            self.assertEqual(stack["services"][app]["environment"]["DOMAIN"], "hq.example.com")

    def test_persistent_secrets_and_no_secret_values_in_compose(self):
        before = {path.name: path.read_bytes() for path in (self.state / "secrets").iterdir()}
        module.render(self.config, REPO, self.output, self.state)
        after = {path.name: path.read_bytes() for path in (self.state / "secrets").iterdir()}
        self.assertEqual(before, after)
        self.assertNotIn(self.config["GOOGLE_CLIENT_SECRET"], json.dumps(self.stack))
        self.assertEqual((self.state / "secrets").stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.output / "compose.json").stat().st_mode & 0o777, 0o600)

    def test_missing_persistent_key_cannot_silently_rotate_database_credentials(self):
        (self.state / "secrets/postgres_password").unlink()
        with self.assertRaisesRegex(ValueError, "Incomplete persistent secret set"):
            module.render(self.config, REPO, self.output, self.state)

    def test_operator_credentials_rotate_without_rotating_database_keys(self):
        original = (self.state / "secrets/jwt_secret").read_bytes()
        module.render({**self.config, "GOOGLE_CLIENT_SECRET": "replacement-test-secret"}, REPO, self.output, self.state)
        self.assertEqual((self.state / "secrets/google_client_secret").read_text(), "replacement-test-secret")
        self.assertEqual((self.state / "secrets/jwt_secret").read_bytes(), original)
        self.assertNotIn("replacement-test-secret", (self.output / "compose.json").read_text())

    def test_background_jobs_remain_local_and_no_browser_runs(self):
        for name in ("erp", "mes", "ops"):
            env = self.stack["services"][name]["environment"]
            self.assertEqual(env["INNGEST_BASE_URL"], "http://inngest:8288/")
            self.assertNotIn("BROWSERLESS_WS_URL", env)
        # Postgres sends its own events; the edge runtime holds no event key.
        edge = self.stack["services"]["edge-runtime"]
        self.assertFalse([key for key in edge["environment"] if key.startswith("INNGEST_") or key == "BROWSERLESS_WS_URL"])
        self.assertNotIn("inngest_event_key", edge["secrets"])
        self.assertFalse(any("assembler" in name or "assembler" in str(service.get("image", ""))
                             for name, service in self.stack["services"].items()))
        self.assertNotIn("chrome", self.stack["services"])
        self.assertFalse(any("browserless" in str(service.get("image", "")) for service in self.stack["services"].values()))
        self.assertNotIn("http://mes:3000/api/inngest", self.stack["services"]["inngest"]["command"])
        self.assertTrue(self.stack["services"]["edge-runtime"]["volumes"][-1]["source"].endswith("gcp-tailscale/auth/edge-main"))

    def test_operations_use_unstripped_image_and_private_gateway(self):
        ops = self.stack["services"]["ops"]
        self.assertEqual(ops["image"], "carbon/ops:" + "a" * 40)
        self.assertEqual(ops["environment"]["SUPABASE_URL"], "http://kong:8000")
        self.assertEqual(ops["profiles"], ["ops"])
        # The seed stores <base>e/<key> in Vault for util.send_inngest_event.
        self.assertEqual({key: ops["environment"][key] for key in ("INNGEST_BASE_URL", "INNGEST_EVENT_KEY")},
                         {"INNGEST_BASE_URL": "http://inngest:8288/", "INNGEST_EVENT_KEY": "__INNGEST_EVENT_KEY__"})
        self.assertIn("inngest_event_key", ops["secrets"])
        for app in ("erp", "mes"):
            self.assertEqual(self.stack["services"][app]["environment"]["SOURCE_CODE_URL"], self.config["SOURCE_CODE_URL"])
        # One-off scripts: the runner and CI's helpers come read-only from the
        # source checkout, and connect as the apps do.
        for path in ("contrib/deploying/gcp-tailscale/one-off-runner.ts", "ci/src/one-off-scripts.ts"):
            self.assertIn({"type": "bind", "source": str(REPO / path), "target": "/repo/" + path, "read_only": True},
                          ops["volumes"])
            self.assertTrue((REPO / path).is_file())
        self.assertEqual(ops["environment"]["SUPABASE_DB_URL"], self.stack["services"]["erp"]["environment"]["SUPABASE_DB_URL"])
        self.assertIn("__POSTGRES_PASSWORD__@postgres:5432/", ops["environment"]["SUPABASE_DB_URL"])
        self.assertIn("postgres_password", ops["secrets"])

    def test_unaffected_service_keeps_its_own_immutable_source_and_config_identity(self):
        previous = "b" * 40
        config = {
            **self.config,
            "RELEASE_PLAN": {"services": {
                "erp": {"source_commit": "a" * 40, "source_code_url": self.config["SOURCE_CODE_URL"], "image_digest": "sha256:abcdef", "config_mount_path": "/var/lib/carbon/config/abcdef.json"},
                "mes": {"source_commit": previous, "source_code_url": "https://github.com/example/carbon/tree/" + previous, "image_digest": "sha256:123456", "config_mount_path": "/var/lib/carbon/config/123456.json"},
            }},
        }
        module.render(config, REPO, self.output, self.state)
        stack = json.loads((self.output / "compose.json").read_text())
        self.assertEqual(stack["services"]["mes"]["image"], "carbon/mes:" + previous)
        self.assertEqual(stack["services"]["mes"]["environment"]["SOURCE_CODE_URL"], "https://github.com/example/carbon/tree/" + previous)
        self.assertEqual(stack["services"]["mes"]["labels"]["com.carbon.release.config-mount"], "/var/lib/carbon/config/123456.json")

    def test_compose_schema(self):
        subprocess.run(["docker", "compose", "--file", str(self.output / "compose.json"), "config", "--quiet"], check=True)

    def test_optional_postgres_listener_uses_verified_private_tls(self):
        config = {**self.config, "POSTGRES_PRIVATE_IP": "10.73.0.2", "POSTGRES_CLIENT_CIDRS": ["10.81.0.0/26"]}
        module.render(config, REPO, self.output, self.state)
        stack = json.loads((self.output / "compose.json").read_text())
        pg = stack["services"]["postgres"]
        self.assertEqual(pg["ports"], [{"target": 5432, "published": "5432", "host_ip": "10.73.0.2", "protocol": "tcp"}])
        self.assertIn("ssl=on", pg["command"])
        self.assertIn("ssl_min_protocol_version=TLSv1.2", pg["command"])
        self.assertIn("config_file=/etc/postgresql/postgresql.conf", pg["command"])
        self.assertEqual(pg["entrypoint"], ["/usr/local/bin/carbon-secrets-entrypoint.sh"])
        script = (self.output / "private-postgres-entrypoint.sh").read_text()
        self.assertIn("hostnossl all all 10.81.0.0/26 reject", script)
        self.assertIn("hostssl postgres all 10.81.0.0/26 scram-sha-256", script)
        self.assertIn("host all all 10.81.0.0/26 reject", script)
        self.assertIn("host replication all 10.81.0.0/26 reject", script)
        self.assertIn("cat /etc/postgresql/pg_hba.conf >>", script)
        self.assertIn("install -m 600 -o postgres -g postgres", script)
        self.assertTrue(pg["tmpfs"][0].startswith("/run/carbon-private-postgres:"))
        mounted = [item.get("source", "") for item in pg["volumes"] if isinstance(item, dict)]
        self.assertIn(str(self.state / "private-postgres/server.key"), mounted)
        self.assertFalse(any("ca.key" in item for item in mounted))
        tls = self.state / "private-postgres"
        self.assertEqual(tls.stat().st_mode & 0o777, 0o700)
        before = {path.name: path.read_bytes() for path in tls.iterdir()}
        for path in tls.iterdir():
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        subprocess.run(["openssl", "verify", "-CAfile", str(tls / "ca.crt"), "-verify_ip", "10.73.0.2", str(tls / "server.crt")], check=True, capture_output=True)
        module.render(config, REPO, self.output, self.state)
        self.assertEqual(before, {path.name: path.read_bytes() for path in tls.iterdir()})
        subprocess.run(["docker", "compose", "--file", str(self.output / "compose.json"), "config", "--quiet"], check=True)
        with self.assertRaisesRegex(ValueError, "differs from"):
            module.render({**config, "POSTGRES_PRIVATE_IP": "10.73.0.3"}, REPO, self.output, self.state)
        (tls / "ca.key").unlink()
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            module.render(config, REPO, self.output, self.state)

    def test_invalid_private_database_network_is_rejected_before_generating_state(self):
        with patch.object(module.private_postgres, "certificates") as certificates:
            with self.assertRaises(ValueError):
                module.render({**self.config, "POSTGRES_PRIVATE_IP": "0.0.0.0", "POSTGRES_CLIENT_CIDRS": ["0.0.0.0/0"]}, REPO, self.output, self.state)
            certificates.assert_not_called()


TAILSCALE_CADDYFILE = """{
  auto_https off
  servers {
    protocols h1 h2
  }
}

https://erp.example.com {
  tls /tls/live/carbon/fullchain.pem /tls/live/carbon/privkey.pem
  reverse_proxy erp:3000
}

https://mes.example.com {
  tls /tls/live/carbon/fullchain.pem /tls/live/carbon/privkey.pem
  reverse_proxy mes:3000
}

https://api.example.com {
  tls /tls/live/carbon/fullchain.pem /tls/live/carbon/privkey.pem
  reverse_proxy kong:8000
}
"""

ACCOUNT = "carbon-vm@example-project.iam.gserviceaccount.com"


def private_lb_config():
    """Synthetic private-lb settings: example hosts, RFC1918 and Google's documented ranges."""
    return {
        "ERP_HOST": "erp.example.com", "MES_HOST": "mes.example.com", "SUPABASE_HOST": "api.example.com",
        "AUTH_ALLOWED_GOOGLE_DOMAIN": "example.com", "PROJECT_ID": "example-project",
        "DEPLOY_REVISION": "a" * 40, "GOOGLE_CLIENT_ID": "unit-test-client",
        "GOOGLE_CLIENT_SECRET": "unit-test-secret-not-a-real-credential",
        "SOURCE_CODE_URL": "https://github.com/example/carbon/tree/" + "a" * 40,
        "INGRESS_MODE": "private-lb", "NETWORK": "shared-vpc", "SUBNET": "shared-data", "SERVICE_ACCOUNT": ACCOUNT,
        "POSTGRES_PRIVATE_IP": "10.73.8.2", "POSTGRES_CLIENT_CIDRS": ["10.81.0.0/24"],
        "INGRESS_ALLOWLIST": [
            {"name": "shared-allow-proxy-to-carbon", "priority": 1000, "ports": ["tcp:443"], "sources": ["10.73.4.0/26"], "target": ACCOUNT},
            {"name": "shared-allow-hc-to-carbon", "priority": 1000, "ports": ["tcp:443"], "sources": ["35.191.0.0/16", "130.211.0.0/22"], "target": ACCOUNT},
            {"name": "shared-allow-run-to-postgres", "priority": 1000, "ports": ["tcp:5432"], "sources": ["10.81.0.0/24"], "target": ACCOUNT},
            {"name": "shared-allow-iap-ssh-carbon", "priority": 1000, "ports": ["tcp:22"], "sources": ["35.235.240.0/20"], "target": ACCOUNT},
        ],
    }


class PrivateLoadBalancerStackTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name)
        self.output = self.state / "prepared"
        self.config = private_lb_config()
        module.render(self.config, REPO, self.output, self.state)
        self.stack = json.loads((self.output / "compose.json").read_text())

    def test_only_the_private_address_is_published(self):
        published = {name: svc["ports"] for name, svc in self.stack["services"].items() if "ports" in svc}
        self.assertEqual(published, {
            "caddy": [{"target": 443, "published": "443", "host_ip": "10.73.8.2", "protocol": "tcp"}],
            "postgres": [{"target": 5432, "published": "5432", "host_ip": "10.73.8.2", "protocol": "tcp"}],
        })
        self.assertNotIn("100.", json.dumps(published))

    def test_caddy_serves_the_load_balancer_and_its_health_check(self):
        self.assertEqual((self.output / "Caddyfile").read_text(), """{
  auto_https off
  default_sni erp.example.com
  servers {
    protocols h1 h2
    trusted_proxies static 10.73.4.0/26
  }
}

https://erp.example.com {
  tls /tls/live/carbon/fullchain.pem /tls/live/carbon/privkey.pem
  respond /healthz 200
  reverse_proxy erp:3000
}

https://mes.example.com {
  tls /tls/live/carbon/fullchain.pem /tls/live/carbon/privkey.pem
  respond /healthz 200
  reverse_proxy mes:3000
}

https://api.example.com {
  tls /tls/live/carbon/fullchain.pem /tls/live/carbon/privkey.pem
  respond /healthz 200
  reverse_proxy kong:8000
}
""")
        # The same certbot certificates; public health-check ranges are never trusted proxies.
        self.assertIn({"type": "bind", "source": str(self.state / "tls"), "target": "/tls", "read_only": True},
                      self.stack["services"]["caddy"]["volumes"])
        self.assertNotIn("35.191.0.0/16", (self.output / "Caddyfile").read_text())

    def test_private_listener_serves_only_the_client_subnets_over_tls(self):
        script = (self.output / "private-postgres-entrypoint.sh").read_text()
        for line in ("hostnossl all all 10.81.0.0/24 reject", "hostssl postgres all 10.81.0.0/24 scram-sha-256",
                     "host all all 10.81.0.0/24 reject", "host replication all 10.81.0.0/24 reject"):
            self.assertIn(line, script)
        tls = self.state / "private-postgres"
        subprocess.run(["openssl", "verify", "-CAfile", str(tls / "ca.crt"), "-verify_ip", "10.73.8.2", str(tls / "server.crt")],
                       check=True, capture_output=True)

    def test_tailnet_and_incomplete_settings_are_rejected(self):
        incomplete = dict(self.config)
        del incomplete["POSTGRES_PRIVATE_IP"]
        widened = private_lb_config()
        widened["INGRESS_ALLOWLIST"][2]["sources"] = ["10.81.0.0/24", "10.82.0.0/24"]
        for label, config in (("tailnet address", {**self.config, "TAILSCALE_IP": "100.72.10.8"}),
                              ("tailnet hostname", {**self.config, "TAILSCALE_HOSTNAME": "carbon"}),
                              ("portal", {**self.config, "PORTAL_RECEIVER_AUDIENCE": "https://erp.example.com"}),
                              ("no private address", incomplete), ("database widened", widened)):
            with self.subTest(label), self.assertRaises(ValueError):
                module.render(config, REPO, self.output, self.state, materialize=False)

    def test_preview_matches_real_render_without_writes(self):
        before = {str(path.relative_to(self.state)): path.read_bytes() for path in self.state.rglob("*") if path.is_file()}
        with patch.object(module, "write_private", side_effect=AssertionError("preview wrote a file")), \
             patch.object(module, "initialize_secrets", side_effect=AssertionError("preview initialized secrets")), \
             patch.object(module.private_postgres, "certificates", side_effect=AssertionError("preview issued certificates")):
            stack, files = module.render(self.config, REPO, self.output, self.state, materialize=False)
        self.assertEqual(stack, self.stack)
        self.assertEqual(files[str(self.output.resolve() / "Caddyfile")], (self.output / "Caddyfile").read_text())
        self.assertEqual(before, {str(path.relative_to(self.state)): path.read_bytes() for path in self.state.rglob("*") if path.is_file()})

    def test_platform_images_are_patched_in_this_ingress_mode_too(self):
        for name, image in module.service_images.IMAGES.items():
            self.assertEqual(self.stack["services"][name]["image"], image)
        self.assertNotIn("chrome", self.stack["services"])

    def test_storage_is_patched_and_gated_in_this_ingress_mode_too(self):
        storage = self.stack["services"]["storage"]
        self.assertEqual(storage["image"], module.storage_api.IMAGE)
        self.assertEqual({key: storage["environment"][key] for key in module.storage_api.DISABLED}, module.storage_api.DISABLED)
        gateway = yaml.safe_load((self.output / "kong.yml").read_text())
        gate = {"name": "pre-function", "config": {"access": [(HERE / "auth/kong-storage-gate.lua").read_text()]}}
        self.assertIn(gate, next(service for service in gateway["services"] if service["name"] == "storage-v1")["plugins"])
        self.assertIn("pre-function", self.stack["services"]["kong"]["environment"]["KONG_PLUGINS"].split(","))

    def test_release_fingerprints_carry_no_tailnet_address(self):
        runtime_inputs = importlib.import_module("runtime_inputs")
        with patch.object(runtime_inputs.render, "render", wraps=runtime_inputs.render.render) as rendered:
            services, platform = runtime_inputs.materialize(self.config, REPO, {})
        self.assertNotIn("TAILSCALE_IP", rendered.call_args.args[0])
        self.assertEqual(set(services), {"erp", "mes"})
        self.assertIn("caddy", platform["services"])

    def test_compose_schema(self):
        subprocess.run(["docker", "compose", "--file", str(self.output / "compose.json"), "config", "--quiet"], check=True)


if __name__ == "__main__":
    unittest.main()
