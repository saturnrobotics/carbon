// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// ─── Receipt identity reads ───

export type ReceiptLineRead = {
  id: string;
  itemId: string;
  receivedQuantity: number;
  requiresBatchTracking: boolean;
  requiresSerialTracking: boolean;
  receipt: {
    id: string;
    postingDate: string | null;
    status: string;
  };
  item: { revision: string | null; mpn: string | null };
};

export type TrackedEntityRead = {
  id: string;
  readableId: string | null;
  attributes: unknown;
};

export type MissingReceiptIdentityField =
  | "manufacturer"
  | "mpn"
  | "serial"
  | "lot";

export type ReceiptIdentityProjection = {
  id: string;
  itemId: string;
  revision: string;
  manufacturer: string;
  mpn: string;
  receivedAt: string;
  quantity: string;
  reversedQuantity: string;
  posted: true;
  voided: false;
  serial?: string;
  lot?: string;
  variant?: string;
  missingIdentityFields?: MissingReceiptIdentityField[];
};

export type ReceiptIdentityIncompleteReason =
  | "invalid-posting-date"
  | "missing-identity"
  | "ambiguous-lot";

// ─── Source outbox ───

export type PortalSourceEntityType =
  | "receipt"
  | "receiptLine"
  | "item"
  | "purchaseOrder";
export type PortalSourceEventType = "upsert" | "delete" | "acl-change";

export type PortalSourceEvent = {
  source: "carbon";
  entityType: PortalSourceEntityType;
  entityId: string;
  sourceVersion: string;
  eventType: PortalSourceEventType;
};

export type ClaimedPortalEvent = PortalSourceEvent & {
  id: string;
  companyId: string;
  /** References only (for example a line's `receiptId`); never a body. */
  payload: unknown;
  attempts: number;
  leaseExpiresAt: string;
};

// ─── Procurement draft command ───

export type ProcurementCommandContext = {
  companyId: string;
  companyGroupId: string;
  actorId: string;
};

export type ProcurementCommandResult =
  | { purchaseOrderId: string; replayed: boolean }
  | {
      scheduleId: string;
      status: string;
      executeAt: string;
      purchaseOrderId?: string;
      replayed: boolean;
    };
