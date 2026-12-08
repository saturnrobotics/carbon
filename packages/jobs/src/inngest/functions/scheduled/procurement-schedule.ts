// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { z } from "zod";
import { getJobDatabaseClient } from "../../../db";
import {
  dueProcurementSchedules,
  executeProcurementSchedule
} from "../../../procurement-schedule/execute";
import { inngest } from "../../client";

const eventData = z.object({ scheduleId: z.string().min(1).max(256) });

export const procurementScheduleExecuteFunction = inngest.createFunction(
  {
    id: "portal-procurement-schedule-execute",
    retries: 3,
    concurrency: { limit: 1, key: "event.data.scheduleId" },
    idempotency: "event.data.scheduleId"
  },
  { event: "portal/procurement.schedule.execute" },
  async ({ event, step }) => {
    const { scheduleId } = eventData.parse(event.data);
    return await step.run("execute-scheduled-procurement-draft", () =>
      executeProcurementSchedule(getJobDatabaseClient(), scheduleId)
    );
  }
);

/** Durable backstop for a process crash between schedule persistence and event send. */
export const procurementScheduleSweepFunction = inngest.createFunction(
  { id: "portal-procurement-schedule-sweep", retries: 2 },
  { cron: "* * * * *" },
  async ({ step }) => {
    const ids = await step.run("list-due-procurement-schedules", () =>
      dueProcurementSchedules(getJobDatabaseClient())
    );
    if (ids.length === 0) return { dispatched: 0 };
    await step.sendEvent(
      "dispatch-due-procurement-schedules",
      ids.map((scheduleId) => ({
        name: "portal/procurement.schedule.execute" as const,
        data: { scheduleId }
      }))
    );
    return { dispatched: ids.length };
  }
);
