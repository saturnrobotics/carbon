// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { redis } from "@carbon/kv";
import { getJobDatabaseClient } from "../../../db";
import { runAuthzProjection } from "../../../saturn-authz/projection";
import { inngest } from "../../client";

/**
 * Saturn fork: re-applies the whole authorization projection every minute (a
 * no-op for rows that already match), so this run is also the reconcile: a
 * person whose identity is linked after a grant is picked up within a minute.
 * Only counts and the epoch enter Inngest's run history.
 */
export const saturnAuthzProjectionFunction = inngest.createFunction(
  { id: "saturn-authz-projection", retries: 0, concurrency: 1 },
  { cron: "* * * * *" },
  async ({ step }) =>
    step.run("apply-projection", () =>
      runAuthzProjection(getJobDatabaseClient(), redis)
    )
);
