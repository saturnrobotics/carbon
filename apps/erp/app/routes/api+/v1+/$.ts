// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Carbon API v1 — the HTTP transport for the service layer.
//
//   POST /api/v1/{module}/{operation}
//
// Every operation is a POST. The splat forwards the request to the oRPC OpenAPIHandler
// after resolving the API key into context. No CORS: keys must not live in browsers.

import { nameRequestSpan } from "@carbon/logger/span";
import type { ActionFunctionArgs } from "react-router";
import { resolveApiContext } from "./lib/authenticate.server";

const PREFIX = "/api/v1";

export async function action({ request }: ActionFunctionArgs) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  // Throws a 401/403/429 Response on auth failure, which propagates as the response.
<<<<<<< HEAD
  const path = new URL(request.url).pathname
    .slice(`${PREFIX}/`.length)
    .split("/");
  if (path.length !== 2 || path.some((part) => !part)) {
    return Response.json({ error: "Operation not found" }, { status: 404 });
  }
  const operation = `${path[0]}_${path[1]}`;
  const context = await resolveApiContext(request, operation);
||||||| 28b2473390
  const context = await resolveApiKeyContext(request);
=======
  const context = await resolveApiContext(request);
>>>>>>> 3796432e25e18c8ac401bcf6501bd7aa653295d0

  // Loaded per request rather than at module scope (Node caches it after the
  // first): the handler builds the router over the whole operation catalog
  // (tool-metadata.json, ~20 MB), and the dev server evaluates every route
  // module up front.
  const { openApiHandler } = await import("./lib/handler.server");

  const { matched, response } = await openApiHandler.handle(request, {
    prefix: PREFIX,
    context
  });

  if (matched && response) {
    // The route pattern is `/api/v1/*`; a matched path names a real operation.
    nameRequestSpan(`POST ${new URL(request.url).pathname}`);
    return response;
  }
  return Response.json({ error: "Operation not found" }, { status: 404 });
}

export function loader() {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: { Allow: "POST, OPTIONS" }
  });
}
