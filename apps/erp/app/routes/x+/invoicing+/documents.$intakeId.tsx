// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { authorize } from "@carbon/auth/auth.server";
import { isMercuryAttachmentPath } from "@carbon/database/mercury";
import { getInvoiceApprovedSourceHashes } from "@carbon/jobs";
import { isInvoiceSourcePath } from "@carbon/jobs/invoice-intake";
import { getLogger } from "@carbon/logger";
import { useRevalidator } from "@carbon/query";
import { msg } from "@lingui/core/macro";
import { useEffect } from "react";
import type { LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { getInvoiceIntakeReview } from "~/modules/invoicing/intake/invoice-intake.server";
import { InvoiceDocumentReview } from "~/modules/invoicing/ui/InvoiceDocuments/InvoiceDocumentReview";
import { getDatabaseClient } from "~/services/database.server";
import type { Handle } from "~/utils/handle";

const logger = getLogger("erp", "invoice-document");

export const handle: Handle = {
  breadcrumb: msg`Review document`,
  module: "invoicing"
};
export async function loader({ request, params }: LoaderFunctionArgs) {
  const actor = await authorize(request, {
    "invoicing.purchaseInvoices": "View"
  });
  if (!params.intakeId)
    throw new Response("Document not found", { status: 404 });
  const result = await getInvoiceIntakeReview(
    getDatabaseClient(),
    actor,
    params.intakeId
  );
  const approvedHashes = ["Approved", "Linked"].includes(result.intake.status)
    ? getInvoiceApprovedSourceHashes(result.intake.approvalSnapshot)
    : null;
  // A preview that cannot be signed leaves the review usable: the page says
  // the document is attached but its preview is unavailable, and offers a
  // refresh.
  const signedUrl = async (sourceId: string, storagePath: string) => {
    const { data, error } = await actor.client.storage
      .from("private")
      .createSignedUrl(storagePath, 600);
    if (error) {
      logger.warning("Failed to sign an invoice source preview", {
        intakeId: result.intake.id,
        sourceId,
        error
      });
      return null;
    }
    return data.signedUrl;
  };
  const signedSources = await Promise.all(
    result.sources
      .filter(
        (source) =>
          (approvedHashes === null
            ? result.eligibleSourceIds.includes(source.id)
            : ["mercury", "upload"].includes(source.kind) &&
              source.sha256 &&
              approvedHashes.includes(source.sha256)) &&
          source.storagePath &&
          source.sha256
      )
      .map(async (source) => {
        const url =
          source.storageBucket === "private" &&
          source.storagePath &&
          (isInvoiceSourcePath(actor.companyId, source.storagePath) ||
            isMercuryAttachmentPath(actor.companyId, source.storagePath))
            ? await signedUrl(source.id, source.storagePath)
            : null;
        return {
          id: source.id,
          sha256: source.sha256,
          storagePath: source.storagePath,
          fileName: source.fileName,
          mediaType: source.mediaType,
          archived: !result.eligibleSourceIds.includes(source.id),
          url
        };
      })
  );
  return { ...result, signedSources };
}
export default function InvoiceDocumentRoute() {
  const result = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();
  useEffect(() => {
    if (
      !["Queued", "Processing"].includes(result.intake.status) &&
      !result.readinessPending
    )
      return;
    const timer = setInterval(() => {
      if (revalidator.state === "idle") void revalidator.revalidate();
    }, 5000);
    return () => clearInterval(timer);
  }, [result.intake.status, result.readinessPending, revalidator]);
  return <InvoiceDocumentReview key={result.intake.id} data={result} />;
}
