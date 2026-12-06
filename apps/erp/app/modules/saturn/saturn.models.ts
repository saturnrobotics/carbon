// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Saturn fork: Carbon's permissions are managed by HQ's authz service (HQ plan
// 0006B). While they are, Carbon's own permission screens are read-only and
// point to HQ; the database lock (migration *_saturn-authz-projection.sql) is
// what refuses the writes to userPermission, employeeType and
// employeeTypePermission.

import type { AuthzManagement } from "./types";

export const authzNotManaged: AuthzManagement = {
  managed: false,
  accessUrl: null
};
