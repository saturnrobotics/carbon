// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { respond } from "@carbon/api/carbon.server";
import { authorize } from "@carbon/auth/auth.server";
<<<<<<< HEAD
import { getPermissionsManagement } from "@carbon/auth/saturn/authz.server";
||||||| 28b2473390
=======
import type { StoredGrant } from "@carbon/database/access-write";
>>>>>>> 3796432e25e18c8ac401bcf6501bd7aa653295d0
import { requireFeature } from "@carbon/ee/plan.server";
import { validator } from "@carbon/form";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { refuseWhileAuthzManaged } from "~/modules/saturn/saturn.service";
import AuthzManagedPermissions from "~/modules/saturn/ui/AuthzManagedPermissions";
import { EmployeeTypeForm } from "~/modules/users/ui";
import { employeeTypeValidator } from "~/modules/users/users.models";
import { path } from "~/utils/path";

export async function loader({ request }: LoaderFunctionArgs) {
  // Edit, as `createEmployeeType` asks: the grants are written without RLS.
  const { client, companyId } = await authorize(request, {
    "users.employeeTypes": "Edit"
  });
  await requireFeature({
    request,
    client,
    companyId,
    redirectTo: path.to.employeeAccounts,
    feature: "PERMISSIONS"
  });
  return { authz: await getPermissionsManagement() };
}

export async function action(args: ActionFunctionArgs) {
  // Saturn fork (HQ plan 0006B): access is HQ's while it manages permissions.
  await refuseWhileAuthzManaged(args.request, path.to.employeeTypes, {
    "users.employeeTypes": "Edit"
  });
  const input = await validator(employeeTypeValidator).request(args);
  if ("invalid" in input) return input.invalid;
  const { name, grants } = input.data;
  const { api } = await authorize(args.request);
  const result = await api.users.createEmployeeType({ name, grants });
  return respond(args.request, result).redirect(path.to.employeeTypes, {
    message: "Employee type created",
    onError: path.to.newEmployeeType
  });
}

// Every MES screen, as every role had before MES screens could be hidden.
const NEW_ROLE_GRANTS: StoredGrant[] = [
  { module: "Mes", page: null, level: "View" }
];

export default function NewEmployeeTypesRoute() {
<<<<<<< HEAD
  const { authz } = useLoaderData<typeof loader>();
  if (authz.managed) {
    return <AuthzManagedPermissions accessUrl={authz.accessUrl} />;
  }
  return <EmployeeTypeForm initialValues={{ name: "", grants: [] }} />;
||||||| 28b2473390
  return <EmployeeTypeForm initialValues={{ name: "", grants: [] }} />;
=======
  return (
    <EmployeeTypeForm initialValues={{ name: "", grants: NEW_ROLE_GRANTS }} />
  );
>>>>>>> 3796432e25e18c8ac401bcf6501bd7aa653295d0
}
