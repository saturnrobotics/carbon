// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { respond } from "@carbon/api/carbon.server";
import { error } from "@carbon/auth";
import { authorize } from "@carbon/auth/auth.server";
import { getCarbonServiceRole } from "@carbon/auth/client.server";
import { rejectCrossSiteNavigation } from "@carbon/auth/middleware/security.server";
import { flash } from "@carbon/auth/session.server";
import { validator } from "@carbon/form";
import { redirect } from "@carbon/utils/redirect";
import { msg } from "@lingui/core/macro";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { NewRecordPage } from "~/components/NewRecordPage";
import { useCompanyToday, useUrlParams, useUser } from "~/hooks";
import { purchaseInvoiceValidator } from "~/modules/invoicing/invoicing.models";
import { createPurchaseInvoiceFromPurchaseOrder } from "~/modules/invoicing/invoicing.service";
import { PurchaseInvoiceForm } from "~/modules/invoicing/ui";
import { getDatabaseClient } from "~/services/database.server";
import { setCustomFields } from "~/utils/form";
import type { Handle } from "~/utils/handle";
import { newRecordMeta } from "~/utils/meta";
import { path, requestReferrer } from "~/utils/path";

export const meta = newRecordMeta("Purchase Invoice");

export const handle: Handle = {
  breadcrumb: msg`Purchasing`,
  to: path.to.purchasing
};

export async function loader({ request }: LoaderFunctionArgs) {
  // Writes on GET: a link on another site must not trigger it.
  rejectCrossSiteNavigation(request);
  // we don't use the client here -- if they have this permission, we'll upgrade to a service role if needed
  const { companyId, userId } = await authorize(request, {
    "invoicing.purchaseInvoices": "Create"
  });

  const url = new URL(request.url);
  const sourceDocument = url.searchParams.get("sourceDocument") ?? undefined;
  const sourceDocumentId = url.searchParams.get("sourceDocumentId") ?? "";

  let result: Awaited<
    ReturnType<typeof createPurchaseInvoiceFromPurchaseOrder>
  >;

  switch (sourceDocument) {
    case "Purchase Order":
      if (!sourceDocumentId) throw new Error("Missing sourceDocumentId");
      result = await createPurchaseInvoiceFromPurchaseOrder(
        getCarbonServiceRole(),
        getDatabaseClient(),
        sourceDocumentId,
        companyId,
        userId
      );

      if (result.error || !result?.data) {
        throw redirect(
          requestReferrer(request) ?? path.to.purchaseOrders,
          await flash(
            request,
            error(result.error, "Failed to create purchase invoice")
          )
        );
      }

      throw redirect(path.to.purchaseInvoice(result.data?.id!));

    default:
      return null;
  }
}

export async function action(args: ActionFunctionArgs) {
  const input = await validator(purchaseInvoiceValidator).request(args);
  if ("invalid" in input) return input.invalid;
  const formData = input.formData ?? new FormData();
  // Extracted lines are reviewed in Invoice Documents, never created from an
  // unreviewed extraction posted with the native form.
  const oldExtraction = String(formData.get("extractedLineItems") ?? "").trim();
  if (
    (oldExtraction && oldExtraction !== "[]") ||
    formData.get("extractedStoragePath")
  ) {
    throw redirect(
      path.to.invoiceDocuments,
      await flash(
        args.request,
        error(
          null,
          "Upload the receipt in Invoice Documents to review its supplier, item classes, units and totals before creating an invoice"
        )
      )
    );
  }
  const { api } = await authorize(args.request);
  const result = await api.invoicing.createPurchaseInvoice({
    ...input.data,
    customFields: setCustomFields(formData)
  });
  if (!result.data) {
    return respond(args.request, result).redirect(path.to.invoicingPurchasing);
  }
  throw redirect(path.to.purchaseInvoice(result.data.id));
}

export default function PurchaseInvoiceNewRoute() {
  const [params] = useUrlParams();
  const supplierId = params.get("supplierId");
  const { defaults } = useUser();

  const companyToday = useCompanyToday();
  const initialValues = {
    id: undefined,
    invoiceId: undefined,
    supplierId: supplierId ?? "",
    locationId: defaults?.locationId ?? "",
    dateIssued: companyToday
  };

  return (
    <NewRecordPage>
      <PurchaseInvoiceForm initialValues={initialValues} />
    </NewRecordPage>
  );
}
