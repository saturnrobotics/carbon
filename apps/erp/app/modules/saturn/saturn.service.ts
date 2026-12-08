// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Saturn fork (HQ plan 0006B B7): the ERP's side of the HQ permission lock.
// Each upstream write it touches calls one of these, so the behaviour lives here.
import { authorize } from "@carbon/auth/auth.server";
import {
  type AuthzProjectionStatus,
  getPermissionsManagement,
  managedInHqMessage,
  permissionsManagementFrom
} from "@carbon/auth/saturn/authz.server";
import type { Gate } from "@carbon/database/access";
import type { Kysely, KyselyDatabase } from "@carbon/database/client";
import { getLogger } from "@carbon/logger";
import { redirect } from "@carbon/utils/redirect";
import { sql } from "kysely";
import { authzNotManaged } from "./saturn.models";
import type { AuthzManagement } from "./types";

const logger = getLogger("erp", "saturn-authz");

/**
 * Whether HQ manages Carbon's permissions, and where to change them, read on
 * the caller's connection. A failed read answers "not managed": the flow then
 * runs as upstream does, and the database lock still refuses its write.
 */
export async function getAuthzManagement(
  db: Kysely<KyselyDatabase>
): Promise<AuthzManagement> {
  try {
    const { rows } =
      await sql<AuthzProjectionStatus>`SELECT enabled, access_url FROM carbon_private.authz_projection_status()`.execute(
        db
      );
    return permissionsManagementFrom(rows[0]);
  } catch (e) {
    logger.error("Failed to read whether HQ manages permissions", {
      error: e
    });
    return authzNotManaged;
  }
}

/**
 * The company's system employee type, created with no grants if missing. While
 * HQ manages permissions the lock refuses every other employeeType write, but
 * employee."employeeTypeId" is NOT NULL, so membership still needs a type
 * (migration *_saturn-authz-membership-only.sql). Pass a transaction to join it.
 */
export async function ensureSystemEmployeeType(
  db: Kysely<KyselyDatabase>,
  companyId: string,
  systemType: "Admin" | "Console Operator"
): Promise<string> {
  const { rows } = await sql<{
    id: string | null;
  }>`SELECT carbon_private.authz_ensure_system_employee_type(${companyId}, ${systemType}) AS id`.execute(
    db
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`Failed to ensure the ${systemType} employee type`);
  return id;
}

/**
 * Ends a permission-editing action while HQ manages permissions, for a caller
 * who holds `gate` (anyone else gets upstream's refusal, not HQ's link). The
 * action's write would change access HQ is meant to own.
 */
export async function refuseWhileAuthzManaged(
  request: Request,
  redirectTo: string,
  gate: Gate
) {
  await authorize(request, gate);
  const authz = await getPermissionsManagement();
  if (!authz.managed) return;
  // Loaded on use: the session stack does not belong in the module graph of
  // the services that import this file.
  const { flash } = await import("@carbon/auth/session.server");
  throw redirect(
    redirectTo,
    await flash(request, {
      success: false,
      message: managedInHqMessage(authz.accessUrl)
    })
  );
}

/**
 * Console mode while HQ manages permissions. Enabling it needs the company's
 * "Console Operator" employee type; upstream's provisioning would insert it,
 * which the lock refuses. Creating it here first, with no grants, means
 * provisioning finds it and only writes its grants. Reads nothing when
 * disabling.
 */
export async function prepareConsoleMode(
  db: Kysely<KyselyDatabase>,
  companyId: string,
  enabled: boolean
): Promise<AuthzManagement> {
  if (!enabled) return authzNotManaged;
  const authz = await getAuthzManagement(db);
  if (authz.managed) {
    await ensureSystemEmployeeType(db, companyId, "Console Operator");
  }
  return authz;
}
