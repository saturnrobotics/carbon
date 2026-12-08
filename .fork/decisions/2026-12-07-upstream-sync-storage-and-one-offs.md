# Upstream sync 2026-12-07: per-company buckets and the restored one-off scripts

Base: `saturn/main` at `64cf427529`, merging upstream `28b2473390` (merge base
`85d9006e11`). Between the two, upstream moved every company's files from the
shared `private` bucket into a bucket per company (bucket id = company id). Two
one-off scripts did the move: `scripts/one-off/migrate-private-buckets.ts` copied
each company's objects, and `relocate-legacy-audit-archives.ts` moved the audit
archives stored at `audit-logs/<companyId>/…` and repointed their
`auditLogArchive` rows. A third, `recopy-private-buckets.ts`, ran the copy again.
Upstream's CI ran all three once per database. Then upstream deleted them
(`f499a2d23a`), stopped reading and writing `private`, and dropped its
"Shared Private Bucket" policy (`20261020051356_drop-shared-private-bucket-policy`).

## 1. Restore the copy and relocation scripts

The fork's merge base predates the scripts, so no fork database has run them.
Without them, every file a fork deployment stored before this sync (part and
document attachments, audit archives) stays in `private`, which the merged apps
no longer read.

- Restore both scripts under `scripts/one-off/`, each with a comment that it is
  safe to delete once every fork deployment has its `scriptRun` row.
- The fork deploys without upstream's CI, so
  `contrib/deploying/gcp-tailscale/one-off-runner.ts` runs them in
  `maintenance-apply`, after migrations and the seed and before ERP and MES
  start. It reuses `ci/src/one-off-scripts.ts` and keeps CI's exit-code
  contract: 0 records the run, 75 defers it to the next maintenance release, and
  anything else fails the deploy. A change under `scripts/one-off/` forces a
  maintenance release (`prepare_release.py`).

## 2. Leave `invoice-intake/` and `mercury/` in `private`

`migrate-private-buckets.ts` neither lists nor copies
`<companyId>/invoice-intake/` or `<companyId>/mercury/`.

- A copy in the company bucket would fall under upstream's "Company bucket
  access" policy, which gives every employee of the company read, write and
  delete on the bucket (except `exports/` and `audit-logs/`). The financial
  documents there are guarded today by the fork's own storage policies, which
  apply only to `private`.
- No fork code reads a company bucket: intake and the Mercury import read and
  write these folders only in `private`. A copy would only widen access.

## 3. Treat a missing bucket as a failure in the archive relocation

Upstream's `relocate-legacy-audit-archives.ts` counted any "not found" from the
copy as a missing archive: reported, left as it is, and not retried. Storage
also answers "Bucket not found" when the destination company bucket does not
exist yet. Upstream's script would then exit 0 and record its run, and the
archive would stay in `private`, where nothing reads it, with no further retry.
The fork's copy counts "Bucket not found" as a failure: the script exits 75
(deferred), writes no `scriptRun` row, and the next maintenance release runs it
again.

## 4. Do not restore `recopy-private-buckets.ts`

Upstream needed a second pass because its first copy ran during a rolling
deploy, while running code could still write to `private`. The fork's copy runs
in `maintenance-apply`, which refuses to start unless every container of the
stack is stopped, and the apps start only after the scripts finish. Nothing
writes the copied folders during or after the copy: upstream's code no longer
writes `private`, and the fork's writers use only the two excluded folders.

## 5. Name a reviewed material as upstream names a generated one

Upstream now derives a generated material's ID and name on the server
(`planNewMaterial`, `newMaterialIdentity`) instead of trusting the form. The
first resolution of this sync refused every reviewed Material proposal in a
company with generated IDs, which removed a fork feature: intake approval of
generated-ID materials, recorded in the intake playbook and lesson
2026-09-08. `prepareReviewedItemCreations` instead derives the identity from
the proposal's substance, shape, type, finish, grade and dimension in the same
transaction (`generateMaterialIdentity`, with names and codes read by the
reference query it already runs) and applies `newMaterialIdentity`: a proposal
whose ID or name differs from the derived one, such as one saved before a
taxonomy rename, is refused with the derived values; a proposal with no
substance or shape is refused as upstream refuses it. Companies with typed IDs
are unchanged.

## 6. Grandfather the fork's findings under upstream's new conformance checks

This sync brings upstream's conformance checks (`ci/checks`), and fork code that
predates them breaks 157 of their rules (141 baseline keys). Every key was
traced to the fork head before the merge, four of them under paths the merge
renamed, so the merge itself adds none. They are added to
`ci/checks/src/conformance/baseline.json`, which upstream defines as the
violations that existed before a check did, without reordering upstream's
entries. Approved by the maintainer for this sync.

- 14 keys cannot be fixed in code: `no-module-permission-key` and
  `no-legacy-rls` in fork migrations already applied in production;
  `module-shape` for the server-only ERP `portal` module; `no-raw-rounding` on
  PNG scanline byte arithmetic inside the child-process decoder string in
  `packages/jobs/src/invoice-intake/image.ts`.
- 127 keys are test style (`test-mocks-own-module`, `unit-test-no-database`,
  `database-tests-home`, `test-weak-assertion`, `test-reads-source`). Upstream
  fixed its own and keeps almost none in the baseline. They stay grandfathered
  only until a follow-up moves the fork's database suites into
  `tests/integration` and replaces first-party mocks with tests of pure
  decisions, removing each key as it is fixed.

## 7. Restore the CRM customer contract with the feeds

`saturn/main` gained `20261111100000_saturn-hq-crm-customers` (#102) while this
sync was open: `hq_api` reads `customer.id`, `companyId` and `name`, filtered by
`view` on `carbon:module.sales:<companyId>`. Upstream's
`20261111050000_page-permissions` drops every policy on `customer`. It sorts
before #102's migration, but a database that already ran #102 applies it
afterwards, which would remove both `hq_api` policies on `customer`, including
the restrictive one that stops forged JWT claims widening what `hq_api` reads.
`20261206214100_saturn-hq-feeds-after-page-permissions`, new in this sync, now
restores the customer contract with the six feed tables, unchanged from #102.
`tests/integration/sql/saturn-hq-feeds.test.sql` covers its rows, forged
claims, columns and helpers, and runs #102's block and the re-apply together to
show they agree. HQ's `deploy/data/tenants.sql` must carry the extended block.

## Consequences and open follow-ups

- **`private` stays in use.** Fork invoice intake and the Mercury import keep
  their files in the retired bucket. Do not empty or delete `private`, as
  upstream's migration comment suggests for its own deployments.
- **Backups and purges skip those files.** Upstream's company backups collect
  files only from the company bucket, so a backup does not contain the intake
  and Mercury files (its rows still name them). Company purge no longer drains
  `private`, so a purged company's intake and Mercury files remain.
- **Portal document references.** `getDocumentReferences`
  (`apps/erp/app/modules/portal/portal.service.ts`) listed
  `<companyId>/parts/<itemId>` in `private` with the caller's client, where
  upstream no longer writes part documents and no policy lets a caller list
  since the shared policy was dropped. This sync moved the read to the company
  bucket (`storage(client).company(companyId)`, as upstream's `getItemFiles`).
- Moving intake and Mercury to the company bucket needs storage policies that
  keep "Company bucket access" off those folders, plus backup and purge support.
  That is a separate change.
