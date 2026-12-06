// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Saturn fork: how the v1 transport answers a request it cannot authenticate,
// through the real route action, `resolveApiContext` and `authorizeApiKey`.
// PostgREST answers over a stubbed fetch and Redis is in memory. Whether a
// workforce token's signature holds is the verifier's, tested with signed
// tokens in packages/portal (identity.signature.test.ts); here every refusal
// of the workforce branch reaches the caller as the same bare 401.
import { testRedis } from "../../../../../../../packages/kv/src/redis-test-fixture";
// After the fixture: @carbon/kv takes the Redis it finds on the global as it loads.
import { hashApiKey } from "@carbon/auth/auth.server";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import { action } from "../$";

const API_KEY = "crbn_synthetic_key";
const REGISTRY = JSON.stringify({
  version: 1,
  receiver: { id: "carbon-erp", audience: "https://erp.example.com" },
  callers: [
    {
      callerId: "portal-query",
      serviceAccountSubject: "synthetic-service-account-subject",
      sourceIapAudience: "/projects/0/global/backendServices/0",
      operations: ["portal_resolveItems"],
      capabilities: ["portal.read"],
      requiredAccessLevels: []
    }
  ]
});

/** The API key rows PostgREST holds, by key hash, and the hashes it was asked for. */
let apiKeys: Record<string, object> = {};
let lookedUp: string[] = [];

vi.stubGlobal("__redis", testRedis);
vi.stubGlobal("fetch", async (input: RequestInfo | URL): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname === "/rest/v1/apiKey") {
    const hash = (url.searchParams.get("keyHash") ?? "").replace(/^eq\./, "");
    lookedUp.push(hash);
    const row = apiKeys[hash];
    // `.single()` with no row: PostgREST's 406 and PGRST116.
    return row
      ? Response.json(row)
      : Response.json(
          { code: "PGRST116", message: "no rows", details: null, hint: null },
          { status: 406 }
        );
  }
  if (url.pathname === "/rest/v1/rpc/check_api_key_rate_limit") {
    return Response.json({
      success: true,
      limit: 60,
      remaining: 59,
      resetAt: 0
    });
  }
  return Response.json({ message: "not found" }, { status: 404 });
});

// The action loads the router over the whole operation catalog on its first
// authenticated request; load it here, so no case is timed with it.
beforeAll(() => import("./handler.server"), 60_000);

beforeEach(async () => {
  await testRedis.flushall();
  apiKeys = {};
  lookedUp = [];
});

afterEach(() => vi.unstubAllEnvs());

function post(headers: Record<string, string>) {
  return action({
    request: new Request("https://erp.example.com/api/v1/portal/resolveItems", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ search: "SYN-100", limit: 5 })
    }),
    params: {},
    context: {}
  } as never);
}

/** The Response the action threw, as its status and body. */
async function refusal(headers: Record<string, string>) {
  try {
    await post(headers);
  } catch (error) {
    if (error instanceof Response) {
      return { status: error.status, body: await error.text() };
    }
    throw error;
  }
  throw new Error("expected the action to refuse the request");
}

const workforceHeaders = {
  authorization: "Bearer synthetic.service.token",
  "x-portal-user-evidence": "synthetic.iap.assertion",
  "x-portal-company-id": "cmp_synthetic"
};

describe("v1 authentication error semantics", () => {
  describe("workforce branch", () => {
    // Portal evidence, or any bearer that is not an API key, selects it.
    it.each([
      { request: "portal evidence", headers: workforceHeaders },
      {
        request: "a bearer that is not an API key",
        headers: { authorization: "Bearer not-an-api-key" }
      }
    ])(
      "answers 503 to $request when no trusted-caller registry is configured",
      async ({ headers }) => {
        vi.stubEnv("PORTAL_TRUSTED_CALLERS_JSON", undefined);

        expect(await refusal(headers)).toEqual({
          status: 503,
          body: "Workforce authentication is not configured"
        });
        expect(lookedUp).toEqual([]);
      }
    );

    it.each([
      {
        request: "a spoofed identity header",
        headers: { ...workforceHeaders, "x-portal-actor-id": "usr_victim" }
      },
      {
        request: "a bearer with no portal evidence",
        headers: { authorization: "Bearer not-an-api-key" }
      }
    ])(
      "answers a bare 401 to $request once a registry is configured",
      async ({ headers }) => {
        vi.stubEnv("PORTAL_TRUSTED_CALLERS_JSON", REGISTRY);

        expect(await refusal(headers)).toEqual({
          status: 401,
          body: "Unauthorized"
        });
        expect(lookedUp).toEqual([]);
      }
    );
  });

  describe("API-key branch", () => {
    it("rejects a missing key with its own 401 text", async () => {
      expect(await refusal({})).toEqual({
        status: 401,
        body: "Unauthorized: send your API key as `Authorization: Bearer crbn_…`."
      });
    });

    it("looks up a crbn_ bearer as the API key, to which the portal does not exist", async () => {
      apiKeys[hashApiKey(API_KEY)] = {
        id: "key_synthetic",
        companyId: "cmp_synthetic",
        companyGroupId: "grp_synthetic",
        createdBy: "usr_synthetic",
        rateLimit: 60,
        rateLimitWindow: "1m",
        expiresAt: null,
        permission: [
          {
            companyId: "cmp_synthetic",
            module: "Parts",
            page: null,
            level: "View"
          }
        ]
      };

      const response = await post({ authorization: `Bearer ${API_KEY}` });

      expect(lookedUp).toEqual([hashApiKey(API_KEY)]);
      expect(response.status).toBe(404);
    });

    it("answers a key the database does not hold with authorizeApiKey's own 401", async () => {
      expect(await refusal({ authorization: "Bearer crbn_revoked" })).toEqual({
        status: 401,
        body: "Invalid API key"
      });
      expect(lookedUp).toEqual([hashApiKey("crbn_revoked")]);
    });
  });
});
