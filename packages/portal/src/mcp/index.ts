// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

export { isMcpEnabled, MCP_ENABLED_VARIABLE } from "./deployment";
export {
  MCP_PROTOCOL_VERSION,
  MCP_REQUEST_LIMIT_BYTES,
  MCP_TOOLS,
  type McpToolDefinition,
  type McpToolKind,
  mcpToolByName,
  reviewedReadCapabilities,
  unreviewedCapabilities
} from "./surface";
export {
  createMcpHandler,
  type McpHandlerOptions,
  type McpRouteTable,
  mountedTools
} from "./transport";
