// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import type { ManifestEntry } from "@carbon/api";
import { EPSILON, round } from "@carbon/database/precision";
import { parseDate } from "@internationalized/date";
import type {
  MissingReceiptIdentityField,
  PortalSourceEvent,
  ReceiptIdentityIncompleteReason,
  ReceiptIdentityProjection,
  ReceiptLineRead,
  TrackedEntityRead
} from "./types";

/** The manifest module every portal operation is generated under. */
export const PORTAL_MODULE = "portal";

/**
 * The one allowlist for the portal module: every operation it publishes,
 * mapped to the workforce capability a delegated caller must hold for it.
 *
 * The API gate (`routes/api+/v1+/lib/base.server.ts`) reads this map — an
 * operation absent from it is refused even for a workforce caller — and
 * `portal.gate.test.ts` pins that every `portal_*` operation in the
 * generated manifest appears here, so a new service function cannot ship
 * ungated. Pricing is the only read that discloses money and carries its own
 * capability; the identity reads keep excluding price and cost fields.
 */
export const PORTAL_OPERATIONS = {
  portal_resolveItems: "portal.read",
  portal_getItemIdentity: "portal.read",
  portal_getDocumentReferences: "portal.read",
  portal_getRecentReceipts: "portal.read",
  portal_getRecentReceiptItems: "portal.read",
  portal_getPurchaseStatus: "portal.read",
  portal_getItemSupplierPricing: "portal.read.pricing",
  portal_createProcurementDraft: "carbon.procurement.draft"
} as const satisfies Record<`${typeof PORTAL_MODULE}_${string}`, string>;

export type PortalOperation = keyof typeof PORTAL_OPERATIONS;
export type PortalCapability = (typeof PORTAL_OPERATIONS)[PortalOperation];

/** The capability an operation requires, or `undefined` when the module does not
 *  publish it. `hasOwn`, not `in`: `"toString" in PORTAL_OPERATIONS` is true. */
export function portalCapabilityFor(
  operation: string
): PortalCapability | undefined {
  return Object.hasOwn(PORTAL_OPERATIONS, operation)
    ? PORTAL_OPERATIONS[operation as PortalOperation]
    : undefined;
}

/**
 * Whether a manifest operation belongs to this module. Decided by module rather
 * than by the allowlist, so a service function that exists but is not yet listed
 * is hidden from every non-workforce surface instead of disclosed until someone
 * lists it — the gate and the disclosure filters both fail closed.
 */
export function isPortalOperation(
  operation: Pick<ManifestEntry, "module">
): boolean {
  return operation.module === PORTAL_MODULE;
}

/** A value the NUMERIC columns can hold exactly at internal scale. */
export function isStoredPrecision(value: number): boolean {
  return Number.isFinite(value) && Math.abs(round(value) - value) <= EPSILON;
}

/** The same identity the portal outbox dedupes on (`outboxDedupeKey`). */
export function portalEventDedupeKey(event: PortalSourceEvent): string {
  return [
    event.source,
    event.entityType,
    event.entityId,
    event.sourceVersion,
    event.eventType
  ].join(":");
}

/**
 * The attribute a receipt writes onto every lot and serial it creates. It is
 * the canonical link from a tracked entity back to the line that received it —
 * `update_receipt_line_batch_tracking` writes it, `post-receipt` reads it to
 * stamp `itemLedger.trackedEntityId`, and the ERP's own receipt, quality and
 * RMA reads join on it.
 */
const RECEIPT_LINE = "Receipt Line";
/** Which unit of a serial-tracked line an entity is, zero-based. */
const RECEIPT_LINE_INDEX = "Receipt Line Index";
/**
 * A batch split CLONES the parent's attributes onto the child, so a split
 * descendant names the same receipt line as the lot the receipt created. Only
 * the entity the receipt itself created is receipt provenance; its descendants
 * are later movements of that lot.
 */
const SPLIT_PARENT = "Split From Entity ID";

function attributesOf(entity: TrackedEntityRead): Record<string, unknown> {
  return entity.attributes && typeof entity.attributes === "object"
    ? (entity.attributes as Record<string, unknown>)
    : {};
}

function text(
  attributes: Record<string, unknown>,
  name: string
): string | undefined {
  const value = attributes[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function formatQuantity(value: number): string {
  return String(round(value));
}

/** Entities a receipt created, keyed by line, in a stable order. */
function receiptEntitiesByLine(
  trackedEntities: TrackedEntityRead[]
): Map<string, TrackedEntityRead[]> {
  const byLine = new Map<string, TrackedEntityRead[]>();
  const indexOf = new Map<string, number>();
  for (const entity of trackedEntities) {
    const attributes = attributesOf(entity);
    if (attributes[SPLIT_PARENT] !== undefined) continue;
    const lineId = text(attributes, RECEIPT_LINE);
    if (!lineId) continue;
    const index = attributes[RECEIPT_LINE_INDEX];
    if (typeof index === "number" && Number.isFinite(index))
      indexOf.set(entity.id, index);
    byLine.set(lineId, [...(byLine.get(lineId) ?? []), entity]);
  }
  // A serial line's units are the entity order the receipt screen assigned;
  // an unindexed entity sorts last so the indexed ones keep their positions.
  for (const entities of byLine.values())
    entities.sort(
      (left, right) =>
        (indexOf.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
          (indexOf.get(right.id) ?? Number.MAX_SAFE_INTEGER) ||
        left.id.localeCompare(right.id)
    );
  return byLine;
}

/**
 * Pure projection used by the bounded reader and its regression tests.
 *
 * The receipt LINE is the record of what was received: `receivedQuantity` is
 * the number `post-receipt` books, and the tracked entities carry the lot and
 * serial identities. Neither answer needs the inventory ledger, which is
 * derived from both and, for a purchase receipt, is not keyed on the line at
 * all.
 *
 * `reversedQuantity` is therefore always zero here: the only writer of a
 * reversing `Purchase Receipt` ledger row is the void path, and it flips the
 * receipt to `Voided` in the same transaction — so a reversed receipt is one
 * the caller's `Posted` filter has already excluded, not a row with a
 * reversal on it. The field stays in the projection because the resolver
 * compares the pair.
 */
export function summarizeReceiptIdentities(
  lines: ReceiptLineRead[],
  trackedEntities: TrackedEntityRead[]
): {
  items: ReceiptIdentityProjection[];
  incompleteReasons: ReceiptIdentityIncompleteReason[];
} {
  const incompleteReasons = new Set<ReceiptIdentityIncompleteReason>();
  const entitiesByLine = receiptEntitiesByLine(trackedEntities);

  const items = lines.flatMap((line): ReceiptIdentityProjection[] => {
    // A posted line that received nothing is a complete answer of zero, not a
    // gap in what can be read — it is simply not evidence that anything landed.
    if (!Number.isFinite(line.receivedQuantity) || line.receivedQuantity <= 0)
      return [];

    let receivedAt: string;
    try {
      if (!line.receipt.postingDate) throw new Error("Missing posting date");
      receivedAt = `${parseDate(line.receipt.postingDate).toString()}T00:00:00Z`;
    } catch {
      incompleteReasons.add("invalid-posting-date");
      return [];
    }

    const project = (
      quantity: number,
      entity?: TrackedEntityRead
    ): ReceiptIdentityProjection => {
      const attributes = entity ? attributesOf(entity) : {};
      const serial = line.requiresSerialTracking
        ? (text(attributes, "Serial") ?? entity?.readableId ?? undefined)
        : undefined;
      const lot = line.requiresBatchTracking
        ? (text(attributes, "Lot") ?? entity?.readableId ?? undefined)
        : undefined;
      const variant = text(attributes, "Variant");
      const missingIdentityFields: MissingReceiptIdentityField[] = [
        "manufacturer",
        ...(!line.item.mpn ? (["mpn"] as const) : []),
        ...(line.requiresSerialTracking && !serial
          ? (["serial"] as const)
          : []),
        ...(line.requiresBatchTracking && !lot ? (["lot"] as const) : [])
      ];
      if (missingIdentityFields.length > 0)
        incompleteReasons.add("missing-identity");
      return {
        id: line.receipt.id,
        itemId: line.itemId,
        revision: line.item.revision ?? "",
        manufacturer: "",
        mpn: line.item.mpn ?? "",
        receivedAt,
        quantity: formatQuantity(quantity),
        reversedQuantity: "0",
        posted: true,
        voided: false,
        ...(serial ? { serial } : {}),
        ...(lot ? { lot } : {}),
        ...(variant ? { variant } : {}),
        ...(missingIdentityFields.length > 0 ? { missingIdentityFields } : {})
      };
    };

    const entities = entitiesByLine.get(line.id) ?? [];

    if (line.requiresSerialTracking) {
      // One unit per serial, the way the receipt books them. Units the receipt
      // never got a serial for stay one row without one, so a partly
      // serialised line cannot resolve as if every unit were identified.
      const unidentified = round(line.receivedQuantity - entities.length);
      return [
        ...entities.map((entity) => project(1, entity)),
        ...(unidentified > 0 ? [project(unidentified)] : [])
      ];
    }

    if (line.requiresBatchTracking) {
      // A batch line carries exactly one lot: the tracking function upserts a
      // single entity per line under an advisory lock. More than one lot means
      // the received quantity cannot be attributed, so say so rather than
      // guessing which lot it landed in.
      const lots = new Map(
        entities.map((entity) => [entity.readableId ?? entity.id, entity])
      );
      if (lots.size > 1) {
        incompleteReasons.add("ambiguous-lot");
        return [];
      }
      return [project(line.receivedQuantity, [...lots.values()][0])];
    }

    return [project(line.receivedQuantity)];
  });

  return { items, incompleteReasons: [...incompleteReasons] };
}
