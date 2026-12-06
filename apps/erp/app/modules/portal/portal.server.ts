// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { defineServiceFn } from "@carbon/api/service-fn.server";
import { run, unwrap } from "@carbon/api/service-tools.server";
import {
  getDocumentReferencesValidator,
  getItemIdentityValidator,
  getItemSupplierPricingValidator,
  getPurchaseStatusValidator,
  getRecentReceiptItemsValidator,
  getRecentReceiptsValidator,
  procurementDraftCommandValidator,
  resolveItemsValidator
} from "./portal.models";
import * as service from "./portal.service";

// The portal module's operations. Each is served only to a delegated workforce
// caller holding the capability `PORTAL_OPERATIONS` (`portal.utils.ts`) names
// for it; the gates below are the Carbon permission that caller must also hold.

/**
 * Find items by number, name or manufacturer part number
 *
 * @remarks Active items only, at most 50. An identity projection: no price
 * or cost field.
 * @mcp read
 */
export const resolveItems = defineServiceFn({
  input: resolveItemsValidator,
  permission: { "parts.parts": "View" },
  async run(ctx, input) {
    return unwrap(
      ctx,
      await service.resolveItems(
        ctx.asCaller.supabase,
        ctx.company.id,
        input.search,
        input.limit
      )
    );
  }
});

/**
 * Get an item's identity and revision
 *
 * @remarks An identity projection: no price or cost field.
 * @mcp
 */
export const getItemIdentity = defineServiceFn({
  input: getItemIdentityValidator,
  permission: { "parts.parts": "View" },
  async run(ctx, input) {
    return unwrap(
      ctx,
      await service.getItemIdentity(
        ctx.asCaller.supabase,
        input.itemId,
        ctx.company.id
      )
    );
  }
});

/**
 * List an item's document references
 *
 * @remarks Storage object keys only; no URL is minted.
 * @mcp
 */
export const getDocumentReferences = defineServiceFn({
  input: getDocumentReferencesValidator,
  permission: { "parts.parts": "View" },
  async run(ctx, input) {
    return unwrap(
      ctx,
      await service.getDocumentReferences(
        ctx.asCaller.supabase,
        input.itemId,
        ctx.company.id
      )
    );
  }
});

/**
 * List recent posted receipts
 *
 * @remarks Draft and voided receipts are left out.
 * @mcp
 */
export const getRecentReceipts = defineServiceFn({
  input: getRecentReceiptsValidator,
  permission: { "inventory.receipts": "View" },
  async run(ctx, input) {
    return unwrap(
      ctx,
      await service.getRecentReceipts(
        ctx.asCaller.supabase,
        ctx.company.id,
        input.limit
      )
    );
  }
});

/**
 * List the item identities recent posted receipts received
 *
 * @remarks Quantity, revision, lot and serial per received line, bounded. A
 * truncated or incomplete answer says so in `status` and `incompleteReason`.
 * @mcp
 */
export const getRecentReceiptItems = defineServiceFn({
  input: getRecentReceiptItemsValidator,
  permission: { "inventory.receipts": "View" },
  async run(ctx, input) {
    return unwrap(
      ctx,
      await service.getRecentReceiptItems(
        ctx.asCaller.supabase,
        ctx.company.id,
        input.itemIds,
        input.limit
      )
    );
  }
});

/**
 * Get a purchase order's status
 *
 * @remarks A status projection: no financial field.
 * @mcp
 */
export const getPurchaseStatus = defineServiceFn({
  input: getPurchaseStatusValidator,
  permission: { "purchasing.purchaseOrders": "View" },
  async run(ctx, input) {
    return unwrap(
      ctx,
      await service.getPurchaseStatus(
        ctx.asCaller.supabase,
        input.purchaseOrderId,
        ctx.company.id
      )
    );
  }
});

/**
 * Get an item's active supplier unit prices
 *
 * @remarks The only portal read that discloses money, with its own
 * capability. A supplier the caller cannot see reports no currency.
 * @mcp
 */
export const getItemSupplierPricing = defineServiceFn({
  input: getItemSupplierPricingValidator,
  permission: { "purchasing.suppliers": "View" },
  async run(ctx, input) {
    return unwrap(
      ctx,
      await service.getItemSupplierPricing(
        ctx.asCaller.supabase,
        input.itemId,
        ctx.company.id,
        input.supplierId
      )
    );
  }
});

/**
 * Create a Draft purchase order from a procurement proposal
 *
 * @remarks Now, or at `executeAt` when it is in the future. The payload hash
 * must match the payload. Actor and company come from the caller, never the
 * input, and the actor's Create on Purchase Orders is checked again when the
 * draft is written. Submission, approval and supplier communication stay
 * separate operations.
 * @mcp
 */
export const createProcurementDraft = defineServiceFn({
  input: procurementDraftCommandValidator,
  permission: { "purchasing.purchaseOrders": "Create" },
  async run(ctx, input) {
    return run(ctx, "create-procurement-draft", () =>
      service.scheduleProcurementDraftCommand(
        ctx.asSystem.pg,
        {
          actorId: ctx.auditUserId,
          companyId: ctx.company.id,
          companyGroupId: ctx.company.groupId
        },
        input
      )
    );
  }
});
