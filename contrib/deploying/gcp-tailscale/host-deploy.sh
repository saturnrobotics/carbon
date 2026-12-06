#!/usr/bin/env bash
# VM-side lifecycle. The caller quiesces and snapshots the data disk between
# prepare and apply. All generated state stays outside the source checkout.
set -euo pipefail
umask 077

readonly STATE=/var/lib/carbon
readonly CONFIG=${1:?Usage: host-deploy.sh CONFIG_JSON REPO_PATH COMMAND}
readonly REPO=${2:?Usage: host-deploy.sh CONFIG_JSON REPO_PATH COMMAND}
readonly ACTION=${3:?Expected prepare, quiesce, routine-migrate, routine-apply, maintenance-apply, finalize, start, check, adopt, prune, or prune-plan}
readonly HERE="$REPO/contrib/deploying/gcp-tailscale"
readonly CURRENT="$STATE/runtime/compose.json"

fail() { printf '%s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "Run this VM helper as root."
[ -f "$CONFIG" ] && [ -f "$REPO/Dockerfile.saturn" ] || fail "Private configuration or source release is missing."

config_value() {
  python3 - "$CONFIG" "$1" <<'PY'
import json, sys
with open(sys.argv[1]) as stream:
    print(json.load(stream)[sys.argv[2]])
PY
}

REVISION=$(config_value DEPLOY_REVISION)
[[ "$REVISION" =~ ^[a-f0-9]{40,64}$ ]] || fail "Invalid source revision."
readonly REVISION
INGRESS_MODE=$(python3 - "$CONFIG" <<'PY'
import json, sys
with open(sys.argv[1]) as stream:
    print(json.load(stream).get("INGRESS_MODE", "tailscale"))
PY
)
[[ "$INGRESS_MODE" =~ ^(tailscale|private-lb)$ ]] || fail "Invalid ingress mode."
readonly INGRESS_MODE
AUTHZ_API_CLAIM_REQUIRED=$(python3 - "$CONFIG" <<'PY'
import json, sys
with open(sys.argv[1]) as stream:
    print(json.load(stream).get("AUTHZ_API_CLAIM_REQUIRED", "false"))
PY
)
[[ "$AUTHZ_API_CLAIM_REQUIRED" =~ ^(true|false)$ ]] || fail "Invalid AUTHZ_API_CLAIM_REQUIRED."
readonly AUTHZ_API_CLAIM_REQUIRED
readonly PREPARED="$STATE/prepared/$REVISION"

compose() { docker compose --project-name carbon --file "$CURRENT" "$@"; }

build_image() {
  local pins pin
  local -a base_args=()
  pins=$(python3 - "$CONFIG" <<'PY'
import json, re, sys
config = json.load(open(sys.argv[1]))
if "RELEASE_BASE_IMAGES" in config:
    pins = config["RELEASE_BASE_IMAGES"]
    expected = {"NODE_IMAGE": "node:26", "NODE_SLIM_IMAGE": "node:26-slim"}
    if not isinstance(pins, dict) or set(pins) != set(expected):
        raise SystemExit("RELEASE_BASE_IMAGES requires both pinned Node images")
    for key, image in expected.items():
        value = pins[key]
        if not isinstance(value, str) or not re.fullmatch(re.escape(image) + r"@sha256:[a-f0-9]{64}", value):
            raise SystemExit("Invalid immutable base image reference for " + key)
        print(key + "=" + value)
PY
  ) || return 1
  while IFS= read -r pin; do
    [ -z "$pin" ] || base_args+=(--build-arg "$pin")
  done <<< "$pins"
  docker build --file "$REPO/Dockerfile.saturn" ${base_args[@]+"${base_args[@]}"} "$@" "$REPO"
}

plan_services() {
  local section=$1
  python3 - "$CONFIG" "$section" <<'PY'
import json, sys
plan = json.load(open(sys.argv[1])).get("RELEASE_PLAN", {})
for name in sorted(plan.get(sys.argv[2], {})):
    if name not in {"erp", "mes"}:
        raise SystemExit("Only app services may use the routine release path")
    print(name)
PY
}

verify_release_cas_and_drift() {
  python3 - "$CONFIG" "$STATE/runtime/release-manifest.json" "$CURRENT" <<'PY'
import json, sys
config, manifest_path, compose_path = map(__import__('pathlib').Path, sys.argv[1:])
plan = json.loads(config.read_text()).get("RELEASE_PLAN", {})
expected = plan.get("expected_generation", 0)
current = json.loads(manifest_path.read_text()) if manifest_path.exists() else {"generation": 0}
if current.get("generation") != expected:
    raise SystemExit("Release manifest generation changed; re-plan before promotion")
if not compose_path.exists():
    raise SystemExit(0)
compose = json.loads(compose_path.read_text())
for name, service in plan.get("services", {}).items():
    observed = service.get("observed_config_digest")
    active = compose.get("services", {}).get(name, {}).get("labels", {}).get("com.carbon.release.config-digest", "")
    if observed and active != observed:
        raise SystemExit("Manual configuration drift for " + name + "; review it before promotion")
PY
  while IFS=$'\t' read -r service expected; do
    [ -n "$expected" ] || continue
    container=$(docker ps --filter label=com.docker.compose.project=carbon --filter "label=com.docker.compose.service=$service" --quiet)
    [ -n "$container" ] || fail "Expected running service $service is absent; review before promotion."
    active=$(docker inspect --format '{{ index .Config.Labels "com.carbon.release.config-digest" }}' "$container")
    [ "$active" = "$expected" ] || fail "Manual configuration drift for $service; review it before promotion."
  done < <(python3 - "$CONFIG" <<'PY'
import json, sys
for name, service in json.load(open(sys.argv[1])).get("RELEASE_PLAN", {}).get("services", {}).items():
    if service.get("observed_config_digest"):
        print(name + "\t" + service["observed_config_digest"])
PY
)
}

promote_selected_compose() {
  python3 - "$CONFIG" "$CURRENT" "$PREPARED/compose.json" <<'PY'
import json, os, sys, tempfile
from pathlib import Path
config, current_path, prepared_path = map(Path, sys.argv[1:])
plan = json.loads(config.read_text()).get("RELEASE_PLAN", {})
selected = set(plan.get("deploy", {}))
prepared = json.loads(prepared_path.read_text())
if current_path.exists():
    current = json.loads(current_path.read_text())
else:
    current = prepared
    selected = set(prepared.get("services", {}))
for name in selected:
    if name not in {"erp", "mes"}:
        raise SystemExit("Only app services may use the routine release path")
    current["services"][name] = prepared["services"][name]
    for secret in prepared["services"][name].get("secrets", []):
        current.setdefault("secrets", {})[secret] = prepared["secrets"][secret]
fd, temporary = tempfile.mkstemp(dir=current_path.parent, prefix="compose.")
with os.fdopen(fd, "w") as stream:
    json.dump(current, stream, indent=2)
    stream.write("\n")
os.chmod(temporary, 0o600)
os.replace(temporary, current_path)
PY
}

restore_selected_compose() {
  local previous="$STATE/runtime/routine-previous-compose.json"
  [ -f "$previous" ] || fail "No previous routine Compose definition is available for app rollback."
  python3 - "$CONFIG" "$CURRENT" "$previous" <<'PY'
import json, os, sys, tempfile
from pathlib import Path
config, current_path, previous_path = map(Path, sys.argv[1:])
selected = set(json.loads(config.read_text()).get("RELEASE_PLAN", {}).get("deploy", {}))
current, previous = json.loads(current_path.read_text()), json.loads(previous_path.read_text())
for name in selected:
    if name not in {"erp", "mes"} or name not in previous.get("services", {}):
        raise SystemExit("Only a previously deployed app may be rolled back automatically")
    current["services"][name] = previous["services"][name]
fd, temporary = tempfile.mkstemp(dir=current_path.parent, prefix="compose.rollback.")
with os.fdopen(fd, "w") as stream:
    json.dump(current, stream, indent=2)
    stream.write("\n")
os.chmod(temporary, 0o600)
os.replace(temporary, current_path)
PY
}

wait_service() {
  local service=$1 elapsed=0 timeout=${2:-240} container status
  while [ "$elapsed" -lt "$timeout" ]; do
    container=$(compose ps --all --quiet "$service")
    if [ -n "$container" ]; then
      status=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container")
      [ "$status" != healthy ] || return 0
    fi
    sleep 5
    elapsed=$((elapsed + 5))
  done
  printf '%s\n' "$service did not become healthy. Inspect its private VM logs with docker compose." >&2
  return 1
}

# service_images.py: a named volume keeps the files of the image that first
# filled it, so a newer supabase/postgres would run with the old supautils.conf
# and extension scripts. Copy the image's /etc/postgresql-custom over the volume
# once per image while PostgreSQL is stopped. The volume also holds the pgsodium
# root key that every Vault secret depends on: the copy refuses an image that
# ships one and fails if the key's checksum changes.
refresh_postgres_config() {
  local volume image
  volume=$(docker volume ls --quiet --filter label=com.docker.compose.project=carbon --filter label=com.docker.compose.volume=pgconfig)
  # A first installation's empty volume is filled from the image on first start.
  [ -n "$volume" ] || return 0
  image=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["services"]["postgres"]["image"])' "$CURRENT")
  # shellcheck disable=SC2016
  docker run --rm --network none --user root --entrypoint sh -e "IMAGE=$image" \
    --volume "$volume:/target" "$image" -c '
      set -eu
      [ "$(cat /target/.carbon-image 2>/dev/null || true)" != "$IMAGE" ] || exit 0
      [ ! -e /etc/postgresql-custom/pgsodium_root.key ] || { echo "The image ships a pgsodium root key; refusing to refresh." >&2; exit 1; }
      before=$(cksum < /target/pgsodium_root.key 2>/dev/null || true)
      cp -a /etc/postgresql-custom/. /target/
      after=$(cksum < /target/pgsodium_root.key 2>/dev/null || true)
      [ "$before" = "$after" ] || { echo "The pgsodium root key changed during the refresh." >&2; exit 1; }
      printf "%s\n" "$IMAGE" > /target/.carbon-image
      echo "Refreshed PostgreSQL configuration from $IMAGE."
    ' || fail "Could not refresh PostgreSQL configuration from $image."
}

apply_selected_services() {
  local service
  while IFS= read -r service; do
    [ -n "$service" ] || continue
    # Explicit propagation is required when called from an if condition: Bash
    # disables errexit there, including inside functions and loop iterations.
    compose up -d --no-deps "$service" || return 1
    wait_service "$service" || return 1
  done < <(plan_services deploy)
}

verify_tailnet() {
  local expected actual
  expected=$(config_value TAILSCALE_IP)
  actual=$(tailscale ip -4)
  [ "$actual" = "$expected" ] || fail "Configured Tailscale address does not match this VM."
  tailscale status --json | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("BackendState") == "Running" else 1)' \
    || fail "Tailscale is not connected."
  tailscale serve status --json | python3 -c 'import json,sys; sys.exit(1 if any((json.load(sys.stdin) or {}).get("AllowFunnel", {}).values()) else 0)' \
    || fail "Tailscale Funnel must be disabled for this private deployment."
}

# private-lb: no tailnet node; Caddy and PostgreSQL bind the VM's private address.
verify_private_address() {
  local expected addresses
  expected=$(config_value POSTGRES_PRIVATE_IP)
  if command -v tailscale >/dev/null || command -v tailscaled >/dev/null; then
    fail "Tailscale must not be installed in private-lb mode."
  fi
  [ ! -e "$STATE/tailscale" ] || fail "A copied Tailscale identity remains on the data disk."
  # Capture, then match. Piped, grep -q exits at its first match, ip gets
  # SIGPIPE listing later interfaces, and pipefail fails a present address.
  addresses=$(ip -4 -o address show scope global) || fail "Cannot list this VM's network addresses."
  grep -qF "inet $expected/" <<<"$addresses" \
    || fail "Configured private address is not on this VM's network interface."
}

verify_ingress() {
  if [ "$INGRESS_MODE" = private-lb ]; then verify_private_address; else verify_tailnet; fi
}

# The address Caddy publishes 443 on: the tailnet IP, or the VM's private IP.
ingress_address() {
  if [ "$INGRESS_MODE" = private-lb ]; then config_value POSTGRES_PRIVATE_IP; else config_value TAILSCALE_IP; fi
}

check_stack() {
  verify_ingress
  for service in postgres storage imgproxy gotrue postgrest redis inngest erp mes kong caddy; do
    # PostgREST is a scratch image with no health probe. Its readiness is also
    # checked by the ERP dependency health response.
    if [ "$service" = postgrest ]; then
      [ -n "$(compose ps --status running --quiet postgrest)" ] || fail "PostgREST is not running."
    else
      wait_service "$service"
    fi
  done
  # Verify private TLS routing and dependencies from the VM's ingress address.
  local host expected
  expected=$(ingress_address)
  host=$(config_value ERP_HOST)
  curl --fail --silent --show-error --max-time 15 --resolve "$host:443:$expected" "https://$host/health" \
    | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("status") == "healthy" else 1)'
  host=$(config_value MES_HOST)
  curl --fail --silent --show-error --max-time 15 --resolve "$host:443:$expected" "https://$host/health" >/dev/null
  host=$(config_value SUPABASE_HOST)
  curl --fail --silent --show-error --max-time 15 --resolve "$host:443:$expected" "https://$host/auth/v1/health" >/dev/null
  if [ "$INGRESS_MODE" = private-lb ]; then
    # The load balancer's health check asks Caddy itself on each host.
    for key in ERP_HOST MES_HOST SUPABASE_HOST; do
      host=$(config_value "$key")
      curl --fail --silent --show-error --max-time 15 --resolve "$host:443:$expected" "https://$host/healthz" >/dev/null
    done
  fi
  # Force a real signed SDK registration after ERP starts; Inngest's boot-time
  # attempt may race the build or migrations on the first deployment.
  compose exec -T erp /usr/local/bin/carbon-secrets-entrypoint.sh node --input-type=module -e '
    const response = await fetch(new URL("/api/inngest", process.env.ERP_URL), {
      method: "PUT", redirect: "error", signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error("Inngest app registration failed: " + response.status);
  '
  # Prove database-triggered jobs reach the local event server: Postgres posts
  # its events through pg_net to the Vault URL the seed stored
  # (util.send_inngest_event). Send the event-queue wake-up the same way and
  # require Inngest to accept it.
  # shellcheck disable=SC2016
  compose exec -T postgres /usr/local/bin/carbon-secrets-entrypoint.sh sh -c \
    'psql -X -q -h 127.0.0.1 -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -f -' <<'SQL' \
    || fail "Postgres cannot send events to Inngest."
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'inngest_event_url') THEN
    RAISE EXCEPTION 'The Vault secret inngest_event_url is not set';
  END IF;
END
$$;
SELECT set_config('carbon.event_request', net.http_post(
  (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'inngest_event_url'),
  jsonb_build_object('name', 'carbon/event-queue.process', 'data', '{}'::jsonb),
  '{}'::jsonb,
  jsonb_build_object('Content-Type', 'application/json')
)::text, false) AS request \gset
DO $$
DECLARE
  response RECORD;
BEGIN
  FOR attempt IN 1..60 LOOP
    SELECT status_code, error_msg INTO response
    FROM net._http_response WHERE id = current_setting('carbon.event_request')::bigint;
    IF FOUND THEN
      IF response.status_code = 200 THEN
        RETURN;
      END IF;
      RAISE EXCEPTION 'Inngest refused the database event: % %', response.status_code, response.error_msg;
    END IF;
    PERFORM pg_sleep(0.5);
  END LOOP;
  RAISE EXCEPTION 'Inngest did not answer the database event';
END
$$;
SQL
  # GHSA-8rrf-w776-x75g, GHSA-67rp-h2mf-ph72 (storage_api.py): Storage runs a
  # patched release, and Kong refuses Storage's S3 protocol and a resumable
  # upload without a bearer token before Storage sees either. Neither request
  # names an object.
  local patched
  patched=$(python3 -c 'import sys; sys.path.insert(0, sys.argv[1]); import storage_api; print(".".join(map(str, storage_api.PATCHED)))' "$HERE")
  compose exec -T -e "STORAGE_PATCHED=$patched" erp /usr/local/bin/carbon-secrets-entrypoint.sh node --input-type=module -e '
    const call = (method, path, headers = {}) => fetch("http://kong:8000/storage/v1" + path, {
      method, headers, redirect: "error", signal: AbortSignal.timeout(10000)
    });
    const version = (await (await call("GET", "/version")).text()).trim();
    const parts = (text) => text.split(".").map(Number);
    const [running, patched] = [parts(version), parts(process.env.STORAGE_PATCHED)];
    const order = running.map((part, index) => part - patched[index]).find((difference) => difference !== 0) ?? 0;
    if (running.length !== 3 || running.some(Number.isNaN) || order < 0) {
      throw new Error("Storage is not a patched release: " + JSON.stringify(version));
    }
    for (const [method, path, headers, status, message] of [
      ["GET", "/s3/", {}, 403, "The S3 protocol is not available"],
      ["POST", "/upload/resumable", { "Tus-Resumable": "1.0.0", "Upload-Length": "0" }, 401, "Resumable uploads require a bearer token"],
    ]) {
      const response = await call(method, path, headers);
      const body = await response.json().catch(() => ({}));
      if (response.status !== status || body.message !== message) {
        throw new Error("Kong storage gate failed: " + method + " " + path + " answered " + response.status);
      }
    }
  '
  # service_images.py: PostgreSQL runs at least the patched minor release.
  local postgres_patched postgres_running
  postgres_patched=$(python3 -c 'import sys; sys.path.insert(0, sys.argv[1]); import service_images; print(service_images.POSTGRES_PATCHED)' "$HERE")
  postgres_running=$(compose exec -T postgres /usr/local/bin/carbon-secrets-entrypoint.sh sh -c \
    'psql -X -h 127.0.0.1 -U supabase_admin -d postgres -At -c "show server_version_num"')
  [[ "$postgres_running" =~ ^[0-9]+$ ]] && [ "$postgres_running" -ge "$postgres_patched" ] \
    && [ "$postgres_running" -lt $(( (postgres_patched / 10000 + 1) * 10000 )) ] \
    || fail "PostgreSQL is not a patched release of the pinned major: $postgres_running"
  # Realtime has no Compose health probe and migrates its own schema on start.
  compose exec -T erp node --input-type=module -e '
    for (let attempt = 1; ; attempt++) {
      const response = await fetch("http://realtime:4000/healthcheck", { signal: AbortSignal.timeout(5000) }).catch(() => null);
      if (response?.ok) break;
      if (attempt === 60) throw new Error("Realtime is not healthy: " + (response ? response.status : "unreachable"));
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  '
  if [ "$AUTHZ_API_CLAIM_REQUIRED" = true ]; then
    # HQ plan 0006B Step 7: Kong refuses a GoTrue-shaped user token without the
    # authz_api claim and passes one with it. Both name no user, live 60 s, and
    # are signed and used inside the ERP container, which holds the JWT secret.
    compose exec -T erp /usr/local/bin/carbon-secrets-entrypoint.sh node --input-type=module -e '
      import { createHmac } from "node:crypto";
      const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const sign = (claims) => {
        const unsigned = encode({ alg: "HS256", typ: "JWT" }) + "." + encode(claims);
        return unsigned + "." + createHmac("sha256", process.env.SUPABASE_JWT_SECRET).update(unsigned).digest("base64url");
      };
      const now = Math.floor(Date.now() / 1000);
      const nobody = "00000000-0000-0000-0000-000000000000";
      const claims = { sub: nobody, session_id: nobody, aud: "authenticated", role: "authenticated", iat: now, exp: now + 60 };
      for (const [extra, denied] of [[{}, true], [{ authz_api: ["api:supabase.rest"] }, false]]) {
        const response = await fetch("http://kong:8000/rest/v1/", {
          headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: "Bearer " + sign({ ...claims, ...extra }) },
          redirect: "error", signal: AbortSignal.timeout(10000)
        });
        if (denied ? response.status !== 403 : [401, 403].includes(response.status)) {
          throw new Error("Kong authz_api check failed: " + response.status);
        }
      }
    '
  fi
  printf '%s\n' "Private ERP, MES, Supabase and event processing passed readiness checks."
}

case "$ACTION" in
  prepare)
    verify_ingress
    [ -f "$STATE/tls/live/carbon/fullchain.pem" ] && [ -f "$STATE/tls/live/carbon/privkey.pem" ] \
      || fail "Obtain the private deployment's DNS-validated certificate first."
    targets=$(plan_services build)
    build_ops=false
    if [ "$(config_value RELEASE_MAINTENANCE)" = True ] || [ -n "$(plan_services migrate)" ]; then
      build_ops=true
    fi
    if [ "$build_ops" = true ] || [ -n "$targets" ]; then
      # Docker shares the data disk with PostgreSQL; a build must never fill it.
      python3 "$HERE/docker_prune.py" guard "$CONFIG" "$STATE"
    fi
    mkdir -p "$PREPARED"
    python3 "$HERE/render.py" "$CONFIG" "$REPO" "$PREPARED"
    docker compose --project-name carbon --file "$PREPARED/compose.json" config --quiet
    if [ "$build_ops" = true ]; then
      build_image --target ops --tag "carbon/ops:$REVISION"
    fi
    for target in $targets; do build_image --build-arg "APP=$target" --tag "carbon/$target:$REVISION"; done
    # Maintenance restarts the stack, but does not invalidate unchanged app images.
    # Verify all reused images and record new IDs before quiescing any service.
    python3 "$HERE/host_release.py" "$CONFIG" "$PREPARED/compose.json"
    printf '%s\n' "Prepared immutable source release; running containers are unchanged."
    ;;
  quiesce)
    if [ -f "$CURRENT" ]; then
      compose --profile bootstrap stop --timeout 120
    fi
    [ -z "$(docker ps --filter label=com.docker.compose.project=carbon --quiet)" ] \
      || fail "Carbon still has running containers; do not snapshot yet."
    sync
    printf '%s\n' "Carbon stopped; snapshot the data disk before apply."
    ;;
  routine-migrate)
    verify_ingress
    [ -f "$CURRENT" ] || fail "Routine migrations require an existing deployment."
    verify_release_cas_and_drift
    # Expansion belongs to the container, after its secret entrypoint ran.
    # shellcheck disable=SC2016
    compose --profile ops run --rm --no-deps ops sh -c \
      'pnpm exec supabase migration up --include-all --db-url "postgresql://supabase_admin:${PGPASSWORD}@postgres:5432/postgres"'
    ;;
  routine-apply)
    verify_ingress
    [ -f "$PREPARED/compose.json" ] || fail "Run prepare before routine-apply."
    verify_release_cas_and_drift
    mkdir -p "$STATE/runtime"
    cp "$CURRENT" "$STATE/runtime/routine-previous-compose.json"
    promote_selected_compose
    if ! apply_selected_services; then
      restore_selected_compose
      apply_selected_services || fail "Changed app rollout and its compatible rollback both failed; inspect private VM state."
      fail "Changed app rollout failed; restored only the compatible selected apps."
    fi
    ;;
  maintenance-apply)
    verify_ingress
    [ -f "$PREPARED/compose.json" ] || fail "Run prepare before maintenance-apply."
    [ -z "$(docker ps --filter label=com.docker.compose.project=carbon --quiet)" ] \
      || fail "Run quiesce and snapshot the data disk before applying a release."
    mkdir -p "$STATE/runtime"
    if [ -f "$CURRENT" ]; then cp "$CURRENT" "$STATE/runtime/previous-compose.json"; fi
    cp "$PREPARED/compose.json" "$CURRENT"
    refresh_postgres_config
    compose --profile bootstrap up -d postgres storage gotrue-bootstrap
    wait_service postgres
    wait_service storage
    wait_service gotrue-bootstrap
    # Expansion belongs to the container, after its secret entrypoint ran.
    # shellcheck disable=SC2016
    compose --profile ops run --rm --no-deps ops sh -c \
      'pnpm exec supabase migration up --include-all --db-url "postgresql://supabase_admin:${PGPASSWORD}@postgres:5432/postgres"'
    compose --profile bootstrap stop --timeout 30 gotrue-bootstrap
    allowed_domain=$(config_value AUTH_ALLOWED_GOOGLE_DOMAIN)
    # shellcheck disable=SC2016
    compose exec -T -e "ALLOWED_EMAIL_DOMAIN=$allowed_domain" postgres /usr/local/bin/carbon-secrets-entrypoint.sh sh -c \
      'psql -X -h 127.0.0.1 -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -v allowed_email_domain="$ALLOWED_EMAIL_DOMAIN" -f -' \
      < "$HERE/auth/google-domain-hook.sql"
    # Preserve independently provisioned client isolation after upstream SQL.
    # shellcheck disable=SC2016
    compose exec -T postgres /usr/local/bin/carbon-secrets-entrypoint.sh sh -c \
      'psql -X -h 127.0.0.1 -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -f -' \
      < "$HERE/private-client-isolation.sql"
    # shellcheck disable=SC2016
    compose exec -T postgres /usr/local/bin/carbon-secrets-entrypoint.sh sh -c \
      'psql -X -h 127.0.0.1 -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -f -' \
      < "$HERE/extension-updates.sql"
    compose up -d postgrest kong edge-runtime redis
    wait_service kong
    # Only config, plan lookups and the Inngest event URL are written (ops sets
    # no ADMIN_EMAIL). No users, company details, demo data, destructive reset
    # or migration-ledger repair enters this path.
    compose --profile ops run --rm --no-deps ops pnpm run db:seed
    # One-off data scripts (scripts/one-off/README.md) run once per database,
    # after migrations and before the apps serve the release that needs them.
    # A failure stops here, with the apps down; see README.md.
    compose --profile ops run --rm --no-deps ops \
      pnpm exec oxnode /repo/contrib/deploying/gcp-tailscale/one-off-runner.ts \
      || fail "One-off data scripts failed; the new release was not started."
    compose up -d
    ;;
  finalize)
    [ -f "$CURRENT" ] || fail "No applied deployment to finalize."
    python3 "$HERE/host_release.py" finalize "$CONFIG" "$CURRENT" "$STATE/runtime/release-manifest.json"
    ;;
  start)
    [ -f "$CURRENT" ] || fail "No existing deployment to start."
    verify_ingress
    compose up -d
    check_stack
    ;;
  check)
    [ -f "$CURRENT" ] || fail "No deployment to check."
    check_stack
    ;;
  adopt)
    # private-lb only, once, on a data disk copied from another host: keep the
    # PostgreSQL CA and follow the new address, then remove the old host's
    # containers and networks (never volumes). Nothing is started.
    [ "$INGRESS_MODE" = private-lb ] || fail "Adoption applies only to INGRESS_MODE=private-lb."
    verify_ingress
    [ -z "$(docker ps --filter label=com.docker.compose.project=carbon --quiet)" ] \
      || fail "Carbon is running; adoption never stops a running stack."
    python3 "$HERE/private_postgres.py" adopt "$STATE/private-postgres" "$(config_value POSTGRES_PRIVATE_IP)"
    if [ -f "$CURRENT" ]; then
      compose --profile bootstrap --profile ops down --remove-orphans --timeout 120
    fi
    [ -z "$(docker ps --all --filter label=com.docker.compose.project=carbon --quiet)" ] \
      || fail "Carbon containers remain after adoption; inspect them before deploying."
    printf '%s\n' "Adopted the copied data disk; nothing was started."
    ;;
  prune)
    # After a successful release, and on demand: images that no container, kept
    # release or runtime/prepared Compose definition names, and build cache
    # unused for 72 hours. Never volumes or containers.
    python3 "$HERE/docker_prune.py" prune "$CONFIG" "$STATE"
    ;;
  prune-plan)
    python3 "$HERE/docker_prune.py" plan "$CONFIG" "$STATE"
    ;;
  *) fail "Expected prepare, quiesce, routine-migrate, routine-apply, maintenance-apply, finalize, start, check, adopt, prune, or prune-plan." ;;
esac
