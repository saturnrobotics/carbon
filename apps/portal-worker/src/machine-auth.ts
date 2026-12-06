// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

/**
 * Machine admission moved to `@carbon/portal/machine-identity.server` so the
 * Carbon source-changes receiver verifies the same registration shape with the
 * same rules. This module keeps the worker's import path stable.
 */
export {
  type MachineCallerConfiguration,
  type MachineCapability,
  type MachinePrincipal,
  parseMachineCallerConfiguration,
  verifyMachineRequest
} from "@carbon/portal/machine-identity.server";
