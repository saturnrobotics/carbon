// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { Inngest } from "inngest";

/** Separate application: worker deployments never register Carbon's ERP function list. */
export const portalInngest = new Inngest({ id: "portal-worker" });
