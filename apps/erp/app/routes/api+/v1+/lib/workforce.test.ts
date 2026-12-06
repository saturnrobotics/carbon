// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import type { ManifestEntry } from "@carbon/api";
import { NO_ORIGIN } from "@carbon/api/service-fn.server";
import { ORPCError } from "@orpc/server";
import { describe, expect, it } from "vitest";
import type { AuthedContext } from "./base.server";
import { assertWorkforceAuthorization } from "./base.server";

// A delegated workforce caller reaches an operation only when HQ's caller
// registry names it and the principal holds the capability the portal module
// assigns it. The user's own Carbon permission is the service function's gate,
// which runs after this one.
function context(
  overrides: Partial<NonNullable<AuthedContext["workforce"]>> = {}
): AuthedContext {
  return {
    client: {} as never,
    userId: "usr_existing",
    companyId: "cmp_alpha",
    companyGroupId: "grp_alpha",
    authKind: "workforce",
    permissions: {},
    role: "employee",
    origin: NO_ORIGIN,
    workforce: {
      allowedOperations: ["portal_getItemIdentity"],
      capabilities: ["portal.read"],
      policyVersion: "identity-2:permission-4",
      assurance: { required: false, satisfied: true, method: "carbon-mfa" },
      ...overrides
    }
  };
}

function refusal(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error instanceof ORPCError
      ? { status: error.status, data: error.data }
      : error;
  }
  return undefined;
}

const itemIdentity = {
  name: "portal_getItemIdentity",
  module: "portal",
  permission: { module: "parts", actions: ["view"] }
} as ManifestEntry;

const FORBIDDEN = { status: 403, data: undefined };

describe("workforce operation authorization", () => {
  it("admits the operation the registry names, with its capability", () => {
    expect(
      refusal(() => assertWorkforceAuthorization(context(), itemIdentity))
    ).toBeUndefined();
  });

  it.each([
    { missing: "operation", override: { allowedOperations: [] } },
    { missing: "capability", override: { capabilities: [] } }
  ])("refuses a missing $missing", ({ override }) => {
    expect(
      refusal(() =>
        assertWorkforceAuthorization(context(override), itemIdentity)
      )
    ).toEqual(FORBIDDEN);
  });

  it("refuses an operation the portal module does not publish", () => {
    expect(
      refusal(() =>
        assertWorkforceAuthorization(
          context({ allowedOperations: ["portal_updateItem"] }),
          { ...itemIdentity, name: "portal_updateItem" }
        )
      )
    ).toEqual(FORBIDDEN);
  });

  // A read widened over several modules' pages has no `module`; it still
  // names pages, which the service function's gate checks. Only a gate any
  // member of the company passes names none.
  it("admits a read whose gate names pages of several modules", () => {
    expect(
      refusal(() =>
        assertWorkforceAuthorization(context(), {
          ...itemIdentity,
          permission: {
            module: null,
            actions: [],
            oneOf: {
              pages: ["inventory.receipts", "purchasing.purchaseOrders"],
              level: "View",
              by: []
            }
          }
        })
      )
    ).toBeUndefined();
  });

  it("refuses an operation that membership alone would pass", () => {
    expect(
      refusal(() =>
        assertWorkforceAuthorization(context(), {
          ...itemIdentity,
          permission: { module: null, actions: [] }
        })
      )
    ).toEqual(FORBIDDEN);
  });

  it("refuses the procurement draft without its own capability", () => {
    const procurement = {
      name: "portal_createProcurementDraft",
      module: "portal",
      permission: { module: "purchasing", actions: ["create"] }
    } as ManifestEntry;
    const allowed = { allowedOperations: ["portal_createProcurementDraft"] };
    expect(
      refusal(() =>
        assertWorkforceAuthorization(
          context({ ...allowed, capabilities: ["carbon.procurement.draft"] }),
          procurement
        )
      )
    ).toBeUndefined();
    expect(
      refusal(() =>
        assertWorkforceAuthorization(
          context({ ...allowed, capabilities: ["portal.read"] }),
          procurement
        )
      )
    ).toEqual(FORBIDDEN);
  });

  describe("required assurance", () => {
    it.each(["carbon-mfa", "workspace-equivalent"] as const)(
      "admits a satisfied %s requirement",
      (method) => {
        expect(
          refusal(() =>
            assertWorkforceAuthorization(
              context({
                assurance: { required: true, satisfied: true, method }
              }),
              itemIdentity
            )
          )
        ).toBeUndefined();
      }
    );

    it("refuses an unsatisfied requirement with the structured step-up code", () => {
      expect(
        refusal(() =>
          assertWorkforceAuthorization(
            context({
              assurance: {
                required: true,
                satisfied: false,
                method: "carbon-mfa"
              }
            }),
            itemIdentity
          )
        )
      ).toEqual({
        status: 403,
        data: { code: "step_up_required", method: "carbon-mfa" }
      });
    });

    it("reports a missing capability before asking for step-up", () => {
      expect(
        refusal(() =>
          assertWorkforceAuthorization(
            context({
              capabilities: [],
              assurance: {
                required: true,
                satisfied: false,
                method: "carbon-mfa"
              }
            }),
            itemIdentity
          )
        )
      ).toEqual(FORBIDDEN);
    });
  });
});
