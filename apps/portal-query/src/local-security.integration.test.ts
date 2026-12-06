// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { randomUUID } from "node:crypto";
import { createRedisCache } from "@carbon/portal/cache/redis.server";
import { postgresIdentityStore } from "@carbon/portal/identity-store.server";
import { getDisposableLocalDatabaseUrl } from "@carbon/portal/test/database";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { createReadHandler } from "./query.server";

it("real Redis hits cannot survive canonical user or document grant revocation", async () => {
  const connectionString = getDisposableLocalDatabaseUrl();
  const adminUrl = new URL(connectionString);
  adminUrl.username = "supabase_admin";
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
  const pool = new Pool({
    connectionString,
    options: "-c role=portal_read",
    max: 2
  });
  const redisUrl = process.env.PORTAL_TEST_REDIS_URL;
  if (!redisUrl)
    throw new Error("Local security proof requires PORTAL_TEST_REDIS_URL");
  const cache = createRedisCache(redisUrl);
  const id = `local-security-${randomUUID()}`;
  let hits = 0;
  let stores = 0;
  const originalUser = await admin.query(
    'SELECT active FROM public."user" WHERE id=$1',
    ["bob"]
  );
  const originalGrant = await admin.query(
    'SELECT "revokedAt" FROM portal."grant" WHERE id=$1 AND "companyId"=$2',
    ["grant-b-local", "company-b"]
  );
  // Deactivating a Carbon user revokes every binding of that user
  // (public.portal_propagate_identity_revocation), and re-activating the
  // user deliberately does not restore one: re-enrollment is explicit. So the
  // bindings admissible now are the ones this test has to re-enroll after it
  // drives the deactivation, and the ones it owes the fixture back at the end.
  const enrolled = await admin.query<{ id: string }>(
    'SELECT id FROM portal."identityBinding" WHERE "canonicalUserId"=$1 AND active',
    ["bob"]
  );
  const enrolledIds = [id, ...enrolled.rows.map((row) => row.id)];
  const reenroll = () =>
    admin.query(
      'UPDATE portal."identityBinding" SET active=true,version=version+1,"updatedBy"=$2,"updatedAt"=now() WHERE id=ANY($1::text[]) AND NOT active',
      [enrolledIds, "bob"]
    );
  expect(originalUser.rows).toHaveLength(1);
  expect(originalGrant.rows).toHaveLength(1);
  try {
    await admin.query(
      `INSERT INTO portal."identityBinding" (id,"companyId","createdBy",issuer,subject,"canonicalUserId",active,capabilities) VALUES ($1,'company-b','bob','https://cloud.google.com/iap',$1,'bob',true,ARRAY['portal.read'])`,
      [id]
    );
    const handler = createReadHandler({
      pool,
      manualSourceId: "source-b",
      identityStore: postgresIdentityStore(pool),
      configuration: {
        version: 1,
        receiver: { id, audience: id },
        callers: [
          {
            callerId: id,
            serviceAccountSubject: id,
            sourceIapAudience: id,
            operations: ["portal.query"],
            capabilities: ["portal.read"],
            requiredAccessLevels: []
          }
        ]
      },
      tokenVerifier: {
        verifyServiceToken: async () => ({
          iss: "https://accounts.google.com",
          sub: id,
          aud: id,
          iat: 900,
          exp: 1200
        }),
        verifyIapToken: async () => ({
          iss: "https://cloud.google.com/iap",
          sub: id,
          aud: id,
          iat: 900,
          exp: 1200
        })
      },
      nowEpochSeconds: 1000,
      origin: "https://portal.example",
      businessTimezone: "UTC",
      cacheStore: {
        async get(key) {
          const value = await cache.store.get(key);
          if (value !== undefined) hits++;
          return value;
        },
        async set(key, value, ttl) {
          await cache.store.set(key, value, ttl);
          stores++;
        }
      }
    });
    const query = (companyId = "company-b") =>
      handler(
        new Request("https://query.example/v1/query", {
          method: "POST",
          headers: {
            authorization: "Bearer synthetic",
            "x-portal-user-evidence": "synthetic",
            "x-portal-company-id": companyId,
            "content-type": "application/json"
          },
          body: JSON.stringify({
            requestId: randomUUID(),
            text: "manual",
            mode: "locate",
            locale: "en"
          })
        })
      );
    const initial = await query();
    expect(initial.status).toBe(200);
    expect(
      (await initial.json()).evidence.some(
        (row: { id: string }) => row.id === "chunk-doc-b"
      )
    ).toBe(true);
    expect(stores).toBeGreaterThan(0);
    expect((await query()).status).toBe(200);
    expect(hits).toBeGreaterThan(0);
    // The query handler answers a verifier failure with its refusal — the
    // class, never the reason; assert that contract, not merely non-200. It
    // was `503 query_unavailable`, which told a denied reader the service was
    // down and told an operator nothing about which of the two had happened.
    const wrongCompany = await query("company-a");
    expect(wrongCompany.status).toBe(403);
    expect(await wrongCompany.json()).toEqual({ error: "forbidden" });

    await admin.query('UPDATE public."user" SET active=false WHERE id=$1', [
      "bob"
    ]);
    const inactive = await query();
    expect(inactive.status).toBe(403);
    expect(await inactive.text()).not.toContain("chunk-doc-b");
    // Reactivating the user is not readmission: the deactivation revoked the
    // binding and that revocation is deliberately not undone by it. Prove both
    // halves, then re-enroll so the control below says what it claims — that
    // the denial above came from the revocation and not from a broken service.
    await admin.query('UPDATE public."user" SET active=$1 WHERE id=$2', [
      originalUser.rows[0].active,
      "bob"
    ]);
    const revokedBinding = await admin.query(
      'SELECT active FROM portal."identityBinding" WHERE id=$1 AND "companyId"=$2',
      [id, "company-b"]
    );
    expect(revokedBinding.rows[0].active).toBe(false);
    const reactivated = await query();
    expect(reactivated.status).toBe(403);
    expect(await reactivated.text()).not.toContain("chunk-doc-b");
    await reenroll();
    expect((await query()).status).toBe(200);

    await admin.query(
      'UPDATE portal."grant" SET "revokedAt"=now(),version=version+1 WHERE id=$1 AND "companyId"=$2',
      ["grant-b-local", "company-b"]
    );
    const revoked = await query();
    expect([200, 403]).toContain(revoked.status);
    expect(await revoked.text()).not.toContain("chunk-doc-b");
  } finally {
    await admin.query('UPDATE public."user" SET active=$1 WHERE id=$2', [
      originalUser.rows[0].active,
      "bob"
    ]);
    // The deactivation revoked the shared fixture's own binding too, and the
    // trigger does not undo that, so leaving it revoked would deny every later
    // read for this user in the same disposable database.
    await reenroll();
    await admin.query(
      'UPDATE portal."grant" SET "revokedAt"=$1,version=version+1 WHERE id=$2 AND "companyId"=$3',
      [originalGrant.rows[0].revokedAt, "grant-b-local", "company-b"]
    );
    await admin.query(
      'DELETE FROM portal."identityBinding" WHERE id=$1 AND "companyId"=$2',
      [id, "company-b"]
    );
    await Promise.all([cache.close(), pool.end(), admin.end()]);
  }
});
