// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Saturn fork (HQ plan 0006B): whether HQ's authz service manages Carbon's
// permissions, and where to change them.

export type AuthzManagement =
  | { managed: false; accessUrl: null }
  | { managed: true; accessUrl: string };
