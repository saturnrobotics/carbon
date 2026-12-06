import { verifySupabaseJwt } from "./jwt.ts";

type DispatcherOptions = {
  jwtSecret: string;
  allowedOrigins: string[];
  dispatch: (functionName: string, request: Request) => Promise<Response>;
  nowSeconds?: () => number;
};

export function createDispatcher(options: DispatcherOptions) {
  if (!options.jwtSecret) throw new Error("JWT_SECRET is required");
  const allowedOrigins = new Set(options.allowedOrigins);

  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("Origin");
    const corsHeaders = new Headers({ Vary: "Origin" });
    if (origin && allowedOrigins.has(origin)) {
      corsHeaders.set("Access-Control-Allow-Origin", origin);
      corsHeaders.set(
        "Access-Control-Allow-Headers",
        "authorization, x-client-info, apikey, content-type, carbon-key, x-company-id, x-user-id"
      );
      corsHeaders.set(
        "Access-Control-Allow-Methods",
        "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"
      );
    }

    const failure = (status: number, message: string) => {
      const headers = new Headers(corsHeaders);
      headers.set("Content-Type", "application/json");
      headers.set("Cache-Control", "no-store");
      return new Response(JSON.stringify({ message }), { status, headers });
    };

    if (origin && !allowedOrigins.has(origin)) {
      return failure(403, "Origin is not allowed");
    }

    // Kong strips /functions/v1/ before forwarding to the dispatcher.
    const functionName = new URL(request.url).pathname.split("/")[1];
    if (!functionName || !/^[a-z][a-z0-9-]*$/.test(functionName)) {
      return failure(404, "Function not found");
    }

    // Preflight never creates or executes a user worker.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Every function requires a verified JWT, and the published anon key is
    // not a caller: Postgres no longer calls functions, and the one remaining
    // function (embedding) serves signed-in users and the service role.
    const claims = await verifySupabaseJwt(
      request.headers.get("Authorization"),
      options.jwtSecret,
      options.nowSeconds?.() ?? Math.floor(Date.now() / 1000)
    );
    if (!claims) return failure(401, "A valid authorization token is required");
    if (claims.role === "anon") {
      return failure(403, "Authentication is required");
    }

    try {
      const result = await options.dispatch(functionName, request);
      const headers = new Headers(result.headers);
      headers.delete("Access-Control-Allow-Origin");
      for (const [key, value] of corsHeaders) headers.set(key, value);
      return new Response(result.body, {
        status: result.status,
        statusText: result.statusText,
        headers
      });
    } catch {
      // Do not return worker paths, secrets, SQL errors or stack traces.
      return failure(500, "Function execution failed");
    }
  };
}
