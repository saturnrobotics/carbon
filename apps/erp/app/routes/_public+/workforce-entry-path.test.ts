// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// @vitest-environment-options {"ERP_URL":"https://erp.example.com","MES_URL":"https://mes.example.com","DOMAIN":"example.com"}

// Saturn fork: the ERP's OAuth callback, run through the real route action, the
// real session module and the real MFA check. GoTrue and PostgREST answer over
// a stubbed fetch and Redis is in memory, so the cookies asserted here are the
// ones production issues. Whether the login page starts Google by itself is
// `getSaturnSignInOptions` (`@carbon/auth/saturn/sign-in-options`), tested by
// value beside it.
import { testRedis } from "../../../../../packages/kv/src/redis-test-fixture";
// After the fixture: @carbon/kv takes the Redis it finds on the global as it loads.
import {
  getAuthSession,
  getPendingMfaSession
} from "@carbon/auth/session.server";
import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { action } from "./callback";

const ORIGIN = "https://erp.example.com";
const REDIRECT_TO = "/x/portal?tab=1";
// GoTrue takes only a UUID as a user id.
const USER_ID = "4b0c2f6e-8d1a-4e3b-9c7f-2a5d6e8f1b3c";
const EMAIL = "user@example.com";

// The pre-split session cookie was scoped to the parent domain; only a header
// carrying that same Domain clears it from the browser.
const LEGACY_EXPIRY =
  "carbon=; Domain=example.com; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax";

/** The user's enrolled MFA factors, as GoTrue's admin API lists them. */
let factors: { id: string; factor_type: string; status: string }[] = [];

vi.stubGlobal("__redis", testRedis);
vi.stubGlobal("fetch", async (input: RequestInfo | URL): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  switch (url.pathname) {
    case "/auth/v1/token":
      return Response.json({
        access_token: "access-token",
        refresh_token: "refresh-token-2",
        token_type: "bearer",
        expires_in: 3600,
        expires_at: 4102444800,
        user: { id: USER_ID, email: EMAIL }
      });
    case `/auth/v1/admin/users/${USER_ID}/factors`:
      return Response.json(factors);
    case "/rest/v1/companies":
      return Response.json([
        {
          companyId: "company-1",
          companyGroupId: "group-1",
          name: "Synthetic Co",
          role: "employee",
          userId: USER_ID
        }
      ]);
    case "/rest/v1/user":
      return Response.json({ id: USER_ID, email: EMAIL, active: true });
    default:
      return Response.json({ message: "not found" }, { status: 404 });
  }
});

const verifiedTotp = [
  { id: "factor-1", factor_type: "totp", status: "verified" }
];

beforeEach(async () => {
  await testRedis.flushall();
  factors = [];
});

async function signIn(redirectTo?: string) {
  const form = new URLSearchParams({
    refreshToken: "refresh-token",
    userId: USER_ID
  });
  if (redirectTo) form.set("redirectTo", redirectTo);
  return (await action({
    request: new Request(`${ORIGIN}/callback`, { method: "POST", body: form }),
    params: {},
    context: {}
  } as ActionFunctionArgs)) as Response;
}

/** A Set-Cookie header's name and its attributes, without the signed value. */
function shape(header: string) {
  const [pair, ...attributes] = header.split("; ");
  return [pair.slice(0, pair.indexOf("=")), ...attributes.sort()];
}

/** The `Cookie` header a browser sends back after `response`. */
function returned(response: Response) {
  return new Request(`${ORIGIN}/mfa`, {
    headers: {
      Cookie: response.headers
        .getSetCookie()
        .map((header) => header.split("; ")[0])
        .filter((pair) => !pair.endsWith("="))
        .join("; ")
    }
  });
}

describe("ERP sign-in callback", () => {
  it("sends a user with a verified TOTP factor to /mfa, parking the redirect target and no session", async () => {
    factors = verifiedTotp;

    const response = await signIn(REDIRECT_TO);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/mfa");
    // The ERP's own host-only cookie: no Domain, so the MES never sees it.
    expect(response.headers.getSetCookie().map(shape)).toEqual([
      [
        "carbon-erp",
        "HttpOnly",
        expect.stringMatching(/^Max-Age=\d+$/),
        "Path=/",
        "SameSite=Lax",
        "Secure"
      ],
      shape(LEGACY_EXPIRY)
    ]);
    expect(await getPendingMfaSession(returned(response))).toMatchObject({
      authSession: {
        userId: USER_ID,
        accessToken: "access-token",
        companyId: "company-1"
      },
      redirectTo: REDIRECT_TO
    });
    expect(await getAuthSession(returned(response))).toBeUndefined();
  });

  it.each([
    { user: "a user with a verified TOTP factor", enrolled: verifiedTotp },
    { user: "a user without MFA", enrolled: [] }
  ])(
    "expires the legacy parent-domain cookie when $user signs in",
    async ({ enrolled }) => {
      factors = enrolled;

      const response = await signIn(REDIRECT_TO);

      expect(response.status).toBe(302);
      expect(
        response.headers
          .getSetCookie()
          .filter((header) => header === LEGACY_EXPIRY)
      ).toHaveLength(1);
    }
  );

  it("signs a user without MFA straight in, to the redirect target", async () => {
    const response = await signIn(REDIRECT_TO);

    expect(response.headers.get("Location")).toBe(REDIRECT_TO);
    expect(await getAuthSession(returned(response))).toMatchObject({
      userId: USER_ID,
      companyId: "company-1",
      companyGroupId: "group-1"
    });
  });
});
