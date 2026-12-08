// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { forwardCommandProposal } from "../services/command-proposal-gateway.server";

export function action({ request }: { request: Request }) {
  const queryUrl = process.env.PORTAL_QUERY_URL;
  const queryAudience = process.env.PORTAL_QUERY_AUDIENCE;
  const companyId = process.env.PORTAL_COMPANY_ID;
  if (!queryUrl || !queryAudience || !companyId)
    return Response.json(
      { error: "command_proposal_not_configured" },
      { status: 503 }
    );
  return forwardCommandProposal(request, {
    queryUrl,
    queryAudience,
    companyId
  });
}
