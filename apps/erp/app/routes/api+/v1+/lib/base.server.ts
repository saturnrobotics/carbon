// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// oRPC context + middleware shared by the HTTP transport and the MCP/agent bridges.

import type { ManifestEntry, ToolPermission } from "@carbon/api";
import type { RequestOrigin } from "@carbon/api/service-fn.server";
import type { Database } from "@carbon/database";
import type { ExpandedClaims } from "@carbon/database/access";
import type { PrincipalAssurance } from "@carbon/portal/identity.server";
import { STEP_UP_REQUIRED_CODE } from "@carbon/portal/step-up";
import { ORPCError, os } from "@orpc/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  isPortalOperation,
  portalCapabilityFor
} from "~/modules/portal/portal.utils";

/**
 * The identity every Carbon API call runs as. Built once per request (from an API
 * key on HTTP, or from the resolved MCP/agent auth) and injected as oRPC context;
 * `runServiceFn` builds the service context from it.
 */
export interface AuthedContext {
  client: SupabaseClient<Database>;
  userId: string;
  companyId: string;
  companyGroupId: string;
  /** How the caller authenticated. Every kind is checked by the service
   *  function's own gate (`runServiceFn` builds an entry context): RLS alone
   *  does not bound a caller, because a service function may write through the
   *  direct connection, which bypasses it. `"session"` is an in-process caller
   *  acting as a user (the workflow engine acting as the workflow's owner) —
   *  not "oauth" because that names a wire protocol. `"workforce"` is a
   *  delegated caller (`resolveApiContext`) acting as the verified user. */
  authKind: "api-key" | "oauth" | "session" | "workforce";
  /** The key's grants, or for a user (OAuth, a workflow's owner) the user's
   *  own, as `authorize` expands them (`<page>` → action → company ids). */
  permissions: ExpandedClaims;
  /** The user's role in the company, as their entry point resolved it; `null`
   *  for an API key. */
  role: "employee" | null;
  /** Where the request came from, read from its headers when it was
   *  authenticated (`apiKeyContext`, `oauthContext`). A workflow passes
   *  `NO_ORIGIN`. */
  origin: RequestOrigin;
  /** Set for `"workforce"` only: what the caller registry and the verified
   *  principal allow. The user's fresh Carbon permissions are `permissions`. */
  workforce?: {
    allowedOperations: readonly string[];
    capabilities: readonly string[];
    policyVersion: string;
    /** Carbon's MFA verdict for the delegated actor (`authorizeWorkforceRequest`). */
    assurance: PrincipalAssurance;
  };
}

export const base = os.$context<AuthedContext>();

/**
 * Whether an operation's gate names a Carbon page. `module` is null both for a
 * gate any member of the company passes and for one over pages of several
 * modules (`oneOf`, `allOf`) — a widened read, such as the purchase status
 * that inventory and invoicing pages also read.
 */
function gatesOnAPage(permission: ToolPermission): boolean {
  return (
    permission.module !== null ||
    (permission.oneOf?.pages.length ?? 0) > 0 ||
    (permission.allOf?.length ?? 0) > 0
  );
}

/**
 * A delegated workforce caller may run an operation only when the caller
 * registry names it and the principal holds the capability the portal module
 * assigns to it (`PORTAL_OPERATIONS` — the one allowlist). An operation the
 * module does not list has no capability and is refused, and so is one whose
 * gate names no page: membership alone never admits a delegated caller. The
 * user's fresh Carbon permissions are checked by the service function's own
 * gate, which reads `context.permissions`.
 */
export function assertWorkforceAuthorization(
  context: AuthedContext,
  meta: ManifestEntry
): void {
  const workforce = context.workforce;
  const capability = portalCapabilityFor(meta.name);
  if (
    !workforce ||
    !capability ||
    !workforce.allowedOperations.includes(meta.name) ||
    !workforce.capabilities.includes(capability) ||
    !gatesOnAPage(meta.permission)
  ) {
    throw new ORPCError("FORBIDDEN", {
      message: "Workforce caller is not authorized for this operation"
    });
  }
  // Checked last so the step-up message is shown only when MFA is the one
  // thing missing. The structured `data.code` is what the portal services
  // and the portal recognise; API callers see the same 403 JSON envelope.
  const { assurance } = workforce;
  if (assurance.required && !assurance.satisfied) {
    throw new ORPCError("FORBIDDEN", {
      message:
        "This request requires a Carbon sign-in with two-factor authentication",
      data: { code: STEP_UP_REQUIRED_CODE, method: assurance.method }
    });
  }
}

/**
 * Saturn fork: the per-operation gate for portal operations, used by every
 * procedure (`buildProcedure`). They exist only for delegated workforce
 * callers. Every other kind — API key, OAuth connector, in-process session —
 * gets NOT_FOUND rather than FORBIDDEN, so to them the surface is invisible,
 * not merely closed; the same rule keeps those operations out of MCP discovery
 * and the public OpenAPI document (`isDisclosedOperation` in
 * operations.server.ts). A workforce caller reaches only portal operations.
 */
export const gate = (meta: ManifestEntry) =>
  base.middleware(async ({ context, next }) => {
    if (isPortalOperation(meta) && context.authKind !== "workforce") {
      throw new ORPCError("NOT_FOUND");
    }
    if (context.authKind === "workforce") {
      assertWorkforceAuthorization(context, meta);
    }
    return next();
  });
