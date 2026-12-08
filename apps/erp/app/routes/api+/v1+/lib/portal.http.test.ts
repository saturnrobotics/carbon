// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Saturn fork: a delegated workforce request through the v1 HTTP handler, the
// real router and the real portal service function. The caller's Supabase
// client answers over a stubbed fetch; the context is the one
// `resolveApiContext` builds for a verified workforce request.

import { NO_ORIGIN } from "@carbon/api/service-fn.server";
import type { PrincipalAssurance } from "@carbon/portal/identity.server";
import { createClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuthedContext } from "./base.server";
import { openApiHandler } from "./handler.server";

const COMPANY = "cmp_synthetic";
const ITEM = {
  id: "item_synthetic",
  readableId: "SYN-100",
  readableIdWithRevision: "SYN-100-A",
  name: "Synthetic assembly",
  description: null,
  type: "Part",
  revision: "A",
  revisionStatus: "Production",
  mpn: "SYN-MPN-100",
  unitOfMeasureCode: "EA",
  active: true,
  updatedAt: null
};

/** What the caller's client sent PostgREST. */
let requests: URL[] = [];
const client = createClient("http://portal.test", "anon-key", {
  auth: { persistSession: false, autoRefreshToken: false },
  global: {
    fetch: async (input) => {
      requests.push(new URL(String(input)));
      return Response.json([ITEM]);
    }
  }
}) as unknown as AuthedContext["client"];

beforeEach(() => {
  requests = [];
});

function resolveItems(assurance: PrincipalAssurance) {
  return openApiHandler.handle(
    new Request("https://erp.example.com/api/v1/portal/resolveItems", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ search: "SYN-100", limit: 5 })
    }),
    {
      prefix: "/api/v1",
      context: {
        client,
        userId: "usr_synthetic",
        companyId: COMPANY,
        companyGroupId: "grp_synthetic",
        authKind: "workforce",
        permissions: {
          "parts.parts": { view: [COMPANY], create: [], update: [], delete: [] }
        },
        role: "employee",
        origin: NO_ORIGIN,
        workforce: {
          allowedOperations: ["portal_resolveItems"],
          capabilities: ["portal.read"],
          policyVersion: "identity-1:permission-1",
          assurance
        }
      }
    }
  );
}

describe("portal HTTP dispatch", () => {
  it("denies a required, unsatisfied assurance before anything is read", async () => {
    const { response } = await resolveItems({
      required: true,
      satisfied: false,
      method: "carbon-mfa"
    });

    expect(response?.status).toBe(403);
    expect(await response?.json()).toMatchObject({
      code: "FORBIDDEN",
      status: 403,
      data: { code: "step_up_required", method: "carbon-mfa" }
    });
    expect(requests).toEqual([]);
  });

  it("returns the projected item list, read in the caller's company", async () => {
    const { response } = await resolveItems({
      required: false,
      satisfied: true,
      method: "carbon-mfa"
    });

    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ results: [ITEM], count: null });
    expect(
      requests.map((url) => [url.pathname, url.searchParams.get("companyId")])
    ).toEqual([["/rest/v1/item", `eq.${COMPANY}`]]);
  });
});
