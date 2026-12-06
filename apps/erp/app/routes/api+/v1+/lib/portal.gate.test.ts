// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Saturn fork: who may run a portal operation, through the real router, its
// gate, the real service functions and the real HTTP handler. The caller's
// Supabase client answers over a stubbed fetch, so a request in `requests` is
// one that reached the database. Authentication is not under test here
// (authenticate.http.test.ts): each case is the context `resolveApiContext`
// builds for a delegated workforce request.
//
// Two layers refuse a workforce caller: the gate checks the caller registry,
// the capability and MFA (`assertWorkforceAuthorization`, workforce.test.ts);
// the service function checks the user's own Carbon page permission in the
// caller's company. Every other caller kind is told the operations do not exist.

import { NO_ORIGIN } from "@carbon/api/service-fn.server";
import { claimsFor, type Grant } from "@carbon/database/access";
import { createCatalogSearch } from "@carbon/ee/mcp";
import { getCompanyPrivateBucket } from "@carbon/files";
import { call, ORPCError } from "@orpc/server";
import { createClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it } from "vitest";
import {
  isPortalOperation,
  PORTAL_OPERATIONS,
  portalCapabilityFor
} from "~/modules/portal/portal.utils";
import { loader as openApiLoader } from "../openapi[.]json";
import type { AuthedContext } from "./base.server";
import { callOperation } from "./call.server";
import { openApiHandler } from "./handler.server";
import {
  DISCLOSED_OPERATIONS,
  disclosedOperationsByName,
  OPERATIONS,
  operationId
} from "./operations.server";
import { disclosedRouter, router } from "./router.server";

const portalOperations = OPERATIONS.filter(isPortalOperation);
const COMPANY = "cmp_alpha";

const ITEM = {
  id: "item_x",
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
const PURCHASE_ORDER = {
  id: "po_x",
  purchaseOrderId: "PO-0001",
  revisionId: 0,
  status: "Planned",
  orderDate: null,
  supplierId: "sup_x",
  supplierReference: null,
  closedAt: null,
  updatedAt: null
};
const ROWS: Record<string, unknown[]> = {
  item: [ITEM],
  purchaseOrder: [PURCHASE_ORDER]
};

/** What the caller's client sent: each table read, with its company filter. */
let requests: URL[] = [];
const client = createClient("http://portal.test", "anon-key", {
  auth: { persistSession: false, autoRefreshToken: false },
  global: {
    fetch: async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      // A storage folder listing (company bucket) answers with one empty page.
      if (url.pathname.startsWith("/storage/v1/object/list-v2/"))
        return Response.json({ folders: [], objects: [], hasNext: false });
      return Response.json(ROWS[url.pathname.split("/").at(-1) ?? ""] ?? []);
    }
  }
}) as unknown as AuthedContext["client"];

beforeEach(() => {
  requests = [];
});

/** A user's permissions as `resolveApiContext` reads them: `getFreshUserClaims`
 *  expands the user's grants in the company the principal is bound to. */
function permissionsOf(
  grants: Array<Pick<Grant, "module" | "level">>,
  companyId = COMPANY
) {
  return claimsFor(
    {
      role: "employee",
      admin: false,
      grants: grants.map((grant) => ({
        subject: "person",
        page: null,
        ...grant
      }))
    },
    companyId
  ).permissions;
}

const EVERY_PORTAL_PAGE = [
  { module: "Parts", level: "View" },
  { module: "Inventory", level: "View" },
  { module: "Purchasing", level: "Create" }
] as const;

function workforce(
  overrides: Partial<AuthedContext> = {},
  workforceOverrides: Partial<NonNullable<AuthedContext["workforce"]>> = {}
): AuthedContext {
  return {
    client,
    userId: "usr_synthetic",
    companyId: COMPANY,
    companyGroupId: "grp_alpha",
    authKind: "workforce",
    permissions: permissionsOf([...EVERY_PORTAL_PAGE]),
    role: "employee",
    origin: NO_ORIGIN,
    workforce: {
      allowedOperations: Object.keys(PORTAL_OPERATIONS),
      capabilities: [...new Set(Object.values(PORTAL_OPERATIONS))],
      policyVersion: "identity-1:permission-1",
      assurance: { required: false, satisfied: true, method: "carbon-mfa" },
      ...workforceOverrides
    },
    ...overrides
  };
}

// A valid input for each read, so a refusal is the gate's and not validation's.
const READS = [
  ["resolveItems", { search: "SYN-100", limit: 5 }, "/rest/v1/item"],
  ["getItemIdentity", { itemId: "item_x" }, "/rest/v1/item"],
  [
    "getDocumentReferences",
    { itemId: "item_x" },
    `/storage/v1/object/list-v2/${getCompanyPrivateBucket(COMPANY)}`
  ],
  ["getRecentReceipts", {}, "/rest/v1/receipt"],
  ["getRecentReceiptItems", {}, "/rest/v1/receiptLine"],
  [
    "getPurchaseStatus",
    { purchaseOrderId: "PO-0001" },
    "/rest/v1/purchaseOrder"
  ],
  ["getItemSupplierPricing", { itemId: "item_x" }, "/rest/v1/supplierPart"]
] as const;

/** The refusal's code, or "ran" when the operation ran. */
function outcome(name: string, input: object, context: AuthedContext) {
  return call(router.portal[name], input, { context }).then(
    () => "ran",
    (error: unknown) => {
      if (error instanceof ORPCError) return error.code;
      throw error;
    }
  );
}

describe("one allowlist", () => {
  it("names every generated portal operation, and its capability", () => {
    expect(
      Object.fromEntries(
        portalOperations.map((op) => [op.name, portalCapabilityFor(op.name)])
      )
    ).toEqual({
      portal_resolveItems: "portal.read",
      portal_getItemIdentity: "portal.read",
      portal_getDocumentReferences: "portal.read",
      portal_getRecentReceipts: "portal.read",
      portal_getRecentReceiptItems: "portal.read",
      portal_getPurchaseStatus: "portal.read",
      // The only read that discloses money has a capability of its own.
      portal_getItemSupplierPricing: "portal.read.pricing",
      portal_createProcurementDraft: "carbon.procurement.draft"
    });
    expect(Object.keys(PORTAL_OPERATIONS).sort()).toEqual(
      portalOperations.map((op) => op.name).sort()
    );
  });
});

describe("non-workforce callers", () => {
  it.each(["api-key", "oauth", "session"] as const)(
    "%s is told every portal operation does not exist",
    async (authKind) => {
      const context = workforce({
        authKind,
        role: authKind === "api-key" ? null : "employee",
        workforce: undefined
      });
      const codes = await Promise.all(
        portalOperations.map((op) => outcome(operationId(op), {}, context))
      );
      expect(codes).toEqual(portalOperations.map(() => "NOT_FOUND"));
      expect(requests).toEqual([]);
    }
  );

  it("is refused by callOperation (the MCP and agent path) before anything is read", async () => {
    const context = workforce({ authKind: "oauth", workforce: undefined });
    const results = await Promise.all(
      portalOperations.map((op) => callOperation(op.name, context, {}))
    );
    expect(results.map((result) => result.success)).toEqual(
      portalOperations.map(() => false)
    );
    expect(requests).toEqual([]);
  });
});

describe("workforce callers", () => {
  it.each(READS)(
    "runs %s for an authorized caller, filtered to the caller's company",
    async (name, input, table) => {
      expect(await outcome(name, input, workforce())).toBe("ran");
      expect(
        requests.map((url) => [url.pathname, url.searchParams.get("companyId")])
      ).toEqual([[table, table.startsWith("/rest/") ? `eq.${COMPANY}` : null]]);
    }
  );

  it.each(READS)(
    "refuses %s when the user's permissions are another company's",
    async (name, input) => {
      const context = workforce({
        permissions: permissionsOf([...EVERY_PORTAL_PAGE], "cmp_beta")
      });
      expect(await outcome(name, input, context)).toBe("FORBIDDEN");
      expect(requests).toEqual([]);
    }
  );

  it.each(READS)(
    "refuses %s to a user who is not an employee of the company",
    async (name, input) => {
      expect(await outcome(name, input, workforce({ role: null }))).toBe(
        "FORBIDDEN"
      );
      expect(requests).toEqual([]);
    }
  );

  // The capability says what HQ lets the portal ask; the user's own Carbon
  // permission still decides what they may see. A read passes on any page
  // that reads the same rows, as row-level security does: the purchase status
  // on Inventory's receipts too, the supplier prices on purchasing pages only.
  it.each([
    [
      "getItemSupplierPricing",
      { itemId: "item_x" },
      [
        { module: "Parts", level: "View" },
        { module: "Inventory", level: "View" }
      ]
    ],
    [
      "getPurchaseStatus",
      { purchaseOrderId: "PO-0001" },
      [{ module: "Parts", level: "View" }]
    ]
  ] as const)(
    "refuses %s to a user with no page that reads it, whatever the capability",
    async (name, input, grants) => {
      const context = workforce({ permissions: permissionsOf([...grants]) });
      expect(await outcome(name, input, context)).toBe("FORBIDDEN");
      expect(requests).toEqual([]);
    }
  );

  it("refuses the pricing read without the pricing capability", async () => {
    const context = workforce({}, { capabilities: ["portal.read"] });
    expect(
      await outcome("getItemSupplierPricing", { itemId: "item_x" }, context)
    ).toBe("FORBIDDEN");
    expect(requests).toEqual([]);
  });

  it("answers 403 over HTTP when a read-only caller invokes the procurement write", async () => {
    const { response } = await openApiHandler.handle(
      new Request(
        "https://erp.example.com/api/v1/portal/createProcurementDraft",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({})
        }
      ),
      {
        prefix: "/api/v1",
        context: workforce(
          {},
          {
            allowedOperations: Object.keys(PORTAL_OPERATIONS).filter(
              (name) => name !== "portal_createProcurementDraft"
            ),
            capabilities: ["portal.read"]
          }
        )
      }
    );

    expect(response?.status).toBe(403);
    expect(await response?.json()).toMatchObject({
      code: "FORBIDDEN",
      status: 403
    });
  });
});

describe("disclosure", () => {
  it("keeps portal operations in the router but out of the disclosed set", () => {
    expect(Object.keys(router.portal).sort()).toEqual(
      portalOperations.map(operationId).sort()
    );
    expect(
      portalOperations.filter((op) => disclosedOperationsByName.has(op.name))
    ).toEqual([]);
    expect(OPERATIONS.length - DISCLOSED_OPERATIONS.length).toBe(
      portalOperations.length
    );
    expect(disclosedRouter.portal).toBeUndefined();
  });

  it("search_tools cannot find them by module, name or query", async () => {
    // search_tools searches the disclosed operations only.
    const catalog = createCatalogSearch(DISCLOSED_OPERATIONS);
    expect(catalog.moduleNames).not.toContain("portal");
    const byModule = await catalog.search({
      module: "portal",
      limit: 20,
      offset: 0
    });
    expect(byModule.total).toBe(0);
    const byQuery = await catalog.search({
      query: "portal_getItemSupplierPricing supplier pricing",
      limit: 50,
      offset: 0
    });
    expect(byQuery.matches.map((m) => m.module)).not.toContain("portal");
  });

  it("the public OpenAPI document has no portal path or tag", async () => {
    const spec = (await (await openApiLoader()).json()) as {
      paths: Record<string, unknown>;
    };
    const paths = Object.keys(spec.paths);
    expect(paths.length).toBe(DISCLOSED_OPERATIONS.length);
    expect(paths.filter((path) => path.startsWith("/portal/"))).toEqual([]);
    expect(JSON.stringify(spec)).not.toContain("portal_");
  });
});
