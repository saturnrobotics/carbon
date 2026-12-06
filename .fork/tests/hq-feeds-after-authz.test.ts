import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

// HQ reads seven Carbon tables through hq_api policies: six for its FEEDS canvas
// and customer for its CRM (20261111100000_saturn-hq-crm-customers.sql). Their
// roles exist only on HQ's shared database, so the policies cannot be rules in
// packages/database/src/authz/manifest.ts; guarded DO-block migrations named
// `*_saturn-hq-feeds*.sql` create them instead. A generated authz migration
// drops EVERY policy on each table it ships, so one that ships a feed table
// and runs after the latest of those migrations leaves HQ without its feeds.

const MIGRATIONS = resolve("packages/database/supabase/migrations");
const FEED_TABLES = [
  "salesOrder",
  "salesOrderLine",
  "purchaseOrder",
  "purchaseOrderLine",
  "job",
  "company",
  "customer"
];
const REAPPLY_TEMPLATE =
  "20261206214100_saturn-hq-feeds-after-page-permissions.sql";

// The first line `authz migration` writes, read from its source so a reworded
// header cannot turn this guard into a silent pass.
const GENERATED_HEADER = /export const GENERATED_HEADER =\s*"([^"]+)";/.exec(
  readFileSync(resolve("packages/database/src/authz/migration.ts"), "utf8")
)?.[1];

const files = readdirSync(MIGRATIONS)
  .filter((file) => file.endsWith(".sql"))
  .sort();
const read = (file: string) => readFileSync(join(MIGRATIONS, file), "utf8");

/** The feed tables a generated migration ships: each opens a `-- <table>` block. */
const feedTablesShipped = (file: string) => {
  const sql = read(file);
  if (!GENERATED_HEADER || !sql.startsWith(GENERATED_HEADER)) return [];
  return FEED_TABLES.filter((table) =>
    new RegExp(`^-- ${table}$`, "m").test(sql)
  );
};

test("the guard reads generated authz migrations and the HQ feed migrations", () => {
  assert.ok(
    GENERATED_HEADER,
    "GENERATED_HEADER not found in packages/database/src/authz/migration.ts; update this test"
  );
  assert.ok(
    files.some((file) => /^\d+_saturn-hq-feeds.*\.sql$/.test(file)),
    "no *_saturn-hq-feeds*.sql migration found"
  );
  // Upstream's own migrations ship these tables, so finding none means the
  // `-- <table>` block format changed and the check below would pass blind.
  assert.ok(
    files.some((file) => feedTablesShipped(file).length > 0),
    "no generated authz migration ships an HQ feed table: has the `-- <table>` block format in packages/database/src/authz/migration.ts changed?"
  );
});

test("no generated authz migration drops the HQ feed policies after the latest HQ feed migration", () => {
  const latestFeeds = files
    .filter((file) => /^\d+_saturn-hq-feeds.*\.sql$/.test(file))
    .at(-1) as string;
  const late = files
    .filter((file) => file > latestFeeds)
    .flatMap((file) => {
      const tables = feedTablesShipped(file);
      return tables.length ? [`${file} (${tables.join(", ")})`] : [];
    });
  assert.deepEqual(
    late,
    [],
    [
      `These generated authz migrations run after ${latestFeeds} and drop every policy on HQ feed tables, which removes HQ's hq_api feed policies on its shared database:`,
      ...late.map((entry) => `  ${entry}`),
      `Add a new re-apply migration that sorts after them: a copy of the DO $hq_feeds$ block in ${REAPPLY_TEMPLATE}, named <timestamp>_saturn-hq-feeds-<reason>.sql (pnpm db:migrate:new saturn-hq-feeds-<reason>).`
    ].join("\n")
  );
});
