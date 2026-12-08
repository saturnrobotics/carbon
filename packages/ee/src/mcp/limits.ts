// SPDX-License-Identifier: LicenseRef-Carbon-Commercial
// Carbon Enterprise file, licensed only under the Carbon Commercial License
// (packages/ee/LICENSE). Not AGPL. Running, modifying, or copying it beyond those terms requires a commercial license.

import type {
  McpServerOptions,
  WebStandardStreamableHTTPServerTransportOptions
} from "@modelcontextprotocol/server";

/**
 * Request limits for /api/mcp (GHSA-46jr-4wx8-v453, GHSA-f897-62hf-6gxq).
 * The SDK defaults are a 4 MiB body and no element limit. The route
 * authenticates before the body is read, so these bound what an authenticated
 * caller can make the server parse.
 *
 * - Body: 1 MiB. A call_tool request is JSON written by a model, usually a few
 *   KB; no tool takes file content.
 * - Elements: 10,000 array elements plus object members per tools/call
 *   `arguments`, the advisory's suggested ceiling.
 */
export const MCP_MAX_REQUEST_BODY_BYTES = 1024 * 1024;
export const MCP_MAX_TOOL_INPUT_ELEMENTS = 10_000;

export const MCP_TRANSPORT_LIMITS = {
  maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES
} satisfies WebStandardStreamableHTTPServerTransportOptions;

export const MCP_SERVER_LIMITS = {
  maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS
} satisfies McpServerOptions;

/**
 * True when `value` holds more than `max` array elements plus object members,
 * counted the way the SDK counts for `maxToolInputElements`. call_tool uses it
 * on `arguments` sent as a JSON string: the SDK counts that string as one
 * value, so the parsed result needs its own check.
 */
export function exceedsToolInputElements(
  value: unknown,
  max: number = MCP_MAX_TOOL_INPUT_ELEMENTS
): boolean {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object") continue;
    const children = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) {
      if (++count > max) return true;
      if (child !== null && typeof child === "object") stack.push(child);
    }
  }
  return false;
}
