// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { Trans } from "@lingui/react/macro";

export function InvoiceAttachmentStatus({ status }: { status: string }) {
  if (status !== "Pending" && status !== "Failed") return null;
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {status === "Failed" ? (
        <Trans>
          Invoice attachment copy needs retrying. The original document remains
          available in its review; automatic retry is scheduled.
        </Trans>
      ) : (
        <Trans>
          Copying the attachment to the invoice. The original document remains
          available in its review.
        </Trans>
      )}
    </p>
  );
}
