#!/usr/bin/env bash
# Regenerate every tracked generated file (the `merge=regen` entries in
# .gitattributes) from the current sources, in dependency order, then stage them.
#
#   bash scripts/fork/regenerate.sh [--fresh] [--skip-db] [--no-stage]
#
#   --fresh     Wipe this worktree's local database first (crbn down --volumes) so
#               migrations are applied from scratch. DESTROYS local dev data — meant for CI and
#               disposable stacks. Without it, pending migrations are applied on top
#               of the existing local database (the repo's normal `crbn migrate`),
#               so the output also reflects whatever that database already holds
#               (tables from other branches, seeded per-tenant objects). Only a
#               --fresh run, or CI, is authoritative for "are the committed files stale".
#   --skip-db   Skip the database-derived files (types, swagger, backup manifest).
#               Only for environments without Docker; CI must not use it.
#   --no-stage  Do not `git add` the regenerated files.
#
# The repository does not use `supabase start`: its local stack is a Docker
# compose project driven by the `crbn` CLI (packages/dev), which applies the
# migrations with `supabase migration up --include-all` and writes the database
# URL the generators read into .env.local. This script drives that runner.
#
# Order matters:
#   1. pnpm install            -> pnpm-lock.yaml (outside CI the root postinstall also
#                                 builds @carbon/documents and the MCP digest)
#   2. migrations -> db:types  -> packages/database/src/types.ts + constants.ts
#      generate:swagger        -> packages/database/src/swagger-docs-schema.ts (PostgREST
#                                 through the gateway; reads PORT_API and the keys in .env.local)
#      db:check:backups        -> packages/jobs/manifests/schema.json
#   3. generate:mcp (reads the DB types)        -> apps/erp/.../tool-manifest.digest.json
#      generate:workflow-catalog (reads swagger) -> packages/ee/src/workflows/catalog/*.generated.ts
#   4. cargo update --workspace -> Cargo.lock
#
# The in-app agent's knowledge base is no longer a generated file: the ERP bundles
# @carbon/content (docs/content) at build time.
set -euo pipefail
# shellcheck source=scripts/fork/lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
cd "$(fork_repo_root)"

fresh=0 skip_db=0 stage=1
for arg in "$@"; do
  case "$arg" in
    --fresh) fresh=1 ;;
    --skip-db) skip_db=1 ;;
    --no-stage) stage=0 ;;
    -h|--help) sed -n '2,35p' "$0"; exit 0 ;;
    *) die "Unknown option: $arg" ;;
  esac
done

command -v pnpm >/dev/null || die "pnpm is required: install the version package.json's packageManager pins (corepack, mise or pnpm/action-setup)."
if (( ! skip_db )); then
  command -v docker >/dev/null || die "Docker is required to apply migrations. Install Docker Desktop (macOS) or docker-ce (Linux), or pass --skip-db for a source-only run."
  docker info >/dev/null 2>&1 || die "Docker is installed but the daemon is not running. Start Docker and retry."
fi

crbn="bash packages/dev/bin/crbn"

# The dev runner refuses to start without a root .env. The example file carries
# only placeholder values and is what a fresh clone (and CI) start from.
if (( ! skip_db )) && [[ ! -f .env ]]; then
  cp .env.example .env
  warn "no .env found: copied .env.example to .env (placeholder values, ignored by git)"
fi

# --- 1. Dependencies and lockfile -------------------------------------------
log "1/4 pnpm install (refreshes pnpm-lock.yaml)"
pnpm install

# The CLI binary ships in an optional @supabase/cli-<platform> package, so an
# install that skipped optional dependencies leaves it missing.
pnpm exec supabase --version >/dev/null 2>&1 || die "The Supabase CLI from the workspace catalog is not runnable (pnpm exec supabase --version). Reinstall with optional dependencies: pnpm install"

# --- 2. Database-derived files ---------------------------------------------
db_generators='pnpm db:types && pnpm generate:swagger && pnpm db:check:backups -- --stage'
if (( skip_db )); then
  warn "2/4 skipped database-derived files (--skip-db): types, swagger, backup manifest are NOT regenerated"
else
  if (( fresh )); then
    warn "2/4 --fresh: removing this worktree's database (its volumes, or its database in the shared Postgres) before applying migrations"
    $crbn down --volumes || true
  fi
  # Probe this worktree's API gateway, not Postgres: the swagger generator reads
  # PostgREST through it, and in crbn's shared mode the Postgres port belongs to
  # the shared containers, which answer while this worktree's stack is down.
  port_api=""
  if (( ! fresh )) && [[ -f .env.local ]]; then
    port_api="$(sed -n 's/^PORT_API=//p' .env.local | tr -d '"' | head -1)"
  fi
  if [[ -n "$port_api" ]] && (exec 3<>"/dev/tcp/127.0.0.1/$port_api") 2>/dev/null; then
    log "2/4 local stack is running (API on port $port_api): applying pending migrations, then regenerating"
    $crbn migrate --no-regen
    bash -c "$db_generators"
  else
    log "2/4 no running local stack: booting a services-only stack, migrating, regenerating, tearing down"
    run_flags=(--no-apps --no-portless --no-regen)
    (( fresh )) && run_flags+=(--volumes)
    $crbn up "${run_flags[@]}" --run "$db_generators"
  fi
fi

# The backup manifest records `exportedAt` and lists columns in catalog order,
# neither of which is stable across runs. Keep the committed bytes when the
# regenerated manifest is semantically identical (same tables, same column
# sets, same everything else), so a no-op regeneration is a no-op in git too.
manifest="packages/jobs/manifests/schema.json"
if (( ! skip_db )) && git cat-file -e "HEAD:$manifest" 2>/dev/null; then
  if node -e '
    const fs = require("fs");
    const norm = (t) => { const d = JSON.parse(t); delete d.exportedAt;
      d.tables = (d.tables ?? []).map((x) => ({ ...x, columns: [...(x.columns ?? [])].sort() }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return JSON.stringify(d); };
    process.exit(norm(fs.readFileSync(process.argv[1], "utf8")) === norm(fs.readFileSync(0, "utf8")) ? 0 : 1);
  ' "$manifest" < <(git show "HEAD:$manifest"); then
    git checkout --quiet HEAD -- "$manifest"
    log "backup manifest unchanged semantically; kept the committed bytes"
  else
    warn "backup manifest changed (tables or columns differ from HEAD); review the diff"
  fi
fi

# --- 3. Source-derived files -------------------------------------------------
# Both generators format their own output (oxfmt; the catalog also oxlint --fix),
# so what they write is what the pre-commit hook would commit.
log "3/4 source-derived generators (MCP digest, workflow catalog)"
pnpm run generate:mcp
pnpm run generate:workflow-catalog

# --- 4. Rust lockfile --------------------------------------------------------
if command -v cargo >/dev/null; then
  log "4/4 cargo update --workspace (re-syncs Cargo.lock with the workspace manifests only)"
  cargo update --workspace --offline >/dev/null 2>&1 || cargo update --workspace
else
  warn "4/4 cargo not found: Cargo.lock was not re-synced (install rustup if a merge touched Cargo.toml)"
fi

# --- Stage and report ---------------------------------------------------------
if (( stage )); then
  regen_paths | tr '\n' '\0' | xargs -0 git add -- 2>/dev/null || true
  # A glob'd entry can gain or lose files; stage those additions and deletions too,
  # and nothing else in the directory (its hand-written sources stay unstaged).
  git add -A -- ':(glob)packages/ee/src/workflows/catalog/*.generated.ts'
fi
log "done. git status --short:"
git status --short
