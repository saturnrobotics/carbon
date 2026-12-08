import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createDispatcher } from "./edge-main/handler.ts";
import { verifySupabaseJwt } from "./edge-main/jwt.ts";

const secret = "test-only-secret-not-for-any-deployment";
const now = 1900000000;
const userId = "10000000-0000-0000-0000-000000000001";
const claims = { role: "authenticated", sub: userId, exp: now + 3600 };
const origin = "https://erp.example.com";

function bearer(
  payload = claims,
  header = { alg: "HS256", typ: "JWT" },
  key = secret
) {
  const input = [header, payload]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .join(".");
  return `Bearer ${input}.${createHmac("sha256", key).update(input).digest("base64url")}`;
}

function request(
  path,
  { authorization, method = "POST", requestOrigin = origin, body } = {}
) {
  const headers = new Headers();
  if (authorization) headers.set("Authorization", authorization);
  if (requestOrigin) headers.set("Origin", requestOrigin);
  return new Request(`https://edge.example.com${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
}

function dispatcher(dispatch) {
  return createDispatcher({
    jwtSecret: secret,
    allowedOrigins: [origin, "https://mes.example.com"],
    nowSeconds: () => now,
    dispatch
  });
}

test("JWT verifier accepts correctly signed user, service and anon tokens", async () => {
  for (const payload of [
    claims,
    { role: "service_role", exp: now + 60 },
    { role: "anon", exp: now + 60 }
  ]) {
    assert.deepEqual(
      await verifySupabaseJwt(bearer(payload), secret, now),
      payload
    );
  }
});

test("JWT verifier rejects forged service role, wrong key and algorithm confusion", async () => {
  const forged = bearer(
    { role: "service_role", exp: now + 60 },
    undefined,
    "attacker-key"
  );
  const tokens = [
    forged,
    bearer(claims, { alg: "none" }),
    bearer(claims, { alg: "RS256" }),
    bearer(claims, { alg: "HS256", crit: ["b64"], b64: false }),
    "Bearer e30.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.",
    "Bearer invalid",
    null
  ];
  for (const token of tokens) {
    assert.equal(await verifySupabaseJwt(token, secret, now), null);
  }
  assert.equal(await verifySupabaseJwt(bearer(), "", now), null);
});

test("JWT verifier rejects expired, premature, malformed and privileged claims", async () => {
  for (const payload of [
    { ...claims, exp: now },
    { ...claims, exp: now - 1 },
    { ...claims, exp: `${now + 1}` },
    { ...claims, exp: undefined },
    { ...claims, nbf: now + 1 },
    { ...claims, nbf: "invalid" },
    { ...claims, role: "supabase_admin" },
    { ...claims, role: ["service_role"] },
    { ...claims, sub: undefined },
    { ...claims, is_anonymous: true }
  ]) {
    assert.equal(await verifySupabaseJwt(bearer(payload), secret, now), null);
  }
});

test("dispatcher never creates a worker for missing or forged authorization", async () => {
  let workers = 0;
  const handle = dispatcher(async () => {
    workers++;
    return new Response("unexpected");
  });
  for (const authorization of [undefined, bearer(claims, undefined, "wrong")]) {
    const result = await handle(request("/embedding", { authorization }));
    assert.equal(result.status, 401);
    assert.equal(result.headers.get("Access-Control-Allow-Origin"), origin);
  }
  assert.equal(workers, 0);
});

test("dispatcher permits signed user and service token requests", async () => {
  const seen = [];
  const handle = dispatcher(async (name) => {
    seen.push(name);
    return new Response("ok");
  });
  for (const authorization of [
    bearer(),
    bearer({ role: "service_role", exp: now + 60 })
  ]) {
    assert.equal(
      (await handle(request("/embedding", { authorization }))).status,
      200
    );
  }
  assert.deepEqual(seen, ["embedding", "embedding"]);
});

test("signed anon reaches no function", async () => {
  let workers = 0;
  const handle = dispatcher(async () => {
    workers++;
    return new Response("unexpected");
  });
  const authorization = bearer({ role: "anon", exp: now + 60 });
  // event-wake was the one function anon could call; Postgres no longer calls it.
  for (const path of ["/embedding", "/event-wake"]) {
    assert.equal((await handle(request(path, { authorization }))).status, 403);
  }
  assert.equal(workers, 0);
});

test("no function bypasses bearer verification", async () => {
  let workers = 0;
  const handle = dispatcher(async () => {
    workers++;
    return new Response("unexpected");
  });
  // The image functions that once took unauthenticated uploads are gone.
  for (const path of ["/image-resizer", "/logo-resizer", "/embedding"]) {
    for (const method of ["POST", "GET"]) {
      assert.equal((await handle(request(path, { method }))).status, 401);
    }
  }
  assert.equal(workers, 0);
});

test("CORS preflight does not execute functions and rejects outside origins", async () => {
  let workers = 0;
  const handle = dispatcher(async () => {
    workers++;
    return new Response("unexpected");
  });
  const allowed = await handle(request("/embedding", { method: "OPTIONS" }));
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), origin);
  const denied = await handle(
    request("/embedding", {
      method: "OPTIONS",
      requestOrigin: "https://other.example"
    })
  );
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(workers, 0);
});

test("dispatcher rejects path traversal and hides worker exceptions", async () => {
  let workers = 0;
  const handle = dispatcher(async () => {
    workers++;
    throw new Error("private connection string");
  });
  for (const path of ["/", "/%2e%2e%2flib", "/%2Fembedding", "/_private"]) {
    assert.equal(
      (await handle(request(path, { authorization: bearer() }))).status,
      404
    );
  }
  assert.equal(workers, 0);
  const failure = await handle(
    request("/embedding", { authorization: bearer() })
  );
  assert.equal(failure.status, 500);
  assert.deepEqual(await failure.json(), {
    message: "Function execution failed"
  });
});
