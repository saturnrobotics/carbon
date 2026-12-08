# What this fork changes relative to upstream

Inventory of the fork's diff against `crbnos/carbon`. It was first taken on
2026-09-11 (fork commit `5c11eb4c4e` vs upstream `6e519ed298`: 721 files, 565
fork-added, 153 shared files modified, 3 upstream files deleted). The tables in
§(a)–(c) were refreshed for the 2026-12-07 sync: the staged merge of upstream
`28b2473390` into `saturn/main` `64cf427529`, taken before the merge commit and
while the generated files were still being rebuilt. Besides those generated
files it holds 935 fork-added files and 149 changed shared files (147 modified,
2 upstream files deleted), 123 of them outside the 26 translation catalogs.
Refresh the numbers with `bash scripts/fork/drift.sh` once the merge is
committed; refresh this inventory when a sync PR adds or removes a shared-file
modification.

Legend for §(b): **upstream** = generic, should be contributed with
`scripts/fork/upstream-pr.sh`; **extension point** = should be reshaped so the
fork-owned code plugs into a hook instead of editing the file; **inherent** =
must stay a fork edit.

The dated entries below are a change log. Each one names files as they were on
its date; the 2026-12-07 entry records where the sync moved them. §(a)–(c)
describe the current tree.

On 2026-09-24, container customization moved to root `Dockerfile.saturn`.
Root `Dockerfile` was restored byte-for-byte from upstream
`5ba005208b53584224d846ef8544225fe3781191` and stays upstream-owned. GCP app/ops,
Swarm, and AWS build recipes explicitly select the fork file. See
[the transition instructions](CONVENTIONS.md#container-build-ownership) for draft
PR #77.

On 2026-10-18, sign-in through an HQ identity provider (GoTrue's Keycloak
provider) was added. Its behavior is fork-owned (`packages/auth/src/saturn/`,
`contrib/deploying/gcp-tailscale/hq_sign_in.py`). It adds hooks to shared files
already listed under **Login / public pages** and **Environment schema** (the
`hq` provider), one new shared-file line (the `./saturn/hq-sign-in` export in
`packages/auth/package.json`), and one message to the ERP and MES locale
catalogs.

On 2026-10-19, Carbon's side of HQ's central authz service (HQ plan 0006B) was
added, off until the operator enables it: fork migration
`20261018214537_saturn-authz-projection` (schema `carbon_private`, role
`carbon_authz_applier`, guard triggers on `userPermission`, `employeeType` and
`employeeTypePermission`), the ERP module `apps/erp/app/modules/saturn/`, the
Inngest job `packages/jobs/src/saturn-authz/` and the token hook's `authz_api`
claim. Shared files gain one-line hooks: the five permission routes under
`apps/erp/app/routes/x+/users+/`, the API gate in `routes/api+/v1+/lib/base.server.ts`
(both under **Auth / session**) and the function list in
`packages/jobs/src/inngest/index.ts` (**Inngest / event dispatch hooks**), plus
three ERP catalog messages.

On 2026-10-19, Carbon's read contract for HQ's feed canvas (HQ plan 0012 Step 5)
was added as fork migration `20261019070224_saturn-hq-feeds` and its regression
test `packages/database/supabase/tests/saturn-hq-feeds.test.sql`. It only acts
where HQ's roles and `authz` functions exist: money-free column grants and
FOR SELECT policies for HQ's `hq_api` on six tables, EXECUTE on the three RLS
helpers Carbon's own SELECT policies call, and USAGE on `public` for `hq_owner`.
It touches no shared upstream file.

On 2026-10-19, fork migration `20261020030112_saturn-hq-feeds-usage` completed
that contract with USAGE on `public` for `hq_api`, under the same guard. The first
migration relied on PUBLIC's USAGE, which a database can lack (only named roles
such as `anon`, `authenticated`, `service_role` and `postgres` then hold it), and
there every HQ feed read failed with "permission denied for schema public". USAGE
only lets `hq_api` name objects in `public`: it still reads only the 21 money-free
columns through the row policies. It can also call the functions in `public` that
grant EXECUTE to PUBLIC (35 on a fresh stack, 3 of them SECURITY DEFINER), the
same surface `anon` has through the API; `hq_api` sends no JWT claims. The
regression test now revokes PUBLIC's USAGE on `public` inside its transaction and
shows reads failing without the grant and filtered by policy with it. It touches
no shared upstream file.

On 2026-10-20, fork migration `20261020154924_saturn-authz-identities` added
`carbon_private.authz_identities()`, the reader HQ's authz service uses for
GoTrue's `google` and `keycloak` identities (user id, provider and `provider_id`
only), with EXECUTE for HQ's `authz_owner` alone, under a guard like the feed
contract's. GoTrue's `auth.identities` has row level security on and no policy, so
the column grant HQ used before read zero rows. Its regression test is
`packages/database/supabase/tests/saturn-authz-identities.test.sql`; the #84 test
now counts the reader. It touches no shared upstream file.

On 2026-10-20, the flows that create or end membership were made safe for the
permission lock (HQ plan 0006B B7). While `carbon_private.authz_projection.enabled`
is true they write membership only and report that permissions are managed in
HQ; while it is off they behave as upstream. Fork migration
`20261020190000_saturn-authz-membership-only` adds
`carbon_private.authz_ensure_system_employee_type`, which creates a company's
Admin or Console Operator employee type with no template permissions (EXECUTE:
`postgres` only), because `employee."employeeTypeId"` is NOT NULL. The behaviour
lives in `packages/auth/src/saturn/authz.server.ts`,
`packages/database/supabase/functions/lib/saturn-authz.ts` and
`apps/erp/app/modules/saturn/`. Shared files gain hooks (**Auth / session**):
`packages/database/supabase/functions/seed-company/index.ts` (company creation
and onboarding's restore from a backup: the Admin type through the writer, no
template, no `userPermission` grant), the three `deactivate*` functions in
`packages/auth/src/services/users.server.ts` (no `userPermission` strip),
`migrateUserToSso` in `packages/ee/src/sso/provisioning.server.ts` (no invite
permission merge), `apps/erp/app/routes/x+/settings+/people.tsx` (console mode
creates its type first), one more call in the API gate in
`routes/api+/v1+/lib/base.server.ts` (after its authorization checks, with the
operation's input, for `settings_updateConsoleSetting`) and the
`./saturn/authz.server` export in `packages/auth/package.json`. Company restore needed no change: it never wipes
or loads the locked tables, which `packages/jobs/src/saturn-authz/restore.test.ts`
pins.

On 2026-10-20, invite acceptance was made safe for the permission lock as well
(HQ plan 0006B). While the lock is on, `acceptInvite` in
`apps/erp/app/modules/users/users.server.ts` (**Auth / session**) writes
membership only: it sends no `userPermission` request, so a row the projection
has not synced yet can no longer make the guard refuse the invite's permission
merge and roll the invite back. While the lock is off it behaves as upstream. The
hook is one read of `getPermissionsManagement()` and `skippedPermissionWrite(authz) ??`
in front of upstream's `setUserPermissions` call. It cannot live in a fork-owned
file because the merge runs inside upstream's `Promise.all` with the membership
writes, and the rollback reads its result. The invite page
`apps/erp/app/routes/_public+/invite.$code.tsx` (**Login / public pages**) gains
one loader field (`authzManaged`) and one render line for
`apps/erp/app/modules/saturn/ui/AuthzInviteNotice.tsx`, which tells the invitee,
before they join, that access is managed in HQ and may take a minute to appear.
The route owns its loader and layout, and its success redirect already sets the
session cookie, so a flash message there would add a second `Set-Cookie` for the
same cookie and one of them would be lost. The page is public, so it never shows
HQ's access URL. One message was added to the 13 ERP catalogs.

On 2026-10-20, Kong's `authz_api` claim check (HQ plan 0006B Step 7) was added,
off until the operator sets `AUTHZ_API_CLAIM_REQUIRED`, and HQ sign-in now lowers
GoTrue's access-token lifetime to 15 minutes. Both live in fork-owned deployment
tooling (`contrib/deploying/gcp-tailscale/authz_api_claim.py`, `hq_sign_in.py`,
`auth/kong-authz-api.lua`): the renderer still starts from upstream's
`packages/dev/docker/kong.yml` and `docker-compose.prod.yml`, which are
unchanged. It touches no shared upstream file.

On 2026-10-21, Storage was moved off storage-api 1.58.4 for GHSA-8rrf-w776-x75g
(unauthenticated object writes through signed resumable uploads, fixed in 1.80.2)
and GHSA-67rp-h2mf-ph72 (Iceberg files through the S3 protocol, fixed in 1.80.1).
Production is fork-owned: `contrib/deploying/gcp-tailscale/storage_api.py` pins
1.84.17 unless upstream's prod compose pins newer, turns off the S3 protocol,
Iceberg and vector APIs, and renders `auth/kong-storage-gate.lua` in front of every
route to Storage (403 for `/storage/v1/s3*` and signed resumable uploads, 401 for
resumable uploads without a bearer), and `host-deploy.sh` checks both. Upstream's
`docker-compose.prod.yml` and `kong.yml` are unchanged. The dev stack has no
extension point, so `packages/dev/docker/docker-compose.dev.yml` carries a
one-line image bump (§(b) **Dev stack image pins**), and the regenerated database
types pick up the newer `storage` schema.

On 2026-10-22, `contrib/deploying/gcp-tailscale/service_images.py` raised the
production platform pins past published advisories: `supabase/postgres`
15.14.1.112 → 15.19.0.006, `supabase/realtime` v2.89.0 → v2.147.1,
`supabase/edge-runtime` v1.74.0 → v1.77.8, `redis:7-alpine` → `7.4.11-alpine`,
`caddy:2-alpine` → `2.11.7-alpine`, each only while upstream's prod compose pins
older. `render.py` no longer runs `browserless/chrome` v1 (Chrome 117, no
patched release). Upstream's `docker-compose.prod.yml` is unchanged; the dev
stack keeps upstream's pins.

On 2026-10-21, the fork raised the security pins in two shared files to the
values upstream `main` already carries (upstream #1940). This covers sharp's
librsvg advisory (GHSA-wq5f-xc86-pv6w, sharp 0.35.5) and the other critical and
high audit findings that had a fix. The files are `pnpm-workspace.yaml` (existing
`overrides` lines and the `axios` catalog entry) and the root `package.json`
(its `fast-uri` dependency). No override line was added. Other fixes are
lockfile-only refreshes within existing ranges. On the next sync, take upstream's
lines, then run `pnpm audit --prod` again: the `regen` driver drops
lockfile-only refreshes. See
[the record](../../.fork/decisions/2026-10-21-dependency-security-pins.md).

On 2026-12-07, upstream `28b2473390` was merged. Upstream replaced edge
functions with Node `defineServiceFn` operations, removed module barrels, gated
routes on page permissions (`authorize`), moved database tests to
`tests/integration/`, put a bucket per company in place of the shared `private`
bucket, and replaced Biome, Husky and tsx with oxlint/oxfmt, simple-git-hooks and
oxnode on Node 26. The fork's code moved with it:

- **Invoice intake** moved to `apps/erp/app/modules/invoicing/intake/`.
  `invoice-intake.server.ts` holds what was the fork's `invoicing.server.ts`;
  its models, utils, operator, evaluation-training and Mercury files sit beside
  it. The fork's tests stay at the top of `invoicing/`, and
  `invoicing.models.ts` and `invoicing.server.ts` are upstream's again.
  `invoicing.service.ts` keeps `getPurchaseInvoiceAttachments` and
  `prepareCreatedPurchaseInvoice`. Intake's permission checks now name pages:
  `invoicing_*` became `invoicing.purchaseInvoices`, `purchasing_*` became
  `purchasing.suppliers`, `parts_*` became the item pages, `settings_update`
  became Edit on `settings.invoicing`, and `accounting_view` became View on
  `accounting.chartOfAccounts` and `accounting.assets`. Mercury approval needs
  Create on purchase invoices and on suppliers. RFQ extraction is gated on View
  on `sales.rfqs`. Intake and Mercury still keep their files in the retired
  `private` bucket ([record](../../.fork/decisions/2026-12-07-upstream-sync-storage-and-one-offs.md)).
- **Reviewed creation** of items, materials and suppliers lives in
  `items.service.ts` and `purchasing.service.ts` (`createReviewedSupplier`).
  `items.server.ts` has no fork code. With generated material IDs a proposed
  material must carry the ID and name upstream derives from its properties
  ([record](../../.fork/decisions/2026-12-07-upstream-sync-storage-and-one-offs.md)).
  The item and supplier forms keep `onPropose`, and
  `DeferredMasterCreation.tsx` stops nested creation while a proposal is open.
- **ERP portal module**: `portal.server.ts` holds the eight `defineServiceFn`
  operations; `portal.service.ts` holds the reads, the source outbox, the
  source-changes feed, the procurement draft (moved from purchasing) and command
  scheduling. It is registered in `apps/erp/app/modules/router.server.ts`. The
  v1 API's `gate(meta)` (`base.server.ts`) is wired into `router.server.ts`;
  `authenticate.server.ts` resolves the workforce caller; the OpenAPI document
  and MCP discovery leave portal operations out. The procurement draft's
  execution-time recheck reads
  `util.access_level(..., 'purchasing.purchaseOrders') >= 'Create'`.
- **HQ authz**: `apps/erp/app/modules/saturn/` lost `index.ts` and
  `saturn.server.ts`; `saturn.service.ts` holds `getAuthzManagement`,
  `ensureSystemEmployeeType`, `refuseWhileAuthzManaged` and `prepareConsoleMode`.
  The hooks moved with upstream's code: company seeding in
  `settings.service.ts`, console mode in `updatePeopleSettings`
  (`settings.server.ts`), invite acceptance in `users.service.ts`, deactivation
  in `packages/auth/src/services/users.server.ts`, SSO migration in
  `packages/ee/src/sso/provisioning.server.ts`, and the five `users+` routes.
  The API and MCP authz hooks and the edge-function copies are gone. Fork
  migration `20261206214100_saturn-hq-feeds-after-page-permissions` re-creates
  the `hq_api` policies that upstream's page-permissions migration dropped on
  the six feed tables and on `customer` (HQ's CRM), and grants EXECUTE on every
  helper that Carbon's own policies on those seven tables call. Known gap: see [DRIFT.md](DRIFT.md#upstream-changes-the-fork-does-not-follow).
- **Sign-in**: `packages/auth/src/saturn/sign-in-options.ts`
  (`getSaturnSignInOptions`) is shared by the ERP and MES login loaders.
- **Environment**: the fork's variables are declared in
  `packages/env/src/saturn/schema.ts`, spread into upstream's `schema`.
- **MCP request limits** moved with upstream's MCP server to
  `packages/ee/src/mcp/limits.ts`, applied in `packages/ee/src/mcp/server.ts`.
  Both files carry the `packages/ee/LICENSE` header that the directory requires.
- **SQL tests** moved to `tests/integration/sql/`.
- **One-off scripts**: upstream deleted `scripts/one-off/migrate-private-buckets.ts`
  and `relocate-legacy-audit-archives.ts` after its own databases ran them. The
  fork restored both, because its databases never had them.
  `contrib/deploying/gcp-tailscale/one-off-runner.ts` runs them in
  maintenance-apply, and a change under `scripts/one-off/` forces a maintenance
  release.
- **Deployment**: `Dockerfile.saturn` mirrors upstream's root `Dockerfile` on
  Node 26. The GCP renderer keeps Kong (`kong.yml`, `kong_gateway.py`), omits
  Supavisor (`supavisor.py`) and holds PostgreSQL at 15.
- **Portal query** reads its precision helpers from
  `@carbon/database/precision` instead of `@carbon/utils`.
- **Drift that the sync removed**: the generator hardening (upstream adopted
  `scripts/lib/generate-db-types.ts`, `local-script-config.ts` and
  `swagger-schema.ts`), the docs-site residue, the edge-function edits
  (upstream deleted those files), the dev stack's storage-api pin (upstream pins
  a patched release), `turbo.json`, the root `fast-uri` dependency, and the
  `.github/workflows/deploy.yml` edit (the AWS workflow is upstream's again; see
  [CONVENTIONS.md](CONVENTIONS.md#container-build-ownership)). The post-payment
  and seed-data rows had already been resolved toward upstream in the
  2026-09-11 sync.

## (a) Fork-owned additions — files upstream never touches

These cannot conflict on a sync. They only cost when a shared file they depend on
changes shape.

| Area | Files | What it is |
| --- | --- | --- |
| `packages/portal/`, `apps/portal/`, `apps/portal-worker/`, `apps/portal-query/`, `apps/portal-actions/` | 418 | Company portal platform: ingestion, parser, query service, worker, actions, its own schema and `database.types.ts` (generated from its own migration set, fork-only, so not a `regen` file). `apps/portal-query` takes its precision helpers from `@carbon/database/precision`, bundled by its tsup `noExternal` |
| `packages/locale/locales/*/portal.po` | 13 | The portal web app's own catalog (the `portal` entry in `lingui.config.js`) |
| `Dockerfile.saturn` | 1 | ERP/MES and ops images. Mirrors upstream's root `Dockerfile` (bootstrap target, corepack, turbo prune, uid 1000) on Node 26 with reviewed image pins and the fork's runtime behavior; Portal images keep their separate Dockerfiles |
| `contrib/deploying/gcp-tailscale/` | 97 | Self-hosted GCP + Tailscale deployment: `deploy.py`/`deploy.sh`, host rollout, release planning, private Postgres, backups runner, Google-domain auth hook, invoice/payment operator tools, operator docs (`README.md`, `WORKFLOW.md`, `INVOICE-*.md`, `PAYMENT-SYNC.md`) and their tests. Since 2026-12-07 also `kong.yml` + `kong_gateway.py` (keeps Kong where upstream moved to Envoy), `supavisor.py` (leaves out upstream's pooler) and `one-off-runner.ts` (runs `scripts/one-off/` in maintenance-apply) |
| `contrib/deploying/portal/`, `contrib/deploying/ruff.toml` | 69 + 1 | Terraform + Cloud Build + local stack for the portal platform; lint settings for the deployment Python |
| Invoice intake: `apps/erp/app/modules/invoicing/intake/` (7), fork tests at the top of `invoicing/` (8), `invoicing/ui/InvoiceDocuments/` (11), `packages/jobs/src/invoice-intake/` (22), `packages/jobs/src/inngest/functions/extraction/invoice-intake.ts`, `packages/jobs/src/inngest/functions/tasks/company-backup.invoice-intake.test.ts`, `packages/jobs/src/scripts/evaluate-invoice-intake.ts`, `apps/erp/app/components/Form/DeferredMasterCreation.tsx` | 52 | Reviewed invoice intake and recognition: document review UI, intake worker, offline evaluation, integration tests |
| `packages/jobs/src/payment-sync/` (8), `packages/jobs/src/inngest/functions/integrations/mercury-sync.ts`, `packages/database/src/mercury.ts` | 10 | Mercury payment import with Gmail invoice matching |
| `apps/erp/app/modules/portal/` (13), `packages/jobs/src/procurement-schedule/` (5), `packages/jobs/src/inngest/functions/scheduled/procurement-schedule.ts` | 19 | ERP-side portal module in upstream's module shape: `portal.server.ts` (the eight `defineServiceFn` operations), `portal.service.ts`, `portal.models.ts`, `portal.utils.ts` (`PORTAL_OPERATIONS`, `isPortalOperation`, `portalCapabilityFor`), `types.ts`, `AGENTS.md` and seven tests; procurement schedule jobs |
| `apps/erp/app/modules/saturn/` (6), `packages/auth/src/saturn/` (5), `packages/jobs/src/saturn-authz/` (3), `packages/jobs/src/inngest/functions/scheduled/saturn-authz-projection.ts` | 15 | HQ integration: authz projection, the permission lock's membership-only flows, the invite notice, HQ sign-in (`hq-sign-in.tsx`) and the sign-in options both login loaders read (`sign-in-options.ts`) |
| `packages/auth/src/services/workforce.server.ts` + 2 tests | 3 | Verification of delegated workforce callers (the portal services) |
| `packages/env/src/saturn/schema.ts` | 1 | The fork's environment variables, spread into upstream's `schema` |
| `packages/ee/src/mcp/limits.ts` + test | 2 | Request limits for `/api/mcp` (body size, tool-input elements). Under `packages/ee/`, so the file carries that directory's Commercial License header |
| `packages/database/supabase/migrations/` | 23 | Fork migrations: `20260906203248_mercury-payment-import`; `20260907030842_invoice-intake`, `…031408_invoice-intake-company-selections`, `…035112_invoice-intake-document-access`; eleven portal migrations from `20260908004744_knowledge-command-receipts` to `20260913192022_portal-public-identifiers` (the `knowledge-*` slugs predate the portal rename); five `saturn-*` migrations from `20261018214537_saturn-authz-projection` to `20261020190000_saturn-authz-membership-only`; `20261111100000_saturn-hq-crm-customers` (HQ's CRM reads `customer.id`, `companyId` and `name`); `20261206214026_saturn-fork-authz-rules` (generated by `authz migration` from the fork's manifest rules; never hand-edited); `20261206214100_saturn-hq-feeds-after-page-permissions` (re-applies the `hq_api` policies on the six feed tables and on `customer` that upstream's generated migrations drop; `.fork/tests/hq-feeds-after-authz.test.ts` fails when a later generated migration ships a feed table without a newer re-apply) |
| `tests/integration/sql/` | 6 | SQL tests for the fork's RLS boundaries: `invoice-intake`, `invoice-intake-document-access`, `mercury-import`, `saturn-authz-identities`, `saturn-authz-projection`, `saturn-hq-feeds` |
| `apps/erp/app/routes/api+/`, `apps/erp/app/routes/x+/invoicing+/`, `apps/erp/app/routes/_public+/` | 6 + 6 tests | Routes for invoice intake (`invoice-intake.upload.ts`, `invoice-intake.$intakeId.action.ts`, `x+/invoicing+/{documents,documents.$intakeId,mercury}.tsx`) and the portal source-changes feed (`api+/v1+/portal.source-changes.ts`); workforce and portal gate tests under `api+/v1+/lib/` and `_public+/` |
| `apps/erp/test/` (10), `apps/mes/test/` (1) | 11 | Localization rendering and checks, invoice browser acceptance, the portal outbox trigger setup, workforce entry path |
| `packages/database/src/check-datasets.test.ts` | 1 | Test for the dataset check's empty-`SUPABASE_DB_URL` guard |
| `scripts/one-off/` | 2 | `migrate-private-buckets.ts` and `relocate-legacy-audit-archives.ts`, restored from upstream with fork changes ([record](../../.fork/decisions/2026-12-07-upstream-sync-storage-and-one-offs.md)) |
| `scripts/fork/`, `.github/workflows/{generated-files-drift,upstream-sync,resolve-sync-conflicts}.yml`, `docs/fork/` | 11 + 3 + 5 | The sync mechanism (this document's siblings) |
| `.github/workflows/{fork-checks,saturn-invoice-check,portal-check}.yml`, `.github/actions/ci-setup/action.yml` | 4 | CI for the fork's own code and the shared setup action |
| `.fork/` | 154 | Agent records policy, fork lessons/plans/specs/decisions, `check-locales.ts` and three tests (`dispatcher`, `locales`, `hq-feeds-after-authz`) |
| `.claude/rules/public-fork-workflow.md`, `docs/public-fork.md`, `Makefile` | 3 | Public-fork conventions, privacy policy, `make deploy` entry point |
| `contrib/building/examples/{quote-configurator,upload-3d-model}/.env.example`, `apps/assembler/.dockerignore` | 3 | Build-context privacy overlays |

## (b) Modifications to shared upstream files

Besides the generated files in §(c), 149 shared files differ (147 modified, 2
deleted): 123 outside the translation catalogs, plus 26 catalogs. Grouped by
intent; the count is files in the group. A path that starts with `modules/`,
`components/`, `routes/`, `utils/` or `root.tsx` is under `apps/erp/app/`.

| Group | Files (count) | Note |
| --- | --- | --- |
| **Invoice intake wiring** | `modules/invoicing/invoicing.service.ts`, `modules/invoicing/ui/PurchaseInvoice/{MapExtractedInvoiceLinesModal,PurchaseInvoiceExplorer,PurchaseInvoiceForm}.tsx`, `modules/invoicing/ui/PurchaseInvoice/usePurchaseInvoiceAutoFill.ts`, `modules/invoicing/ui/useInvoicingSubmodules.tsx`, `modules/items/items.service.ts`, `modules/purchasing/purchasing.service.ts`, `modules/purchasing/ui/Supplier/SupplierForm.tsx`, `modules/purchasing/ui/SupplierInteraction/SupplierInteractionDocuments.tsx`, `modules/purchasing/AGENTS.md`, `modules/documents/documents.service.ts`, `components/Form/PdfExtractor.tsx`, `routes/x+/purchase-invoice+/{new,$invoiceId,$invoiceId.details}.tsx`, `routes/api+/purchase-invoice.$invoiceId.map-lines.ts`, `routes/api+/document-extraction.ts`, `utils/path.ts`, `packages/database/src/access/pages/invoicing.ts`, `packages/database/src/audit.config.ts`, `packages/jobs/src/inngest/functions/extraction/extract-document.ts`, `packages/jobs/src/inngest/functions/tasks/company-backup{,.transforms}.ts` (24) | **extension point.** The intake feature edits upstream's invoicing/purchasing services and UI directly: reviewed item and supplier creation, the document review entry points, the RFQ extraction write, the intake routes' page mapping, audit and backup transforms. Most of it could move behind a small set of hooks (a document-review slot on the purchase-invoice page, an `onExtracted` event), leaving one-line registrations in the shared files. Highest merge-cost group. |
| **Item forms: deferred master creation** | `modules/items/ui/{Parts/PartForm,Tools/ToolForm,Materials/MaterialForm,Services/ServiceForm,Consumables/ConsumableForm}.tsx`, `components/Form/{UnitOfMeasure,SupplierType,Substance,Shape,MaterialType,MaterialGrade,MaterialDimension,MaterialFinish,ItemPostingGroup,StorageUnit,emptyStates}.tsx` (16) | **extension point / upstream.** The item forms take `onPropose` (validate a proposal without writing a master record); the comboboxes offer no "create" while `DeferredMasterCreation` is set. A form-level "propose" mode upstream would remove all sixteen. |
| **Inngest / event dispatch hooks** | `packages/jobs/src/inngest/index.ts`, `packages/jobs/src/inngest/functions/scheduled/index.ts`, `packages/jobs/src/index.ts`, `routes/api+/inngest.ts`, `packages/lib/src/{events,trigger}.ts` (6) | **extension point.** Registers the fork's functions, events and dispatch setters. A registration array the fork appends to would reduce this to one line each. |
| **Module and package registration** | `modules/router.server.ts` (the `portal` module), `apps/erp/package.json`, `packages/{auth,database,jobs}/package.json` (5) | **inherent.** One import per fork module or export; the ERP manifest also adds `@carbon/portal`, `playwright-core` and the invoice test scripts. |
| **Login / public pages** | `routes/_public+/{login,verify,callback,invite.$code}.tsx`, `apps/mes/app/routes/_public+/{login,callback}.tsx`, `root.tsx`, `apps/mes/app/root.tsx` (8) | **upstream.** `SOURCE_CODE_URL` "Source code" link (AGPL §13 source offer), Google-domain and HQ sign-in (`getSaturnSignInOptions`), email sign-in switched off when its provider is disabled, and the callback expiring the pre-split session cookie. The source link is generic to any self-hosted install and is the strongest upstream candidate. The invite page's HQ permissions notice (HQ plan 0006B) is **inherent**. |
| **Auth / session** | `packages/auth/src/services/session.server.ts`, `packages/auth/src/services/{auth-redis-resilience,mfa-session,session-timeout}.test.ts`, `routes/x+/invoicing+/charges.$id.test.ts` (5) | **inherent / upstream.** A host-only session cookie per app (`carbon-erp`, `carbon-mes`) instead of one `carbon` cookie on the parent domain; the tests set `ERP_URL`/`MES_URL` for it. |
| **HQ authz hooks** | `packages/auth/src/services/users.server.ts`, `modules/users/users.service.ts`, `modules/settings/settings.{server,service}.ts`, `packages/ee/src/sso/provisioning.server.ts`, `routes/x+/users+/{bulk-edit-permissions,employee-types.$employeeTypeId,employee-types.delete.$employeeTypeId,employee-types.new,employees.$employeeId}.tsx` (10) | **inherent.** Membership-only flows while HQ manages permissions; each hook is a read of the lock and a call into `modules/saturn/` or `@carbon/auth/saturn/authz.server`. `provisioning.server.ts` is an Enterprise file (`packages/ee/LICENSE`). |
| **Portal API gate** | `routes/api+/v1+/lib/{authenticate,base,operations,router}.server.ts`, `routes/api+/v1+/$.ts`, `routes/api+/v1+/openapi[.]json.ts` (6) | **extension point.** The workforce caller, the portal operations' `gate(meta)` (NOT_FOUND to everyone else) and their removal from the OpenAPI document. A gate hook in `buildProcedure` would hold all of it. |
| **MCP** | `routes/api+/mcp+/_index.ts`, `routes/api+/mcp+/lib/{manifest,manifest.test,tool-permissions.test}.ts`, `packages/ee/src/mcp/server.ts` (5) | **inherent / upstream.** MCP discovery lists only disclosed operations; `tool-permissions.test.ts` pins the portal gates in `OVERRIDES`. The request limits in `server.ts` are an **upstream** candidate (advisory fixes). `server.ts` is an Enterprise file. |
| **Authz manifest and page registry** | `packages/database/src/authz/manifest.ts`, `packages/database/src/access/pages/{invoicing,purchasing,documents}.ts` (4) | **inherent.** Each `// Saturn fork:` block: rules for the eleven intake, Mercury and portal tables (placed on `invoicing.purchaseInvoices` and `purchasing.purchaseOrders`), the fork's server-only `documentExtraction` rule (purchase-invoice rows need invoicing access; upstream's MCP `documents_insertDocumentExtraction` is therefore refused by RLS), and five `invoice_financial_document_*` policies appended to upstream's `document` rule. Ship a change with `pnpm --filter @carbon/database authz migration <name>`. |
| **Environment schema** | `packages/env/src/{index,schema}.ts` (2) | **inherent** while the features are fork-only. `schema.ts` only spreads `saturnSchema`; `index.ts` still exports the constants and the `hq` provider. |
| **Build / CI / tooling** | `package.json` (`clean` keeps the lockfile; `prepare` runs `setup-git.sh`), `pnpm-workspace.yaml` (a `morgan` override and catalog entries only the portal workspaces use), `.github/workflows/check.yml` (runs on `saturn/main`, selector and reporter jobs; Working files passes the working files upstream's main also holds), `.gitattributes` (`merge=regen`), `oxlint.config.ts` and `.oxfmtrc.jsonc` (lint and format the portal apps), `lingui.config.js` (the `portal` catalog), `apps/{erp,mes}/vitest.config.ts` (the fork's `test/` folders; the ERP's `integration` project), `turbo.json` (`packages/portal/src` among the `//#generate:mcp` inputs, which `portal.models.ts` imports), `ci/checks/src/conformance/baseline.json` (the fork's findings that predate upstream's checks; see the 2026-12-07 sync decision §6) (11) | **inherent** (trunk name, setup hook, fork workspaces) / **upstream** (`clean` not deleting the lockfile). The root `Dockerfile` is upstream's. Note that the root lint and format configuration does not cover `.fork/**` or `apps/erp/test/**`. |
| **Backup and dataset checks** | `packages/jobs/src/scripts/{backup-baseline,check-backups}.ts`, `packages/jobs/src/backups/renames.ts`, `packages/database/src/check-datasets.ts` (4) | **upstream** (the backup baseline read from `origin/HEAD`, so a trunk not named `main` works; an empty `SUPABASE_DB_URL` treated as unset) / **inherent** (the `knowledge*` → `portal*` table renames). |
| **Deployment recipes** | `contrib/deploying/simple-docker-caddy/{deploy.sh,docker-compose.prod.yml,README.md}`, `contrib/deploying/AGENTS.md`, `.claude/rules/sst-deployment-infrastructure.md`, `packages/dev/docker/docker-compose.{shared,isolated}.yml` (7) | **inherent** (the Swarm recipe builds `Dockerfile.saturn`) / **upstream** (the supautils hint-hook workaround in the prod and dev composes, and the MES callback redirect in the GoTrue allow list). |
| **Privacy ignore rules** | `.gitignore`, `.dockerignore`, `apps/assembler/Dockerfile.dockerignore`, `contrib/building/examples/{quote-configurator,upload-3d-model}/{.gitignore,README.md}`; the two examples' tracked `.env` files are deleted (9) | **upstream.** Generic protection of `.env*`, Terraform, Docker and secret artifacts; the examples ship empty `.env.example` templates instead. |
| **Agent guidance** | `AGENTS.md`, `.claude/skills/README.md`, `.claude/skills/translate/{SKILL.md,scripts/check-glossary.mjs,scripts/extract-missing.mjs,scripts/lib-po.mjs,scripts/reset-violations.mjs}` (7) | **inherent** (records-policy pointer, kept to a few lines) / **upstream** (the translate skill reads its catalog list from `lingui.config.js`). |
| **i18n fix** | `modules/sales/ui/Customer/CustomerHeader.tsx` (1) | **upstream.** Wraps two untranslated status labels in `<Trans>`. |
| **Rename residue** | `packages/jobs/src/inngest/functions/events/fk-snapshots.ts`, `packages/jobs/src/inngest/functions/tasks/company-backup.closure.test.ts` (2) | **drop.** Comment-only: the knowledge → portal rename replaced the English word "knowledge" in upstream comments. Take upstream's text. |
| **Translations** | `packages/locale/locales/*/{erp,mes}.po` (26) | **inherent.** Strings for fork features. `merge=union` is line-based and can drop a `msgid` line when both sides edit neighbouring entries (it did on 2026-12-07, pairing messages with the wrong translation), so after a sync rebuild conflicted catalogs by a three-way merge on `msgid`, then `lingui:extract` and `lingui:clean`. |

## (c) Generated and configuration files

| File | Generator | Merge behaviour |
| --- | --- | --- |
| `packages/database/src/types.ts`, `packages/database/src/constants.ts` | `pnpm db:types` (needs the migrated local DB; `Relationships` blocks sorted for determinism) | `merge=regen` |
| `packages/database/src/swagger-docs-schema.ts` | `pnpm generate:swagger` (PostgREST through the local gateway) | `merge=regen` |
| `packages/jobs/manifests/schema.json` | `pnpm db:check:backups -- --stage` (`regenerate.sh` compares semantically; `exportedAt` and column order are not stable) | `merge=regen` |
| `apps/erp/app/routes/api+/mcp+/lib/tool-manifest.digest.json` | `pnpm generate:mcp` (also postinstall outside CI) | `merge=regen` |
| `packages/ee/src/workflows/catalog/*.generated.ts` | `pnpm generate:workflow-catalog` | `merge=regen` |
| `pnpm-lock.yaml` | `pnpm install` | `merge=regen` |
| `Cargo.lock` | `cargo update --workspace` | `merge=regen` |
| `packages/locale/locales/**/*.po` | `pnpm lingui:extract && pnpm lingui:clean` (authored msgstr, extracted msgid) | upstream's `merge=union` + post-merge hook |
| `packages/portal/src/database.types.ts` | portal platform's own generator (fork-only inputs) | ordinary file; upstream never has it |
| `.gitattributes`, `package.json` `prepare`, `.github/workflows/check.yml` triggers | hand-maintained | the fork's three configuration hooks for this process |

The in-app agent's knowledge base is no longer generated (the ERP bundles
`@carbon/content` at build time), and the edge functions' copy of the database
types went away with the edge functions.
