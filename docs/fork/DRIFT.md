# Fork drift

The fork's diff against `upstream/main` is a cost paid on every sync. Track it
here; regenerate the numbers with `bash scripts/fork/drift.sh` and add a snapshot
after each sync PR. The goal is a downward trend, driven by the upstreaming and
extension-point work listed in [`CUSTOMIZATIONS.md`](CUSTOMIZATIONS.md) §(b).

`A...B` diffs below count only fork-side changes since the merge base with
upstream; pending upstream commits are listed separately.

## Snapshot 1 — before the purge (saturn/main `b07db8ca61`, 2026-09-11)

```
 763 files changed, 122743 insertions(+), 5652 deletions(-)

fork-added 604 · shared modified 156 · upstream files deleted 3 · upstream commits pending 22
```

Top 20 shared upstream files by lines changed (added+deleted):

```
  6328  +5943  -385   packages/database/src/swagger-docs-schema.ts
  6282  +3287  -2995  packages/jobs/manifests/schema.json
  2188  +2182  -6     packages/database/supabase/functions/lib/types.ts
  2188  +2182  -6     packages/database/src/types.ts
  1363  +1249  -114   packages/database/supabase/functions/lib/seed.data.ts
  1096  +956   -140   docs/components/editorial/architecture-diagrams.tsx
   858  +846   -12    packages/locale/locales/zh/erp.po
   858  +846   -12    packages/locale/locales/tr/erp.po
   858  +846   -12    packages/locale/locales/hi/erp.po
   858  +846   -12    packages/locale/locales/de/erp.po
   856  +845   -11    packages/locale/locales/ru/erp.po
   856  +845   -11    packages/locale/locales/pt/erp.po
   856  +845   -11    packages/locale/locales/pl/erp.po
   856  +845   -11    packages/locale/locales/ko/erp.po
   856  +845   -11    packages/locale/locales/ja/erp.po
   856  +845   -11    packages/locale/locales/it/erp.po
   856  +845   -11    packages/locale/locales/fr/erp.po
   856  +845   -11    packages/locale/locales/es/erp.po
   844  +839   -5     packages/locale/locales/en/erp.po
   663  +627   -36    pnpm-lock.yaml
```

## Snapshot 2 — after the purge (`chore/fork-sync-tooling` at `5c11eb4c4e`, 2026-09-11)

```
 721 files changed, 112861 insertions(+), 5646 deletions(-)

fork-added 565 · shared modified 153 · upstream files deleted 3 · upstream commits pending 22
```

The purge removed 42 fork-added files and restored 3 shared files (`.husky/pre-commit`, `.husky/post-merge`, `.gitattributes`) to upstream's version: 9,882 lines of fork-only diff gone, no application code touched. The remaining shared-file drift is dominated by generated files (swagger, backup manifest, DB types — now `merge=regen`, so they no longer cost anything on merge) and the 13 translation catalogs.

Top 20 shared upstream files by lines changed (added+deleted):

```
  6328  +5943  -385   packages/database/src/swagger-docs-schema.ts
  6282  +3287  -2995  packages/jobs/manifests/schema.json
  2188  +2182  -6     packages/database/supabase/functions/lib/types.ts
  2188  +2182  -6     packages/database/src/types.ts
  1363  +1249  -114   packages/database/supabase/functions/lib/seed.data.ts
  1096  +956   -140   docs/components/editorial/architecture-diagrams.tsx
   858  +846   -12    packages/locale/locales/zh/erp.po
   858  +846   -12    packages/locale/locales/tr/erp.po
   858  +846   -12    packages/locale/locales/hi/erp.po
   858  +846   -12    packages/locale/locales/de/erp.po
   856  +845   -11    packages/locale/locales/ru/erp.po
   856  +845   -11    packages/locale/locales/pt/erp.po
   856  +845   -11    packages/locale/locales/pl/erp.po
   856  +845   -11    packages/locale/locales/ko/erp.po
   856  +845   -11    packages/locale/locales/ja/erp.po
   856  +845   -11    packages/locale/locales/it/erp.po
   856  +845   -11    packages/locale/locales/fr/erp.po
   856  +845   -11    packages/locale/locales/es/erp.po
   844  +839   -5     packages/locale/locales/en/erp.po
   663  +627   -36    pnpm-lock.yaml
```

## Snapshot 3 — dry-run of the first sync with the new tooling (2026-09-11)

`FORK_TRUNK=chore/fork-sync-tooling bash scripts/fork/sync-upstream.sh --dry-run`
(the trunk was overridden to this branch so the new `.gitattributes` applied; the
merge was aborted and the temporary branch deleted afterwards):

```
DRY RUN — nothing was committed.
  branch that would be created : sync/upstream-2026-09-11
  upstream target              : upstream/main @ 404dd0bfe4
  pending upstream commits     : 23
  files changed by the merge   : 470
  regen-driver files from upstream (13):
      apps/erp/app/modules/agent/kb/docs/reference/accounting.md
      apps/erp/app/modules/agent/kb/docs/reference/batching.md
      apps/erp/app/modules/agent/kb/docs/reference/payments.md
      apps/erp/app/modules/agent/kb/docs/reference/rmas.md
      apps/erp/app/modules/agent/kb/docs/reference/scheduling.md
      apps/erp/app/modules/agent/kb/docs/reference/supplier-returns.md
      apps/erp/app/modules/agent/kb/manifest.json
      apps/erp/app/routes/api+/mcp+/lib/tool-manifest.digest.json
      packages/database/src/swagger-docs-schema.ts
      packages/database/src/types.ts
      packages/database/supabase/functions/lib/types.ts
      packages/jobs/manifests/schema.json
      pnpm-lock.yaml
  CONFLICTS in 16 file(s):
      apps/erp/app/modules/accounting/accounting.periods.test.ts
      apps/erp/app/modules/production/ui/Schedule/Kanban/drag-lifecycle.test.tsx
      apps/erp/app/modules/purchasing/purchasing.service.ts
      apps/erp/app/routes/x+/job+/$jobId.status.test.ts
      apps/erp/package.json
      apps/erp/test/batching-migration-guards.test.ts
      apps/erp/test/batching-tenant-scope-and-fk-locks.test.ts
      apps/erp/test/i18n-react-macros.test.ts
      apps/erp/test/localized-submodule-ui.test.ts
      docs/app/docs/layout.tsx
      packages/database/supabase/functions/lib/seed.data.ts
      packages/database/supabase/functions/post-memo/build-memo-journal.ts
      packages/database/supabase/functions/post-payment/build-payment-journal.ts
      packages/database/supabase/functions/post-payment/index.ts
      packages/database/supabase/functions/post-payment/post-payment.test.ts
      scripts/lib/service-metadata.ts
  » migrations introduced relative to f379a5cd632717692b68304972ca905d28375201 (newest already on base: 20260909014032):
      ! packages/database/supabase/migrations/20260908021155_accounting_posting_corrections.sql (older than 20260909014032)
      ! packages/database/supabase/migrations/20260908030026_accounting_balances_and_reports.sql (older than 20260909014032)
      ! packages/database/supabase/migrations/20260908142501_returns-module.sql (older than 20260909014032)
        packages/database/supabase/migrations/20260909173619_preserve_inactive_account_report_balances.sql
        packages/database/supabase/migrations/20260909174352_account_for_memo_refunds_in_subledger_reports.sql
        packages/database/supabase/migrations/20260909195813_returnable-receipt-lines-rpc.sql
        packages/database/supabase/migrations/20260910093006_assembly-step-lineage.sql
        packages/database/supabase/migrations/20260911130000_backfill-tracked-entity-item-id.sql
  ! 3 migration(s) above are timestamped before the newest migration already on f379a5cd632717692b68304972ca905d28375201.
  ! Supabase applies by version, so they will still run on databases that have not seen them,
  ! but confirm they do not assume schema state that a later fork migration already changed.
```

Reading: 23 upstream commits are pending. All 13 generated files the merge
touches were taken from upstream by the `regen` driver without conflict — under
the old process every one of them was a hand-resolved conflict. 16 real files
conflict; they fall into three of the groups in `CUSTOMIZATIONS.md` §(b): the
accounting/post-payment merge residue (5 files, **upstream or re-resolve toward
upstream**), the test files adjusted to earlier upstream refactors (7 files,
**drop the fork versions**), and the invoice-intake wiring in
`purchasing.service.ts` plus the generator hardening in `service-metadata.ts`
(**extension point** / **upstream**). `seed.data.ts` and `docs/app/docs/layout.tsx`
are merge debris to re-resolve toward upstream. Three incoming upstream migrations
are timestamped before the fork's newest migration; they touch accounting and the
returns module, not the fork's tables, so the ordering warning is informational.


## Snapshot 4 — after the first sync with the new tooling (`sync/upstream-2026-09-11`, 2026-09-11)

```
727 files changed, 119602 insertions(+), 12607 deletions(-)
fork-added files: 581 · shared files modified: 143 · upstream files deleted: 3
upstream commits not yet merged: 0
```

Upstream `85d9006e11` merged: 24 commits, 16 hand-resolved conflicts, all six
generated files taken by the `regen` driver and rebuilt from scratch. The
accounting functions and the seven upstream-adjusted test files were re-resolved
toward upstream, which is why the shared-file count dropped.

Top 20 shared upstream files by lines changed (added+deleted):

```
lines    added    deleted  path
9206     5691     3515     packages/database/supabase/functions/lib/types.ts
9206     5691     3515     packages/database/src/types.ts
6492     3378     3114     packages/jobs/manifests/schema.json
6153     5646     507      packages/database/src/swagger-docs-schema.ts
1096     956      140      docs/components/editorial/architecture-diagrams.tsx
861      634      227      pnpm-lock.yaml
840      834      6        packages/locale/locales/zh/erp.po
840      834      6        packages/locale/locales/tr/erp.po
840      834      6        packages/locale/locales/hi/erp.po
840      834      6        packages/locale/locales/de/erp.po
838      833      5        packages/locale/locales/ru/erp.po
838      833      5        packages/locale/locales/pt/erp.po
838      833      5        packages/locale/locales/pl/erp.po
838      833      5        packages/locale/locales/ko/erp.po
838      833      5        packages/locale/locales/ja/erp.po
838      833      5        packages/locale/locales/it/erp.po
838      833      5        packages/locale/locales/fr/erp.po
838      833      5        packages/locale/locales/es/erp.po
838      833      5        packages/locale/locales/en/erp.po
555      553      2        apps/erp/app/modules/purchasing/purchasing.service.ts
```

### Files that conflicted in the last 5 upstream merges (as of snapshot 4)
(none of the last 5 merges recorded conflicts)

### rerere cache (as of snapshot 4): 16 recorded resolution(s)

## Snapshot 5 — the 2026-12-07 sync, staged (`sync/upstream-2026-12-07`, 2026-12-07)

Upstream `28b2473390` merged into `saturn/main` `64cf427529` (merge base
`85d9006e11`): 1,419 upstream commits, 145 files with conflicts (git's merge
message). Counted against `28b2473390` from the staged index before the merge
commit. The generated files are left out because they were still being rebuilt;
run `bash scripts/fork/drift.sh` after the merge commit for the full figures.

```
1084 files changed, 171771 insertions(+), 1103 deletions(-)   (generated files excluded)
fork-added files: 935 · shared files modified: 147 · upstream files deleted: 2
upstream commits not yet merged: 0
```

Top 20 shared upstream files by lines changed (added+deleted), generated files
excluded:

```
lines    added    deleted  path
840      678      162      apps/erp/app/modules/items/items.service.ts
786      785      1        packages/locale/locales/de/erp.po
780      780      0        packages/locale/locales/ja/erp.po
774      774      0        packages/locale/locales/ko/erp.po
774      774      0        packages/locale/locales/es/erp.po
774      773      1        packages/locale/locales/hi/erp.po
773      773      0        packages/locale/locales/ru/erp.po
772      772      0        packages/locale/locales/pl/erp.po
772      771      1        packages/locale/locales/zh/erp.po
772      771      1        packages/locale/locales/tr/erp.po
768      768      0        packages/locale/locales/pt/erp.po
766      766      0        packages/locale/locales/fr/erp.po
763      763      0        packages/locale/locales/it/erp.po
738      738      0        packages/locale/locales/en/erp.po
227      152      75       apps/erp/app/modules/purchasing/ui/SupplierInteraction/SupplierInteractionDocuments.tsx
217      212      5        apps/erp/app/modules/purchasing/purchasing.service.ts
189      8        181      apps/erp/app/modules/invoicing/ui/PurchaseInvoice/usePurchaseInvoiceAutoFill.ts
153      137      16       packages/auth/src/services/session.server.ts
140      78       62       apps/erp/app/modules/items/ui/Tools/ToolForm.tsx
140      78       62       apps/erp/app/modules/items/ui/Parts/PartForm.tsx
```

Reading: upstream reshaped most of the code the fork hooks into (edge functions
to `defineServiceFn` operations, no module barrels, page permissions, MCP in
`packages/ee`), so nearly every fork hook was re-applied rather than kept. The
fork's own code grew (portal platform, intake, HQ integration); the shared-file
count stayed about the same because new hooks replaced the ones upstream deleted.

### Shared files the fork still modifies

[`CUSTOMIZATIONS.md`](CUSTOMIZATIONS.md) §(b) lists all 149 by group. The
costly groups are the same features as before, now in upstream's shape: invoice
intake wiring (24 files), the item forms' deferred master creation (16), HQ
authz hooks (10), the portal API gate (6) and MCP (5).

New shared-file edits in this sync, each because upstream moved the code the
fork hooks:

- `apps/erp/app/modules/router.server.ts`: registers the `portal` module.
- `apps/erp/app/modules/settings/settings.server.ts`, `settings.service.ts` and
  `apps/erp/app/modules/users/users.service.ts`: the HQ authz hooks that sat in
  the `seed-company` edge function, `people.tsx` and the ERP `users.server.ts`.
- `packages/env/src/schema.ts`: spreads `saturnSchema`.
- `packages/ee/src/mcp/server.ts` and
  `apps/erp/app/routes/api+/mcp+/lib/tool-permissions.test.ts`: MCP moved into
  `packages/ee`; the request limits and the portal gate pins followed it.
- `oxlint.config.ts` and `.oxfmtrc.jsonc`: lint and format the portal apps,
  which Biome covered before.
- `contrib/deploying/AGENTS.md`: the Swarm recipe builds `Dockerfile.saturn`.
- `packages/database/src/access/pages/invoicing.ts`: the intake routes belong
  to the purchase-invoices page.

Drift this sync removed (the file is upstream's again, or upstream deleted it):

- Generator hardening: `scripts/generate-{db-types,mcp,swagger-docs}.ts`,
  `scripts/{sales-invoice-report,sandbox}.ts`, `scripts/lib/*`,
  `scripts/model-upload.ts`. Upstream adopted `scripts/lib/generate-db-types.ts`,
  `local-script-config.ts` and `swagger-schema.ts`; the fork's separate tests
  for them were dropped.
- Docs-site residue (`docs/components/editorial/architecture-diagrams.tsx`,
  `docs/next.config.mjs`, the `llms` routes and sitemap) and the agent
  knowledge-base generator, which upstream deleted.
- Every edge-function edit (`functions/lib/{supabase,utils}.ts`,
  `seed-company`, `thumbnail`) and the functions' generated types copy:
  upstream deleted the functions. (The post-payment, seed-data and
  `docs/app/docs/layout.tsx` drift had already been resolved toward upstream in
  the 2026-09-11 sync.)
- `packages/dev/docker/docker-compose.dev.yml`: upstream's dev stack pins
  storage-api 1.89.12, past both advisories.
- `turbo.json`, root `Dockerfile`, `.github/workflows/deploy.yml`, the root
  `fast-uri` dependency, and the MCP test repairs under `apps/erp/test/`.
- `apps/erp/app/modules/items/items.server.ts`, `invoicing/invoicing.models.ts`,
  `purchasing/purchasing.models.ts`, `users/users.server.ts` and
  `routes/x+/settings+/people.tsx`: their fork code moved to the files above or
  to fork-owned files.

Left to drop on the next sync: two comment-only edits from the knowledge →
portal rename (`packages/jobs/src/inngest/functions/events/fk-snapshots.ts`,
`packages/jobs/src/inngest/functions/tasks/company-backup.closure.test.ts`).

### Upstream changes the fork does not follow

- **Envoy gateway.** Upstream replaced Kong with an Envoy `gateway` and deleted
  `packages/dev/docker/kong.yml`. Production keeps Kong 2.8.1, because both
  gateway safeguards (`auth/kong-authz-api.lua`, `auth/kong-storage-gate.lua`)
  are Kong plugins tested against a real Kong.
  `contrib/deploying/gcp-tailscale/kong.yml` is upstream's last Kong route
  table, unchanged, and `kong_gateway.py` swaps it in, failing closed if
  upstream's gateway changes shape. Porting the gates to Envoy is its own change.
- **Supavisor.** Upstream's self-host compose adds a Supavisor pooler.
  `supavisor.py` removes it: it needs a database, a login role and functions
  that an existing data volume never gets, plus new secrets. The apps connect
  directly, as before.
- **PostgreSQL 17.** Upstream's stacks moved to PostgreSQL 17. Production stays
  on 15 (`service_images.py`): a data directory runs only under the major that
  created it, so moving is a planned dump and restore, not a sync.
- **CAD assembler.** Upstream's 3D-model processing and thumbnails come from
  `apps/assembler`, which this deployment does not run (nor does upstream's
  self-host recipe).
- **Image workflows.** `build-images.yml` and `deploy.yml` build from upstream's
  root `Dockerfile` and do nothing without `vars.IMAGE_REGISTRY`, which this fork
  does not set ([CONVENTIONS.md](CONVENTIONS.md#container-build-ownership)).
- **The shared `private` bucket.** Upstream moved every file to a bucket per
  company and dropped the "Shared Private Bucket" policy. The fork's invoice
  intake and Mercury import still keep their files in `private`, under their own
  storage policies, and upstream's company backups do not include them. The
  portal's `getDocumentReferences` now lists part documents in the company
  bucket, as upstream's item pages do. See
  [the record](../../.fork/decisions/2026-12-07-upstream-sync-storage-and-one-offs.md).
- **Page permissions and the HQ authz projection.** Upstream moved employee
  access to the `permission` table (person, role and API-key grants; the Admin
  system type is Full everywhere; read through `util.access_level`).
  `userPermission` now only feeds customer and supplier portal keys. The fork's
  HQ projection still writes `userPermission`, so enabling it no longer changes
  what an employee can do, and the permission lock's guard triggers do not cover
  `permission`, so page grants stay editable in Carbon while HQ manages access.
  Open decision for the maintainer; the HQ feed contract itself was repaired by
  `20261206214100_saturn-hq-feeds-after-page-permissions`.

Followed with adaptations: Node 26 images (`Dockerfile.saturn` mirrors upstream's
root `Dockerfile`), Storage's `imgproxy` transformer, Postgres sending its own
Inngest events (`util.send_inngest_event`), one-off scripts run from
`one-off-runner.ts` instead of CI, and mail configured through `SMTP_FROM` and
`RESEND_DOMAIN`.
