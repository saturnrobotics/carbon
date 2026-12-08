// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { respond } from "@carbon/api/carbon.server";
import { notFound } from "@carbon/auth";
import { authorize } from "@carbon/auth/auth.server";
import { getPermissionsManagement } from "@carbon/auth/saturn/authz.server";
import { actionsGained, isAdminType, moduleId } from "@carbon/database/access";
import { requireFeature } from "@carbon/ee/plan.server";
import { validator } from "@carbon/form";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { refuseWhileAuthzManaged } from "~/modules/saturn/saturn.service";
import AuthzManagedPermissions from "~/modules/saturn/ui/AuthzManagedPermissions";
import { EmployeeTypeForm } from "~/modules/users/ui";
import { employeeTypeValidator } from "~/modules/users/users.models";
import { path } from "~/utils/path";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { client, companyId, api } = await authorize(request, {
    "users.employeeTypes": "View"
  });

  await requireFeature({
    request,
    client,
    companyId,
    redirectTo: path.to.employeeAccounts,
    feature: "PERMISSIONS"
  });

  const { employeeTypeId } = params;
  if (!employeeTypeId) throw notFound("employeeTypeId not found");

  const [employeeType, grants, authz] = await Promise.all([
    api.users.getEmployeeType({ employeeTypeId }),
    api.users.getAccessGrants({
      subjectType: "role",
      subjectId: employeeTypeId
    }),
    getPermissionsManagement()
  ]);

  const rows = grants.data ?? [];
  return {
    employeeType: employeeType?.data,
    isAdmin: employeeType?.data
      ? isAdminType(employeeType.data, companyId)
      : false,
    grants: rows,
    convertedGrowth: rows.flatMap((row) => {
      const gained = actionsGained(row.level, row.convertedFrom);
      const id = row.page ?? moduleId(row.module);
      return id && gained.length > 0 ? [{ id, gained }] : [];
    }),
    authz
  };
}

export async function action(args: ActionFunctionArgs) {
  // Saturn fork (HQ plan 0006B): access is HQ's while it manages permissions.
  await refuseWhileAuthzManaged(args.request, path.to.employeeTypes, {
    "users.employeeTypes": "Edit"
  });
  const input = await validator(employeeTypeValidator).request(args);
  if ("invalid" in input) return input.invalid;
  const { id, name, grants } = input.data;
  if (!id) throw notFound("id not found");
  const { api } = await authorize(args.request);
  const result = await api.users.updateEmployeeType({ id, name, grants });
  return respond(args.request, result).redirect(path.to.employeeTypes, {
    message: "Updated employee type",
    onError: path.to.employeeType(id)
  });
}

export default function EditEmployeeTypesRoute() {
  const { employeeType, isAdmin, grants, convertedGrowth, authz } =
    useLoaderData<typeof loader>();
  if (authz.managed) {
    return (
      <AuthzManagedPermissions
        title={employeeType?.name}
        accessUrl={authz.accessUrl}
        grants={grants}
        admin={isAdmin}
      />
    );
  }

  const initialValues = {
    id: employeeType?.id ?? "",
    name: employeeType?.name ?? "",
    grants
  };

  return (
    <EmployeeTypeForm
      key={initialValues.id}
      initialValues={initialValues}
      isAdmin={isAdmin}
      convertedGrowth={convertedGrowth}
    />
  );
}
