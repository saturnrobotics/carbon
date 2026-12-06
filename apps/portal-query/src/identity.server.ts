// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import {
  type IdentityBinding,
  verifyWorkforceRequest,
  type WorkforceIdentityStore
} from "@carbon/portal/identity.server";

type Options = Omit<
  Parameters<typeof verifyWorkforceRequest>[0],
  "request" | "operation"
>;

export async function handleIdentityRequest(
  request: Request,
  options: Options
): Promise<Response> {
  let resolved: IdentityBinding | null = null;
  const identityStore: WorkforceIdentityStore = {
    resolveHuman: async (identity) => {
      resolved = await options.identityStore.resolveHuman(identity);
      return resolved;
    }
  };
  try {
    const identity = await verifyWorkforceRequest({
      ...options,
      request,
      operation: "portal.identity",
      identityStore
    });
    if (!resolved) throw new Error("Missing identity");
    return Response.json(
      {
        identity,
        binding: {
          ...(resolved as IdentityBinding),
          capabilities: identity.principal.capabilities
        }
      },
      { headers: { "cache-control": "no-store" } }
    );
  } catch {
    return Response.json(
      { error: "unauthorized" },
      { status: 401, headers: { "cache-control": "no-store" } }
    );
  }
}
