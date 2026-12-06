// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { calendarDateSchema, timestampSchema } from "@carbon/portal";
import { procurementCommandPayloadHash } from "@carbon/portal/commands/procurement";
import { parseDate } from "@internationalized/date";
import { z } from "zod";
import { isStoredPrecision } from "./portal.utils";

export const portalItemSearch = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[\p{L}\p{N} ._/-]+$/u);
export const portalPageLimit = z.number().int().min(1).max(50);
export const portalIdentifier = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9._/-]+$/);

export const resolveItemsValidator = z
  .object({
    search: portalItemSearch,
    limit: portalPageLimit.optional()
  })
  .strict();

export const getRecentReceiptsValidator = z
  .object({
    limit: portalPageLimit.optional()
  })
  .strict();

export const getRecentReceiptItemsValidator = z
  .object({
    itemIds: z.array(portalIdentifier).min(1).max(50).optional(),
    limit: portalPageLimit.optional()
  })
  .strict();

export const getItemIdentityValidator = z
  .object({ itemId: portalIdentifier })
  .strict();
export const getDocumentReferencesValidator = z
  .object({
    itemId: portalIdentifier
  })
  .strict();
export const getItemSupplierPricingValidator = z
  .object({
    itemId: portalIdentifier,
    supplierId: portalIdentifier.optional()
  })
  .strict();
export const getPurchaseStatusValidator = z
  .object({
    purchaseOrderId: portalIdentifier
  })
  .strict();

// ─── Procurement draft (the Draft-PO transaction's input) ───

/**
 * The version of the procurement-draft payload contract below. It is written on
 * every command receipt and on every scheduled command, so a deferred command
 * authored under an older contract is refused at execution rather than being
 * rebuilt under rules its author never saw. Bump it whenever the meaning of a
 * field in `procurementDraftInputValidator` changes.
 */
export const PROCUREMENT_DRAFT_PAYLOAD_VERSION = 1;

function isCalendarDate(value: string): boolean {
  try {
    parseDate(value);
    return true;
  } catch {
    return false;
  }
}

const procurementIdentifier = z.string().trim().min(1).max(256);
const procurementCalendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isCalendarDate, "Expected a valid ISO calendar date");
const storedDecimal = z
  .number()
  .finite()
  .refine(isStoredPrecision, "Expected at most five decimal places");

export const procurementDraftLineValidator = z
  .object({
    /** Stable Carbon item number (`item.readableId`). */
    itemId: procurementIdentifier,
    /** Exact immutable item revision (`item.id`). */
    itemRevisionId: procurementIdentifier,
    quantity: storedDecimal.refine(
      (value) => value > 0,
      "Expected a positive quantity"
    ),
    /** Proposal assertions, compared to Carbon authority and never persisted as such. */
    purchaseUnitOfMeasureCode: z.string().trim().min(1).max(32),
    inventoryUnitOfMeasureCode: z.string().trim().min(1).max(32),
    conversionFactor: storedDecimal.refine(
      (value) => value > 0,
      "Expected a positive conversion factor"
    ),
    supplierUnitPrice: storedDecimal
      .refine((value) => value >= 0, "Expected a non-negative price")
      .optional()
  })
  .strict();

export const procurementDraftInputValidator = z
  .object({
    idempotencyKey: procurementIdentifier,
    payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
    supplierId: procurementIdentifier,
    receivingLocationId: procurementIdentifier,
    /** The draft's order date; defaults to today on the company calendar. */
    orderDate: procurementCalendarDate.optional(),
    /** Requested receiving date, distinct from the order date. */
    requestedArrivalDate: procurementCalendarDate.optional(),
    lines: z.array(procurementDraftLineValidator).min(1).max(100)
  })
  .strict()
  .refine(
    (input) =>
      !input.orderDate ||
      !input.requestedArrivalDate ||
      input.requestedArrivalDate >= input.orderDate,
    {
      path: ["requestedArrivalDate"],
      message: "Requested arrival cannot precede the order date"
    }
  );

export type ProcurementDraftInput = z.infer<
  typeof procurementDraftInputValidator
>;

// ─── Procurement draft command (the wire shape) ───

const opaqueId = z.string().trim().min(1).max(256);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
// Decimals stay strings on the wire: what is hashed, stored for a scheduled run
// and replayed later must be byte-identical, and a float would not be.
const decimal = z
  .string()
  .regex(
    /^(?:0|[1-9]\d{0,27})(?:\.\d{1,5})?$/,
    "Expected a decimal with at most 5 places"
  );
const positiveDecimal = decimal.refine(
  (value) => Number(value) > 0,
  "Expected a positive decimal"
);

/** The scheduled-command payload version this receiver can execute: the draft
 * contract's own, so the receipt, the schedule row and the validator can never
 * claim different versions of the same payload. */
export const PROCUREMENT_COMMAND_VERSION = PROCUREMENT_DRAFT_PAYLOAD_VERSION;
export const PROCUREMENT_COMMAND_ACTION = "carbon.procurement.draft";

/** The only wire shape accepted by the Carbon command endpoint. Actor, company,
 * authorization and auditing are deliberately absent and server-stamped. */
export const procurementDraftCommandValidator = z
  .object({
    idempotencyKey: opaqueId,
    payloadHash: sha256,
    supplierId: opaqueId,
    receivingLocationId: opaqueId,
    requestedArrivalDate: calendarDateSchema.optional(),
    proposedOrderByDate: calendarDateSchema.optional(),
    executeAt: timestampSchema.optional(),
    lines: z
      .array(
        z
          .object({
            itemId: opaqueId,
            itemRevisionId: opaqueId,
            quantity: positiveDecimal,
            purchaseUnitOfMeasureCode: z.string().trim().min(1).max(32),
            inventoryUnitOfMeasureCode: z.string().trim().min(1).max(32),
            conversionFactor: positiveDecimal,
            supplierUnitPrice: decimal.optional()
          })
          .strict()
      )
      .min(1)
      .max(100)
  })
  .strict()
  .refine(
    (command) =>
      !command.requestedArrivalDate ||
      !command.proposedOrderByDate ||
      command.requestedArrivalDate >= command.proposedOrderByDate,
    {
      path: ["requestedArrivalDate"],
      message: "Requested arrival cannot precede the proposed order date"
    }
  )
  // The hash binds the idempotency key to this exact business content. It is
  // recomputed here, so a stored or forwarded command whose payload drifted
  // from its hash is refused rather than executed.
  .refine(
    (command) =>
      procurementCommandPayloadHash({
        supplierId: command.supplierId,
        receivingLocationId: command.receivingLocationId,
        requestedArrivalDate: command.requestedArrivalDate,
        proposedOrderByDate: command.proposedOrderByDate,
        lines: command.lines
      }) === command.payloadHash,
    {
      path: ["payloadHash"],
      message: "Payload hash does not match the payload"
    }
  );

export type ProcurementDraftCommand = z.infer<
  typeof procurementDraftCommandValidator
>;
