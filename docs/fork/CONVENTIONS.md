# Fork conventions

The fork's diff against upstream is a cost paid on every sync. These conventions
keep it small and make each remaining shared-file change deliberate. They apply to
every PR into `saturn/main`.

## 1. Fork-specific code lives in fork-owned locations

Put new fork-only code where upstream never writes, so it can never conflict:

| Kind of code | Location | Why here |
| --- | --- | --- |
| ERP features (services, models, UI) | `apps/erp/app/modules/saturn/` — one module in upstream's shape (`module-shape` check, `.claude/rules/module-files.md`): `saturn.service.ts`, `saturn.models.ts`, `types.ts`, `ui/`, and if needed `saturn.utils.ts` and a `saturn.server.ts` holding only `defineServiceFn` consts (`service-fn-file` check). No `index.ts` barrel: import from the defining file | mirrors upstream's module layout; a `saturn` module is unmistakably ours |
| Server operations (callable from routes, the v1 API, MCP and workflows) | `defineServiceFn` consts in the fork module's `<module>.server.ts`, registered with one import line in `apps/erp/app/modules/router.server.ts` | upstream replaced edge functions with these operations; `apps/erp/app/modules/portal/` is the fork's example |
| ERP routes for that module | `apps/erp/app/routes/x+/saturn+/` (flat routes, like every other module), each gated with `authorize(request, { "<module>.<page>": "<Level>" })` from `@carbon/auth/auth.server` and calling `api.<module>.<op>` | keeps the route tree disjoint from upstream's. Every `x+` route must belong to a page of the access registry (`packages/database/src/access/pages/`, `route-maps-to-page` check), and its gate must name that page (`route-gate-names-page`) |
| Shared packages | `packages/saturn-<name>/` (workspace `@carbon/saturn-<name>`) | the `packages/*` workspace glob picks it up with no `pnpm-workspace.yaml` edit |
| Standalone apps and workers | `apps/saturn-<name>/` (`apps/portal*` predate this rule and stay where they are) | same reason as packages |
| Database migrations | `packages/database/supabase/migrations/<timestamp>_saturn-<slug>.sql` | the `saturn-` slug makes fork migrations visible in `check-migrations.sh` output and in merges |
| Database and SQL tests | `tests/integration/<module>/` and `tests/integration/sql/saturn-<slug>.test.sql` | CI has a database only there (`database-tests-home` check); a unit test beside its code opens none |
| Environment variables | `packages/env/src/saturn/schema.ts` (spread into upstream's `schema`) | declared, typed and reported like upstream's with a one-line hook |
| ERP/MES and ops container build | Root `Dockerfile.saturn` | fork deployment recipes explicitly select it; root `Dockerfile` stays upstream-owned |
| Deployment and operations | `contrib/deploying/gcp-tailscale/`, `contrib/deploying/portal/` | already fork-owned; private inputs stay in their ignored `.local/` |
| Sync tooling | `scripts/fork/`, `.github/workflows/{generated-files-drift,upstream-sync,resolve-sync-conflicts}.yml`, `docs/fork/` | the one sync mechanism |
| Agent records (plans, specs, lessons, decisions) | `.fork/` per `.fork/agent-policy.md` | upstream's `.ai/` churns on every sync |

Fork-owned code may import from upstream packages freely. Upstream code should
import from fork-owned code only through the hooks described next.

### Container build ownership

Root `Dockerfile` belongs to upstream and must remain byte-for-byte identical to
its reviewed upstream version. The separation starts with upstream commit
`5ba005208b53584224d846ef8544225fe3781191`; later syncs take upstream's file
unchanged. Put fork image changes in root `Dockerfile.saturn`. The GCP app and
ops builds (`contrib/deploying/gcp-tailscale/`) and the Swarm recipe
(`contrib/deploying/simple-docker-caddy/deploy.sh`) explicitly select that file.
It mirrors upstream's root `Dockerfile` with reviewed Node image pins, workspace
pruning, and the fork's runtime behavior. Portal services keep their separate
`contrib/deploying/portal/Dockerfile.*` files.

Upstream's image workflows stay upstream's files and build from root
`Dockerfile`. `.github/workflows/build-images.yml` builds only when
`vars.IMAGE_REGISTRY` is set. The AWS workflow `deploy.yml` no longer builds an
image: it deploys the images `build-images.yml` pushed, and `build-images.yml`
calls it only in `crbnos/carbon`. This fork sets no `IMAGE_REGISTRY`, so neither
workflow builds or deploys anything here. If a registry is ever configured,
those images would come from upstream's `Dockerfile`, not `Dockerfile.saturn`.

For the one-time transition of draft PR #77, merge this standalone change into
`saturn/main` first. Then merge the updated integration branch into the existing
sync branch; do not rebase or force-push. Finish or commit any local edits before
starting that merge:

```bash
# In the checkout of sync/upstream-2026-09-24-2:
git fetch origin
git merge origin/saturn/main
```

That draft already committed conflict markers in root `Dockerfile`. When ready
to discard that unresolved root file, replace only that path with the newly
merged trunk version, even if Git does not list it as an unmerged path:

```bash
git restore --source origin/saturn/main --staged --worktree -- Dockerfile
```

Resolve any other conflicts, validate, and commit the merge or follow-up fix;
then push normally to the same sync branch. This transition needs no chain of
rebased PRs. Future fork work must leave root `Dockerfile` untouched.

## 2. Shared upstream files get the minimal hook, nothing more

When fork code has to be reached from a shared file (a module registered in
`apps/erp/app/modules/router.server.ts`, a job added to the Inngest function
list, an env var declared in `packages/env`, a route listed on its page, a nav
entry), add the **smallest possible** hook — usually one import and one line — and
put the behaviour in a fork-owned file. Upstream modules have no barrels, so
import the fork file that defines the thing. Do not reimplement, restyle or
"improve" the surrounding upstream code in the same change; that is what upstream
is for (see §4).

Prefer existing extension points over new hooks: the module router, Inngest
function registration, the `x+` flat-route tree, workspace packages, the env
schema spread (`packages/env/src/saturn/schema.ts`), `.env` configuration, Docker
`contrib/` overlays.

## 3. Every PR that touches a shared upstream file says why

A shared upstream file is any tracked file that exists in `upstream/main`. If your
PR modifies one, its description must contain a short section:

```
## Shared upstream files touched
- apps/erp/app/root.tsx — one-line hook to render the SOURCE_CODE_URL footer link;
  cannot live in a fork-owned file because root.tsx owns the public layout.
```

One line per file: what changed and why it cannot live in a fork-owned file.
"Could not find a better place" is an acceptable answer only together with a
follow-up (an upstream extension point, or an upstream PR).

## 4. Upstream anything generic

If a change would be useful to any Carbon install (a bug fix, a hardening, a
generic feature flag, a privacy-safe default), it belongs upstream. Open the
upstream PR from a branch cut off `upstream/main`:

```bash
bash scripts/fork/upstream-pr.sh feat/short-name <commit>...
```

Keep the fork's copy until the upstream release that contains it is merged, then
the sync removes the drift for free. `docs/fork/CUSTOMIZATIONS.md` §(b) tracks the
candidates.

## 5. Never hand-edit generated files

Files marked `merge=regen` in `.gitattributes` are outputs. Change their inputs
(migrations, service files, docs content, manifests) and run
`bash scripts/fork/regenerate.sh`. CI rejects a PR whose generated files do not
match their sources.

## 6. Never track these

Runtime and private artifacts must stay out of git even when a tool writes them
into the tree: `.env*` (except the `*.example` templates), `.local/`, `.secrets/`,
`secrets/`, `*.secret`, Terraform state/plans/provider downloads and `*.tfvars`,
Docker auth/cache/image exports, `__pycache__/`, `*.pyc`, `.cert/`,
`test-results/`, `playwright-report/`, `.fork/local/`, `.codex/`, and private
keys in any form. `.gitignore` already covers them; do not force-add. This list is
carried over from the retired tooling's `forbidden_tracked` registry because it
was the product of a real privacy audit.

## 7. Scripts and workflows

Shell scripts are bash with `set -euo pipefail`, executable, runnable from any
directory (`git rev-parse --show-toplevel`), and compatible with macOS's bash 3.2.
Workflows pin actions to a major version, use the least permissions that work, and
never push to `saturn/main`.

Use upstream's toolchain: Node from `.nvmrc` (26) and pnpm from `packageManager`;
TypeScript scripts run with `oxnode` (there is no `tsx`); lint with `oxlint` and
format with `oxfmt` (there is no Biome); git hooks come from `simple-git-hooks`
(`scripts/git-hooks/`; there is no Husky). The TypeScript compiler has no
JavaScript API any more, so a script or test that parses TypeScript uses
`oxc-parser`, as `apps/erp/test/helpers/localization.ts` does. The conformance
gate is `ci/checks` (`pnpm --filter @carbon/checks exec vitest run src/run.test.ts`):
fix a new violation rather than adding it to
`ci/checks/src/conformance/baseline.json`, and ask before regenerating that
baseline.
