// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import {
  Button,
  Modal,
  ModalBody,
  ModalClose,
  ModalContent,
  ModalHeader,
  ModalOverlay
} from "@carbon/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect } from "react";
import { Link, useFetcher } from "react-router";
import { PdfExtractor } from "~/components/Form/PdfExtractor";
import { path } from "~/utils/path";

export type MapExtractedInvoiceLinesModalProps = {
  invoiceId: string;
  supplierId: string | undefined;
  open?: boolean;
  onClose: () => void;
};

/**
 * Extracted lines are mapped in the invoice document review, where the
 * supplier, item classes, pack sizes and totals are confirmed against the
 * original: this modal points there instead of mapping lines itself.
 */
export default function MapExtractedInvoiceLinesModal({
  invoiceId,
  open = true,
  onClose
}: MapExtractedInvoiceLinesModalProps) {
  return (
    <Modal open={open} onOpenChange={(value) => !value && onClose()}>
      <ModalOverlay />
      <ModalContent>
        <ReviewInvoiceDocumentBody invoiceId={invoiceId} />
      </ModalContent>
    </Modal>
  );
}

function ReviewInvoiceDocumentBody({ invoiceId }: { invoiceId: string }) {
  const { t } = useLingui();
  const fetcher = useFetcher<{ intakeId: string | null }>();
  useEffect(() => {
    if (fetcher.state === "idle" && !fetcher.data)
      fetcher.load(`/api/purchase-invoice/${invoiceId}/map-lines`);
  }, [fetcher, invoiceId]);
  return (
    <>
      <ModalHeader>
        <Trans>Review invoice document</Trans>
        <ModalClose />
      </ModalHeader>
      <ModalBody className="space-y-4">
        <p>
          <Trans>
            Review the original invoice to select the correct supplier and item
            classes, confirm pack sizes and totals, and map each existing line
            explicitly.
          </Trans>
        </p>
        {fetcher.data?.intakeId && (
          <Button asChild>
            <Link to={path.to.invoiceDocument(fetcher.data.intakeId)}>
              <Trans>Open document review</Trans>
            </Link>
          </Button>
        )}
        <PdfExtractor
          documentType="purchaseInvoice"
          sourceDocument="Purchase Invoice"
          sourceDocumentId={invoiceId}
          label={t`Invoice`}
        />
      </ModalBody>
    </>
  );
}
