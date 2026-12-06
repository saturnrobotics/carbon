// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import type { Database } from "@carbon/database";
import type { KyselyDatabase } from "@carbon/database/client";
import { applyRate, EPSILON } from "@carbon/database/precision";
import {
  type CurrencyRate,
  convertUnitPrice,
  supplierPartCurrency
} from "@carbon/database/supplier-part-price";
import { storage } from "@carbon/files";
import {
  CARBON_ENTITY_TYPES,
  type CarbonEntityType,
  projectCarbonItem,
  projectCarbonPurchaseOrder,
  projectCarbonReceipt
} from "@carbon/portal/sources/carbon.server";
import type { SourceChange } from "@carbon/portal/sources/contract";
import { datetime } from "@carbon/utils/datetime";
import { isUniqueViolation } from "@carbon/utils/errors";
import { searchFilter } from "@carbon/utils/supabase";
import { now, parseAbsolute } from "@internationalized/date";
import type { SupabaseClient } from "@supabase/supabase-js";
import { type Kysely, type Selectable, sql } from "kysely";
import { z } from "zod";
import {
  PROCUREMENT_COMMAND_ACTION,
  PROCUREMENT_COMMAND_VERSION,
  PROCUREMENT_DRAFT_PAYLOAD_VERSION,
  type ProcurementDraftCommand,
  type ProcurementDraftInput,
  portalIdentifier,
  portalItemSearch,
  portalPageLimit,
  procurementDraftCommandValidator,
  procurementDraftInputValidator
} from "./portal.models";
import { isStoredPrecision, summarizeReceiptIdentities } from "./portal.utils";
import type {
  ClaimedPortalEvent,
  PortalSourceEntityType,
  PortalSourceEventType,
  ProcurementCommandContext,
  ProcurementCommandResult,
  ReceiptLineRead,
  TrackedEntityRead
} from "./types";

type Db = Kysely<KyselyDatabase>;

// ─── Employee reads ───
//
// Each runs as the caller (row-level security applies) and scopes by
// `companyId` itself. The service functions in `portal.server.ts` gate them.

const ITEM_IDENTITY_FIELDS =
  "id,readableId,readableIdWithRevision,name,description,type,revision,revisionStatus,mpn,unitOfMeasureCode,active,updatedAt" as const;
const RECEIPT_FIELDS =
  "id,receiptId,postingDate,sourceDocument,sourceDocumentId,sourceDocumentReadableId,status,supplierId,locationId,updatedAt" as const;
const PURCHASE_STATUS_FIELDS =
  "id,purchaseOrderId,revisionId,status,orderDate,supplierId,supplierReference,closedAt,updatedAt" as const;

/** Resolve a small, safe item projection; cost and price fields are excluded. */
export async function resolveItems(
  client: SupabaseClient<Database>,
  companyId: string,
  search: string,
  limit = 20
) {
  const term = portalItemSearch.parse(search);
  const boundedLimit = portalPageLimit.parse(limit);
  return await client
    .from("item")
    .select(ITEM_IDENTITY_FIELDS)
    .eq("companyId", companyId)
    .eq("active", true)
    .or(searchFilter(["readableId", "name", "mpn"], term))
    .order("readableId", { ascending: true })
    .limit(boundedLimit);
}

/** Return one company-scoped item identity and revision projection. */
export async function getItemIdentity(
  client: SupabaseClient<Database>,
  itemId: string,
  companyId: string
) {
  return await client
    .from("item")
    .select(ITEM_IDENTITY_FIELDS)
    .eq("companyId", companyId)
    .eq("id", portalIdentifier.parse(itemId))
    .maybeSingle();
}

/** List recent posted receipts only; draft and void receiving is excluded. */
export async function getRecentReceipts(
  client: SupabaseClient<Database>,
  companyId: string,
  limit = 20
) {
  return await client
    .from("receipt")
    .select(RECEIPT_FIELDS)
    .eq("companyId", companyId)
    .eq("status", "Posted")
    .not("postingDate", "is", null)
    .order("postingDate", { ascending: false })
    .limit(portalPageLimit.parse(limit));
}

/**
 * Return bounded, posted receipt line identities.
 *
 * Two batched reads over a bounded candidate set; no row triggers a query. The
 * inventory ledger is deliberately NOT one of them. `post-receipt` writes its
 * `itemLedger` rows in the same transaction as the `status: "Posted"` flip, so
 * the posted status this read already filters on IS the posting evidence — and
 * a purchase receipt's ledger rows carry no `documentLineId` at all (only
 * material issuing sets that column), so keying on the line found nothing for a
 * genuinely posted receipt. Both facts the ledger would have supplied are on
 * the line itself: `receivedQuantity` is the number the ledger is derived from,
 * and the lot or serial is the tracked entity that names this receipt line —
 * the same join `post-receipt` uses to stamp `itemLedger.trackedEntityId`.
 */
export async function getRecentReceiptItems(
  client: SupabaseClient<Database>,
  companyId: string,
  itemIds?: string[],
  limit = 20
) {
  const boundedLimit = portalPageLimit.parse(limit);
  const validatedItemIds = itemIds
    ? z.array(portalIdentifier).min(1).max(50).parse(itemIds)
    : undefined;
  let linesQuery = client
    .from("receiptLine")
    .select(
      "id,itemId,receivedQuantity,requiresBatchTracking,requiresSerialTracking,receipt!inner(id,postingDate,status),item!inner(revision,mpn)"
    )
    .eq("companyId", companyId)
    .eq("receipt.companyId", companyId)
    .eq("receipt.status", "Posted")
    .not("receipt.postingDate", "is", null)
    .order("createdAt", { ascending: false })
    .limit(boundedLimit + 1);
  if (validatedItemIds) linesQuery = linesQuery.in("itemId", validatedItemIds);
  const linesResult = await linesQuery;
  if (linesResult.error) return { data: null, error: linesResult.error };
  const truncatedLines = (linesResult.data?.length ?? 0) > boundedLimit;
  const lines = (linesResult.data ?? []).slice(
    0,
    boundedLimit
  ) as ReceiptLineRead[];
  if (lines.length === 0) {
    return {
      data: { items: [], status: "complete" as const },
      error: null
    };
  }

  const lineIds = lines.map((line) => line.id);
  const trackedResult = await client
    .from("trackedEntity")
    .select("id,readableId,attributes")
    .eq("companyId", companyId)
    .in("attributes ->> Receipt Line", lineIds)
    .limit(101);
  if (trackedResult.error) return { data: null, error: trackedResult.error };
  const truncatedTracking = (trackedResult.data?.length ?? 0) > 100;
  const summary = summarizeReceiptIdentities(
    lines,
    (trackedResult.data ?? []).slice(0, 100) as TrackedEntityRead[]
  );
  const truncated =
    truncatedLines || truncatedTracking || summary.items.length > 100;
  const partial = truncated || summary.incompleteReasons.length > 0;
  return {
    data: {
      items: summary.items.slice(0, 100),
      status: partial ? ("partial" as const) : ("complete" as const),
      ...(partial
        ? {
            incompleteReason: [
              ...(truncated ? ["bounded-result-truncated"] : []),
              ...summary.incompleteReasons
            ].join(",")
          }
        : {})
    },
    error: null
  };
}

/**
 * List item document object references without minting public URLs. Part files
 * live in the company's own bucket, under the same `<companyId>/parts/<itemId>`
 * prefix the item pages use (`getItemFiles`); the list is the first 50 by name.
 */
export async function getDocumentReferences(
  client: SupabaseClient<Database>,
  itemId: string,
  companyId: string
) {
  const prefix = `${companyId}/parts/${portalIdentifier.parse(itemId)}`;
  const result = await storage(client).company(companyId).list(prefix);
  return {
    data:
      result.data?.slice(0, 50).map((file) => ({
        name: file.name,
        objectKey: `${prefix}/${file.name}`,
        updatedAt: file.updated_at
      })) ?? null,
    error: result.error
  };
}

/**
 * Return the active supplier unit prices for one item. This is the only
 * portal read that discloses money: it is a separate operation with its own
 * capability (`portal.read.pricing`) and gates on purchasing view, so the
 * identity reads can keep excluding every price and cost field. Reads run under
 * the caller's own RLS. A supplier part's price is as quoted: per its purchase
 * unit, in its own `currencyCode`, where NULL means the company's base currency
 * (20261009181437_supplier-part-currency.sql); the company read that resolves
 * that runs only when some row needs it, and a company the caller may not see
 * reports no currency.
 */
export async function getItemSupplierPricing(
  client: SupabaseClient<Database>,
  itemId: string,
  companyId: string,
  supplierId?: string
) {
  let partsQuery = client
    .from("supplierPart")
    .select(
      "supplierId,supplierUnitPrice,currencyCode,supplierUnitOfMeasureCode,updatedAt"
    )
    .eq("companyId", companyId)
    .eq("itemId", portalIdentifier.parse(itemId))
    .eq("active", true)
    .order("updatedAt", { ascending: false, nullsFirst: false })
    .limit(50);
  if (supplierId) {
    partsQuery = partsQuery.eq(
      "supplierId",
      portalIdentifier.parse(supplierId)
    );
  }
  const parts = await partsQuery;
  if (parts.error) return { data: null, error: parts.error };
  const rows = parts.data ?? [];
  const company = rows.some((row) => row.currencyCode === null)
    ? await client
        .from("company")
        .select("baseCurrencyCode")
        .eq("id", companyId)
        .maybeSingle()
    : { data: null, error: null };
  if (company.error) return { data: null, error: company.error };
  const baseCurrencyCode = company.data?.baseCurrencyCode ?? null;
  return {
    data: rows.map((row) => ({
      supplierId: row.supplierId,
      supplierUnitPrice: row.supplierUnitPrice,
      currencyCode: row.currencyCode ?? baseCurrencyCode,
      unitOfMeasureCode: row.supplierUnitOfMeasureCode,
      updatedAt: row.updatedAt
    })),
    error: null
  };
}

/** Return one bounded purchase-order status projection; financial fields stay out. */
export async function getPurchaseStatus(
  client: SupabaseClient<Database>,
  purchaseOrderId: string,
  companyId: string
) {
  return await client
    .from("purchaseOrder")
    .select(PURCHASE_STATUS_FIELDS)
    .eq("companyId", companyId)
    .or(
      `id.eq.${portalIdentifier.parse(purchaseOrderId)},purchaseOrderId.eq.${portalIdentifier.parse(purchaseOrderId)}`
    )
    .maybeSingle();
}

// ─── Source outbox ───

/**
 * Consumer side of Carbon's portal source outbox
 * (`portalSourceOutbox`, migration `portal-source-outbox`).
 *
 * Rows are written only by the reviewed source-table triggers, in the same
 * transaction as the business change. These functions claim pending rows with a
 * lease and acknowledge them — the same semantics as the portal worker's
 * `packages/portal/src/indexing/outbox.server.ts`, so a Carbon event can be
 * carried into the portal outbox without translating its delivery state.
 *
 * Every function takes the database client (or an open transaction) from its
 * caller; nothing here constructs a pool.
 */

export const PORTAL_EVENT_LEASE_MINUTES = 5;
export const PORTAL_EVENT_CLAIM_LIMIT = 100;

/**
 * Lease up to `limit` pending events for one company to `workerId`.
 *
 * Deletions and ACL changes are claimed before upserts; within a class, the
 * longest-available event first. A row whose lease has expired is claimable
 * again — its previous holder can no longer acknowledge it. Rows another
 * transaction is claiming right now are skipped, never waited on.
 */
export async function claimPendingPortalEvents(
  db: Db,
  companyId: string,
  limit: number,
  lease: { workerId: string; leaseMinutes?: number }
): Promise<ClaimedPortalEvent[]> {
  const bounded = Math.min(
    Math.max(Math.trunc(limit), 1),
    PORTAL_EVENT_CLAIM_LIMIT
  );
  const minutes = lease.leaseMinutes ?? PORTAL_EVENT_LEASE_MINUTES;
  if (!lease.workerId) throw new Error("A portal worker id is required");

  // Tombstones and ACL changes before upserts; within a class, the longest
  // available first. The same key selects the rows and orders the result.
  const priority = sql`CASE WHEN "eventType" IN ('delete', 'acl-change') THEN 0 ELSE 1 END`;
  const claim = async (trx: Db) => {
    const claimed = await trx
      .with("claimable", (qb) =>
        qb
          .selectFrom("portalSourceOutbox")
          .select("id")
          .where("companyId", "=", companyId)
          .where("deliveredAt", "is", null)
          .where("availableAt", "<=", sql<string>`now()`)
          .where((eb) =>
            eb.or([
              eb("leaseExpiresAt", "is", null),
              eb("leaseExpiresAt", "<", sql<string>`now()`)
            ])
          )
          .orderBy(priority)
          .orderBy("availableAt")
          .orderBy("createdAt")
          .orderBy("id")
          .limit(bounded)
          .forUpdate()
          .skipLocked()
      )
      .updateTable("portalSourceOutbox")
      .set({
        leaseOwner: lease.workerId,
        claimedAt: sql`now()`,
        leaseExpiresAt: sql`now() + make_interval(mins => ${minutes})`,
        attempts: sql`"attempts" + 1`,
        updatedAt: sql`now()`
      })
      .where("companyId", "=", companyId)
      .where("id", "in", (eb) => eb.selectFrom("claimable").select("id"))
      .returning("id")
      .execute();
    if (claimed.length === 0) return [];
    // RETURNING has no order; read the leased rows back in claim order.
    return await trx
      .selectFrom("portalSourceOutbox")
      .select([
        "id",
        "companyId",
        "source",
        "entityType",
        "entityId",
        "sourceVersion",
        "eventType",
        "payload",
        "attempts",
        sql<string>`"leaseExpiresAt"::text`.as("leaseExpiresAt")
      ])
      .where("companyId", "=", companyId)
      .where(
        "id",
        "in",
        claimed.map((row) => row.id)
      )
      .orderBy(priority)
      .orderBy("availableAt")
      .orderBy("createdAt")
      .orderBy("id")
      .execute();
  };

  const rows = db.isTransaction
    ? await claim(db)
    : await db.transaction().execute(claim);
  return rows.map((row) => ({
    ...row,
    source: "carbon",
    entityType: row.entityType as PortalSourceEntityType,
    eventType: row.eventType as PortalSourceEventType
  }));
}

/**
 * Mark one leased event delivered. Call it only after the consumer's own
 * write has committed — or inside that transaction, so the two settle together.
 * A lease that expired or moved to another worker cannot acknowledge: the row
 * is (or will be) redelivered, and this throws rather than lying.
 */
export async function acknowledgePortalEvent(
  db: Db,
  ack: { companyId: string; eventId: string; workerId: string }
): Promise<void> {
  const result = await db
    .updateTable("portalSourceOutbox")
    .set({
      deliveredAt: sql`now()`,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: sql`now()`
    })
    .where("companyId", "=", ack.companyId)
    .where("id", "=", ack.eventId)
    .where("deliveredAt", "is", null)
    .where("leaseOwner", "=", ack.workerId)
    .where("leaseExpiresAt", ">", sql<string>`now()`)
    .executeTakeFirst();
  if (Number(result.numUpdatedRows) !== 1) {
    throw new Error(
      "portal outbox lease was lost before acknowledgement; the event will be redelivered"
    );
  }
}

// ─── Source changes ───

/**
 * The source-changes surface the portal worker pulls from Carbon.
 *
 * Nothing here is an employee operation: no service function wraps it, so it
 * is reachable only through the machine-authorized
 * `api/v1/portal/source-changes` route. Every reader is scoped by `companyId`
 * explicitly — the Kysely client sees no RLS — and every projection is the
 * same bounded identity/status shape the employee reads return, produced by
 * the shared projection functions so a worker never learns a field an
 * employee could not.
 *
 * `sourceChangesRequestValidator` is that route's input. It stays here rather
 * than in `portal.models.ts` because it is built from the portal package's
 * server-only entity list.
 */

const identifier = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9._/-]+$/);
const workerId = z.string().trim().min(1).max(128);
export const sourceChangesRequestValidator = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("claim"),
      sourceId: identifier,
      workerId,
      limit: z.number().int().min(1).max(PORTAL_EVENT_CLAIM_LIMIT)
    })
    .strict(),
  z
    .object({
      action: z.literal("acknowledge"),
      sourceId: identifier,
      workerId,
      eventIds: z.array(identifier).min(1).max(PORTAL_EVENT_CLAIM_LIMIT)
    })
    .strict(),
  z
    .object({
      action: z.literal("versions"),
      sourceId: identifier,
      entityType: z.enum(CARBON_ENTITY_TYPES),
      cursor: identifier.optional(),
      limit: z.number().int().min(1).max(100)
    })
    .strict(),
  z
    .object({
      action: z.literal("projections"),
      sourceId: identifier,
      entityType: z.enum(CARBON_ENTITY_TYPES),
      entityIds: z.array(identifier).min(1).max(100)
    })
    .strict()
]);
export type SourceChangesRequest = z.infer<
  typeof sourceChangesRequestValidator
>;

/**
 * The version a reader can see on the row itself, in the exact text form the
 * outbox trigger records (`portal-source-outbox` migration), so a sweep
 * comparing this against a stored projection revision compares like for like.
 */
const rowVersion = sql<string>`to_char(COALESCE("updatedAt","createdAt") AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const isoText = (column: string) =>
  sql<string | null>`${sql.ref(column)}::text`;

async function readItems(db: Db, companyId: string, ids: readonly string[]) {
  if (!ids.length) return [];
  return await db
    .selectFrom("item")
    .select([
      "id",
      "readableId",
      "readableIdWithRevision",
      "name",
      "description",
      "type",
      "revision",
      "revisionStatus",
      "mpn",
      "unitOfMeasureCode",
      "active",
      isoText("updatedAt").as("updatedAt"),
      rowVersion.as("sourceVersion")
    ])
    .where("companyId", "=", companyId)
    .where("id", "in", [...ids])
    .execute();
}

async function readReceipts(db: Db, companyId: string, ids: readonly string[]) {
  if (!ids.length) return [];
  return await db
    .selectFrom("receipt")
    .select([
      "id",
      "receiptId",
      isoText("postingDate").as("postingDate"),
      "status",
      "sourceDocument",
      "sourceDocumentId",
      "sourceDocumentReadableId",
      "supplierId",
      "locationId",
      isoText("updatedAt").as("updatedAt"),
      rowVersion.as("sourceVersion")
    ])
    .where("companyId", "=", companyId)
    .where("status", "=", "Posted")
    .where("postingDate", "is not", null)
    .where("id", "in", [...ids])
    .execute();
}

async function readPurchaseOrders(
  db: Db,
  companyId: string,
  ids: readonly string[]
) {
  if (!ids.length) return [];
  return await db
    .selectFrom("purchaseOrder")
    .select([
      "id",
      "purchaseOrderId",
      "revisionId",
      "status",
      isoText("orderDate").as("orderDate"),
      "supplierId",
      "supplierReference",
      isoText("closedAt").as("closedAt"),
      isoText("updatedAt").as("updatedAt"),
      rowVersion.as("sourceVersion")
    ])
    .where("companyId", "=", companyId)
    .where("id", "in", [...ids])
    .execute();
}

type Projected = NonNullable<SourceChange["entity"]>;

async function projectEntities(
  db: Db,
  companyId: string,
  entityType: CarbonEntityType,
  ids: readonly string[]
): Promise<Map<string, Projected>> {
  const unique = [...new Set(ids)];
  const out = new Map<string, Projected>();
  if (entityType === "item") {
    for (const row of await readItems(db, companyId, unique))
      out.set(
        row.id,
        projectCarbonItem(
          {
            ...row,
            type: row.type as string,
            revisionStatus: row.revisionStatus as string
          },
          row.sourceVersion
        )
      );
  } else if (entityType === "receipt") {
    for (const row of await readReceipts(db, companyId, unique))
      out.set(
        row.id,
        projectCarbonReceipt(
          {
            ...row,
            status: row.status as string,
            sourceDocument: row.sourceDocument as string | null
          },
          row.sourceVersion
        )
      );
  } else {
    for (const row of await readPurchaseOrders(db, companyId, unique))
      out.set(
        row.id,
        projectCarbonPurchaseOrder(
          {
            ...row,
            status: row.status as string,
            supplierReference: row.supplierReference ?? null
          },
          row.sourceVersion
        )
      );
  }
  return out;
}

function receiptIdOf(event: ClaimedPortalEvent): string | null {
  const payload = event.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null;
  const value = (payload as Record<string, unknown>).receiptId;
  return typeof value === "string" && value ? value : null;
}

/**
 * Lease up to `limit` outbox events and attach what Carbon shows for each
 * entity NOW. A line event lands on its receipt: the receipt projection is
 * re-read and the receipt is the change's target. An upsert whose row is no
 * longer visible (unposted, deleted) carries no entity and is a tombstone for
 * the consumer. Reads are batched per entity type; no event issues its own.
 */
export async function claimPortalSourceChanges(
  db: Db,
  input: { companyId: string; workerId: string; limit: number }
) {
  const observedAt = now("UTC").toAbsoluteString();
  const events = await claimPendingPortalEvents(
    db,
    input.companyId,
    input.limit,
    { workerId: input.workerId }
  );
  const wanted: Record<CarbonEntityType, string[]> = {
    item: [],
    receipt: [],
    purchaseOrder: []
  };
  const lineReceipts = new Map<string, string>();
  const unresolvedLines: string[] = [];
  for (const event of events) {
    if (event.eventType === "delete" && event.entityType !== "receiptLine")
      continue;
    if (event.entityType === "receiptLine") {
      const receiptId = receiptIdOf(event);
      if (receiptId) {
        lineReceipts.set(event.id, receiptId);
        wanted.receipt.push(receiptId);
      } else unresolvedLines.push(event.entityId);
      continue;
    }
    wanted[event.entityType].push(event.entityId);
  }
  if (unresolvedLines.length) {
    const lines = await db
      .selectFrom("receiptLine")
      .select(["id", "receiptId"])
      .where("companyId", "=", input.companyId)
      .where("id", "in", unresolvedLines)
      .execute();
    const byLine = new Map(lines.map((line) => [line.id, line.receiptId]));
    for (const event of events) {
      if (event.entityType !== "receiptLine" || lineReceipts.has(event.id))
        continue;
      const receiptId = byLine.get(event.entityId);
      if (receiptId) {
        lineReceipts.set(event.id, receiptId);
        wanted.receipt.push(receiptId);
      }
    }
  }
  const [items, receipts, purchaseOrders] = await Promise.all([
    projectEntities(db, input.companyId, "item", wanted.item),
    projectEntities(db, input.companyId, "receipt", wanted.receipt),
    projectEntities(db, input.companyId, "purchaseOrder", wanted.purchaseOrder)
  ]);
  const changes: SourceChange[] = events.map((event) => {
    const base = {
      id: event.id,
      entityType: event.entityType,
      entityId: event.entityId,
      sourceVersion: event.sourceVersion,
      eventType: event.eventType,
      observedAt
    };
    if (event.entityType === "receiptLine") {
      const receiptId = lineReceipts.get(event.id);
      if (!receiptId)
        // The line and its receipt are both gone; nothing is indexed under it.
        return { ...base, entity: null };
      return {
        ...base,
        target: { entityType: "receipt", entityId: receiptId },
        entity: receipts.get(receiptId) ?? null
      };
    }
    if (event.eventType === "delete") return { ...base, entity: null };
    const projection =
      event.entityType === "item"
        ? items.get(event.entityId)
        : event.entityType === "receipt"
          ? receipts.get(event.entityId)
          : purchaseOrders.get(event.entityId);
    return { ...base, entity: projection ?? null };
  });
  return {
    items: changes,
    observedAt,
    sourceRevision: `carbon:${input.companyId}:${observedAt}`,
    status: "complete" as const,
    ...(events[0] ? { leaseExpiresAt: leaseIso(events[0].leaseExpiresAt) } : {})
  };
}

function leaseIso(value: string): string {
  // Postgres `timestamptz::text` is `YYYY-MM-DD HH:MI:SS.US+00`; the contract
  // wants RFC 3339 with an offset.
  const match =
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})(?::?(\d{2}))?$/.exec(
      value
    );
  if (!match) return value;
  return `${match[1]}T${match[2]}${match[3]}:${match[4] ?? "00"}`;
}

/**
 * Mark leased events delivered in one statement. Only rows this worker still
 * holds a live lease on are acknowledged; the returned ids say which. A lost
 * lease is not an error here — the event is redelivered and the projection is
 * idempotent — but it is never reported as acknowledged either.
 */
export async function acknowledgePortalSourceChanges(
  db: Db,
  input: { companyId: string; workerId: string; eventIds: readonly string[] }
): Promise<{ acknowledged: string[] }> {
  if (!input.eventIds.length) return { acknowledged: [] };
  const rows = await db
    .updateTable("portalSourceOutbox")
    .set({
      deliveredAt: sql`now()`,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: sql`now()`
    })
    .where("companyId", "=", input.companyId)
    .where("id", "in", [...input.eventIds])
    .where("deliveredAt", "is", null)
    .where("leaseOwner", "=", input.workerId)
    .where("leaseExpiresAt", ">", sql<string>`now()`)
    .returning("id")
    .execute();
  return { acknowledged: rows.map((row) => row.id) };
}

/**
 * One keyset page of `(entityId, sourceVersion)` for one entity type, in byte
 * order (`COLLATE "C"`) so the consumer's range arithmetic matches regardless
 * of either database's locale. Lists only rows a reader can see — the same
 * visibility the projections and the outbox trigger apply.
 */
export async function listPortalSourceEntityVersions(
  db: Db,
  input: {
    companyId: string;
    entityType: CarbonEntityType;
    cursor?: string;
    limit: number;
  }
) {
  const limit = Math.min(Math.max(Math.trunc(input.limit), 1), 100);
  const observedAt = now("UTC").toAbsoluteString();
  const table =
    input.entityType === "item"
      ? sql.table("item")
      : input.entityType === "receipt"
        ? sql.table("receipt")
        : sql.table("purchaseOrder");
  const visibility =
    input.entityType === "receipt"
      ? sql`AND "status"='Posted' AND "postingDate" IS NOT NULL`
      : sql``;
  const after = input.cursor
    ? sql`AND "id" COLLATE "C" > ${input.cursor}`
    : sql``;
  const result = await sql<{ entityId: string; sourceVersion: string }>`
    SELECT "id" AS "entityId", ${rowVersion} AS "sourceVersion"
    FROM ${table}
    WHERE "companyId" = ${input.companyId} ${visibility} ${after}
    ORDER BY "id" COLLATE "C"
    LIMIT ${limit + 1}
  `.execute(db);
  const page = result.rows.slice(0, limit);
  const more = result.rows.length > limit;
  const last = page.at(-1);
  return {
    items: page,
    ...(more && last ? { nextCursor: last.entityId } : {}),
    observedAt,
    sourceRevision: `carbon:${input.companyId}:${input.entityType}:${observedAt}`,
    status: more ? ("partial" as const) : ("complete" as const),
    ...(more ? { incompleteReason: "more-rows-behind-cursor" } : {})
  };
}

/** Batched current projections for a reconciliation sweep's stale ids. */
export async function getPortalSourceEntityProjections(
  db: Db,
  input: {
    companyId: string;
    entityType: CarbonEntityType;
    entityIds: readonly string[];
  }
) {
  const observedAt = now("UTC").toAbsoluteString();
  const projected = await projectEntities(
    db,
    input.companyId,
    input.entityType,
    input.entityIds.slice(0, 100)
  );
  return {
    items: [...projected.values()],
    observedAt,
    sourceRevision: `carbon:${input.companyId}:${input.entityType}:${observedAt}`,
    status: "complete" as const
  };
}

/** The portal source row this feed serves must exist, be Carbon, and be active. */
export async function isActiveCarbonPortalSource(
  db: Db,
  companyId: string,
  sourceId: string
): Promise<boolean> {
  const result = await sql<{ id: string }>`
    SELECT id FROM portal.source
    WHERE "companyId" = ${companyId} AND id = ${sourceId} AND kind = 'carbon' AND status = 'active'
    LIMIT 1
  `.execute(db);
  return result.rows.length === 1;
}

// ─── Procurement draft ───
//
// The Draft purchase order a procurement command becomes. It lives with the
// portal command rather than in purchasing: its only caller is the command
// path below, and it is not a purchasing operation of its own.

export type ProcurementDraftContext = {
  companyId: string;
  companyGroupId: string;
  actorId: string;
  /** Whether the actor holds Create on Purchase Orders NOW, rechecked by every
   * entry point (API gate, scheduled execution) rather than trusted from a
   * proposal. */
  canCreatePurchasing: boolean;
};

type AuthoritativeProcurementLine = {
  itemId: string;
  description: string;
  itemType: "Part" | "Material" | "Tool" | "Service" | "Consumable" | "Fixture";
  supplierPartId: string;
  purchaseQuantity: number;
  purchaseUnitOfMeasureCode: string;
  inventoryUnitOfMeasureCode: string;
  conversionFactor: number;
  supplierUnitPrice: number | null;
  supplierTaxAmount: number;
  taxPercent: number;
};

export type ResolvedProcurementDraft = {
  supplierId: string;
  locationId: string;
  orderDate: string;
  requestedArrivalDate: string | null;
  currencyCode: string;
  exchangeRate: number;
  payment: {
    paymentTermId: string | null;
    invoiceSupplierId: string;
    invoiceSupplierContactId: string | null;
    invoiceSupplierLocationId: string | null;
  };
  /** The supplier's own delivery defaults, carried through with their exact
   * column types — `incoterm` is an enum, not a free string. */
  shipping: Pick<
    Selectable<KyselyDatabase["supplierShipping"]>,
    "shippingMethodId" | "shippingTermId" | "incoterm" | "incotermLocation"
  >;
  lines: AuthoritativeProcurementLine[];
};

const procurementLineTypes = new Set<AuthoritativeProcurementLine["itemType"]>([
  "Part",
  "Material",
  "Tool",
  "Service",
  "Consumable",
  "Fixture"
]);

/**
 * Validate a procurement proposal against Carbon's own records and derive every
 * value the draft will carry. Reads only — the schedule path runs it as a
 * preflight, and `createProcurementDraft` runs it inside its transaction so
 * the draft is built from the same snapshot it is written in. Proposal UoMs,
 * factors and prices are assertions the caller made from an earlier read; a
 * mismatch means the proposal is stale, never that Carbon should be overwritten.
 *
 * Every table is read once for the whole line set; nothing queries per line.
 */
export async function resolveProcurementDraft(
  db: Db,
  context: ProcurementDraftContext,
  rawInput: ProcurementDraftInput
): Promise<ResolvedProcurementDraft> {
  const input = procurementDraftInputValidator.parse(rawInput);

  const [supplier, location, payment, shipping, company] = await Promise.all([
    db
      .selectFrom("supplier")
      .select(["id", "currencyCode", "supplierStatus", "taxPercent"])
      .where("id", "=", input.supplierId)
      .where("companyId", "=", context.companyId)
      .executeTakeFirst(),
    db
      .selectFrom("location")
      .select("id")
      .where("id", "=", input.receivingLocationId)
      .where("companyId", "=", context.companyId)
      .executeTakeFirst(),
    db
      .selectFrom("supplierPayment")
      .select([
        "invoiceSupplierId",
        "invoiceSupplierContactId",
        "invoiceSupplierLocationId",
        "paymentTermId"
      ])
      .where("supplierId", "=", input.supplierId)
      .where("companyId", "=", context.companyId)
      .executeTakeFirst(),
    db
      .selectFrom("supplierShipping")
      .select([
        "shippingMethodId",
        "shippingTermId",
        "incoterm",
        "incotermLocation"
      ])
      .where("supplierId", "=", input.supplierId)
      .where("companyId", "=", context.companyId)
      .executeTakeFirst(),
    db
      .selectFrom("company")
      .select(["baseCurrencyCode", "timezone"])
      .where("id", "=", context.companyId)
      .executeTakeFirst()
  ]);

  if (!supplier || supplier.supplierStatus !== "Active") {
    throw new Error("Supplier is not an active supplier in this company");
  }
  if (!location) throw new Error("Receiving location is not in this company");
  if (!payment || !shipping || !company?.baseCurrencyCode) {
    throw new Error(
      "Supplier defaults or company base currency are not configured"
    );
  }

  const currencyCode = supplier.currencyCode ?? company.baseCurrencyCode;
  const currency = await db
    .selectFrom("currency")
    .select("decimalPlaces")
    .where("companyGroupId", "=", context.companyGroupId)
    .where("code", "=", currencyCode)
    .where("active", "=", true)
    .executeTakeFirst();
  if (!currency) {
    throw new Error(
      "Supplier currency is not configured for this company group"
    );
  }

  // The same resolver `insertPurchaseOrder` uses through `getExchangeRate`:
  // company override, else the latest market rate, else it raises.
  const exchangeRate =
    currencyCode === company.baseCurrencyCode
      ? 1
      : Number(
          (
            await sql<{ rate: number | string | null }>`
              select get_exchange_rate(${context.companyId}, ${currencyCode}) as rate
            `.execute(db)
          ).rows[0]?.rate
        );
  if (!isStoredPrecision(exchangeRate) || exchangeRate <= 0) {
    throw new Error(
      "A current authoritative exchange rate is required for this supplier currency"
    );
  }

  const taxPercent = supplier.taxPercent ?? 0;
  if (!isStoredPrecision(taxPercent) || taxPercent < 0 || taxPercent > 1) {
    throw new Error("Supplier tax configuration is invalid");
  }

  const revisionIds = [
    ...new Set(input.lines.map((line) => line.itemRevisionId))
  ];
  const items = await db
    .selectFrom("item")
    .select([
      "id",
      "readableId",
      "readableIdWithRevision",
      "description",
      "type",
      "unitOfMeasureCode",
      "revisionStatus",
      "changeOrderId"
    ])
    .where("companyId", "=", context.companyId)
    .where("id", "in", revisionIds)
    .execute();
  const itemById = new Map(items.map((item) => [item.id, item]));

  const readableIds = [...new Set(items.map((item) => item.readableId))];
  const changeOrderIds = [
    ...new Set(
      items
        .map((item) => item.changeOrderId)
        .filter((id): id is string => Boolean(id))
    )
  ];
  const [currentRevisions, changeOrders, replenishments, supplierParts] =
    await Promise.all([
      // The current released revision per item number, by the rule the item
      // pages use: a blank/"0" revision sorts after any lettered one, then the
      // newest row wins.
      readableIds.length
        ? sql<{ id: string; readableId: string; type: string }>`
            select distinct on ("readableId", "type") id, "readableId", "type"
            from item
            where "companyId" = ${context.companyId}
              and "readableId" = any(${readableIds}::text[])
              and "revisionStatus" <> 'Obsolete'
            order by "readableId", "type",
              (case when coalesce(revision, '') in ('', '0') then 1 else 0 end),
              "createdAt" desc
          `.execute(db)
        : { rows: [] },
      changeOrderIds.length
        ? db
            .selectFrom("changeOrder")
            .select(["id", "status"])
            .where("companyId", "=", context.companyId)
            .where("id", "in", changeOrderIds)
            .execute()
        : [],
      db
        .selectFrom("itemReplenishment")
        .select(["itemId", "purchasingBlocked", "purchasingUnitOfMeasureCode"])
        .where("companyId", "=", context.companyId)
        .where("itemId", "in", revisionIds)
        .execute(),
      db
        .selectFrom("supplierPart")
        .select([
          "id",
          "itemId",
          "supplierUnitOfMeasureCode",
          "conversionFactor",
          "supplierUnitPrice",
          "currencyCode"
        ])
        .where("companyId", "=", context.companyId)
        .where("supplierId", "=", supplier.id)
        .where("itemId", "in", revisionIds)
        .where("active", "=", true)
        .execute()
    ]);
  const currentRevisionByItem = new Map(
    currentRevisions.rows.map((row) => [
      `${row.readableId} ${row.type}`,
      row.id
    ])
  );
  const changeOrderStatus = new Map(
    changeOrders.map((co) => [co.id, co.status])
  );
  const replenishmentByItem = new Map(
    replenishments.map((row) => [row.itemId, row])
  );
  const supplierPartByItem = new Map(
    supplierParts.map((row) => [row.itemId, row])
  );
  // A supplier part's price is in its own currency (NULL = base); the draft is
  // in the supplier's. Every other currency crosses through base at its current
  // rate, loaded once for the whole line set, as purchase documents convert it.
  const order: CurrencyRate = { currencyCode, exchangeRate };
  const baseCurrencyCode = company.baseCurrencyCode;
  const partCurrencyOf = (code: string | null) =>
    supplierPartCurrency(code, baseCurrencyCode);
  const otherCurrencies = [
    ...new Set(
      supplierParts
        .map((row) => partCurrencyOf(row.currencyCode))
        .filter((code) => code !== currencyCode)
    )
  ];
  const rateByCurrency = new Map<string, number>([
    [baseCurrencyCode, 1],
    [currencyCode, exchangeRate]
  ]);
  if (otherCurrencies.length) {
    const { rows } = await sql<{ code: string; rate: number | string | null }>`
      select code, get_exchange_rate(${context.companyId}, code) as rate
      from unnest(${otherCurrencies}::text[]) as code
    `.execute(db);
    for (const row of rows) rateByCurrency.set(row.code, Number(row.rate));
  }

  const lines: AuthoritativeProcurementLine[] = [];
  for (const proposalLine of input.lines) {
    const item = itemById.get(proposalLine.itemRevisionId);
    if (
      !item ||
      item.readableId !== proposalLine.itemId ||
      !procurementLineTypes.has(
        item.type as AuthoritativeProcurementLine["itemType"]
      )
    ) {
      throw new Error(
        "Requested item revision is not permitted for purchasing"
      );
    }
    if (item.revisionStatus === "Obsolete" || !item.unitOfMeasureCode) {
      throw new Error("Requested item revision is not released for purchasing");
    }
    if (
      currentRevisionByItem.get(`${item.readableId} ${item.type}`) !== item.id
    ) {
      throw new Error(
        "Requested item revision is no longer the current released revision"
      );
    }
    // The same rule as `getUnreleasedChangeOrderIssue` on the PO line route: an
    // item a change order still holds is not purchasable until it is released.
    if (
      item.changeOrderId &&
      changeOrderStatus.get(item.changeOrderId) !== "Done"
    ) {
      throw new Error(
        "Requested item revision has an unreleased engineering change order"
      );
    }
    const replenishment = replenishmentByItem.get(item.id);
    if (replenishment?.purchasingBlocked) {
      throw new Error("Requested item revision is blocked from purchasing");
    }
    const supplierPart = supplierPartByItem.get(item.id);
    if (
      !supplierPart ||
      !isStoredPrecision(supplierPart.conversionFactor) ||
      supplierPart.conversionFactor <= 0
    ) {
      throw new Error(
        "Supplier purchase settings are missing or have an invalid conversion factor"
      );
    }

    const purchaseUom =
      supplierPart.supplierUnitOfMeasureCode ??
      replenishment?.purchasingUnitOfMeasureCode ??
      item.unitOfMeasureCode;
    const conversionFactor = supplierPart.conversionFactor;
    // The proposal asserts the price as `getItemSupplierPricing` reported it:
    // in the part's own currency, so compare it there.
    const partPrice = supplierPart.supplierUnitPrice;
    if (
      proposalLine.purchaseUnitOfMeasureCode !== purchaseUom ||
      proposalLine.inventoryUnitOfMeasureCode !== item.unitOfMeasureCode ||
      Math.abs(proposalLine.conversionFactor - conversionFactor) > EPSILON ||
      (proposalLine.supplierUnitPrice !== undefined &&
        Math.abs(proposalLine.supplierUnitPrice - (partPrice ?? 0)) > EPSILON)
    ) {
      throw new Error(
        "Procurement proposal is stale; confirm the current supplier purchase settings"
      );
    }
    const partCurrency = partCurrencyOf(supplierPart.currencyCode);
    const partRate = rateByCurrency.get(partCurrency);
    if (
      partPrice !== null &&
      (partRate === undefined || !isStoredPrecision(partRate) || partRate <= 0)
    ) {
      throw new Error(
        "A current authoritative exchange rate is required for this supplier part's currency"
      );
    }
    const price =
      partPrice === null
        ? null
        : convertUnitPrice(
            partPrice,
            { currencyCode: partCurrency, exchangeRate: partRate as number },
            order
          );

    lines.push({
      itemId: item.id,
      description:
        item.description ?? item.readableIdWithRevision ?? item.readableId,
      itemType: item.type as AuthoritativeProcurementLine["itemType"],
      supplierPartId: supplierPart.id,
      purchaseQuantity: proposalLine.quantity,
      purchaseUnitOfMeasureCode: purchaseUom,
      inventoryUnitOfMeasureCode: item.unitOfMeasureCode,
      conversionFactor,
      supplierUnitPrice: price,
      supplierTaxAmount:
        price === null
          ? 0
          : applyRate(
              price * proposalLine.quantity,
              taxPercent,
              currency.decimalPlaces
            ),
      taxPercent
    });
  }

  // The order date belongs to the company's calendar, exactly as
  // `insertPurchaseOrder` derives it; a caller may only pin an explicit date.
  const orderDate =
    input.orderDate ?? datetime.today(company.timezone ?? "UTC").toString();
  if (input.requestedArrivalDate && input.requestedArrivalDate < orderDate) {
    throw new Error("Requested arrival cannot precede the order date");
  }

  return {
    supplierId: supplier.id,
    locationId: location.id,
    orderDate,
    requestedArrivalDate: input.requestedArrivalDate ?? null,
    currencyCode,
    exchangeRate,
    payment: {
      paymentTermId: payment.paymentTermId,
      invoiceSupplierId: payment.invoiceSupplierId ?? supplier.id,
      invoiceSupplierContactId: payment.invoiceSupplierContactId,
      invoiceSupplierLocationId: payment.invoiceSupplierLocationId
    },
    shipping,
    lines
  };
}

async function readProcurementReceipt(
  db: Db,
  context: ProcurementDraftContext,
  input: Pick<ProcurementDraftInput, "idempotencyKey" | "payloadHash">
): Promise<{ purchaseOrderId: string; replayed: true } | undefined> {
  const receipt = await db
    .selectFrom("portalCommandReceipt")
    .select(["payloadHash", "purchaseOrderId"])
    .where("companyId", "=", context.companyId)
    .where("actorId", "=", context.actorId)
    .where("action", "=", PROCUREMENT_COMMAND_ACTION)
    .where("idempotencyKey", "=", input.idempotencyKey)
    .executeTakeFirst();
  if (!receipt) return undefined;
  if (receipt.payloadHash !== input.payloadHash) {
    throw new Error("Idempotency key was reused with a different payload");
  }
  return { purchaseOrderId: receipt.purchaseOrderId, replayed: true };
}

/**
 * The one way a portal command becomes a purchase order. Creates only a
 * Draft: header, supplier delivery/payment defaults, validated lines and the
 * command receipt land in one transaction, and the `portalSourceOutbox`
 * trigger on `purchaseOrder` records the change in that same transaction. A
 * failure anywhere leaves nothing behind; a retry of the same command finds its
 * receipt and returns the order it already created. Submission, approval and
 * supplier communication stay separate operations with their own permissions.
 */
export async function createProcurementDraft(
  db: Db,
  context: ProcurementDraftContext,
  rawInput: ProcurementDraftInput
): Promise<{ purchaseOrderId: string; replayed: boolean }> {
  if (!context.canCreatePurchasing) {
    throw new Error("Purchasing create permission is required");
  }
  const input = procurementDraftInputValidator.parse(rawInput);

  try {
    return await db.transaction().execute(async (trx) => {
      const replay = await readProcurementReceipt(trx, context, input);
      if (replay) return replay;

      const draft = await resolveProcurementDraft(trx, context, input);

      // get_next_sequence is UPDATE ... RETURNING, so concurrent transactions
      // serialize on the sequence row instead of read/then-write allocation.
      const sequence = await sql<{ purchaseOrderId: string }>`
        select get_next_sequence('purchaseOrder', ${context.companyId}) as "purchaseOrderId"
      `.execute(trx);
      const purchaseOrderId = sequence.rows[0]?.purchaseOrderId;
      if (!purchaseOrderId) {
        throw new Error("Could not allocate purchase order sequence");
      }

      const interaction = await trx
        .insertInto("supplierInteraction")
        .values({ companyId: context.companyId, supplierId: draft.supplierId })
        .returning("id")
        .executeTakeFirstOrThrow();
      const order = await trx
        .insertInto("purchaseOrder")
        .values({
          purchaseOrderId,
          purchaseOrderType: "Purchase",
          status: "Draft",
          supplierId: draft.supplierId,
          supplierInteractionId: interaction.id,
          orderDate: draft.orderDate,
          currencyCode: draft.currencyCode,
          exchangeRate: draft.exchangeRate,
          exchangeRateUpdatedAt: datetime.timestamp(),
          companyId: context.companyId,
          createdBy: context.actorId,
          updatedBy: context.actorId
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      await trx
        .insertInto("purchaseOrderDelivery")
        .values({
          id: order.id,
          locationId: draft.locationId,
          receiptRequestedDate: draft.requestedArrivalDate,
          shippingMethodId: draft.shipping.shippingMethodId,
          shippingTermId: draft.shipping.shippingTermId,
          incoterm: draft.shipping.incoterm,
          incotermLocation: draft.shipping.incotermLocation,
          companyId: context.companyId
        })
        .execute();
      await trx
        .insertInto("purchaseOrderPayment")
        .values({
          id: order.id,
          paymentTermId: draft.payment.paymentTermId,
          invoiceSupplierId: draft.payment.invoiceSupplierId,
          invoiceSupplierContactId: draft.payment.invoiceSupplierContactId,
          invoiceSupplierLocationId: draft.payment.invoiceSupplierLocationId,
          companyId: context.companyId
        })
        .execute();
      // Every column is set on every row: Kysely builds one column list for a
      // multi-row insert, and a key present on only some rows writes NULL into
      // the others.
      await trx
        .insertInto("purchaseOrderLine")
        .values(
          draft.lines.map((line, index) => ({
            purchaseOrderId: order.id,
            purchaseOrderLineType: line.itemType,
            itemId: line.itemId,
            description: line.description,
            purchaseQuantity: line.purchaseQuantity,
            purchaseUnitOfMeasureCode: line.purchaseUnitOfMeasureCode,
            inventoryUnitOfMeasureCode: line.inventoryUnitOfMeasureCode,
            conversionFactor: line.conversionFactor,
            supplierPartId: line.supplierPartId,
            supplierUnitPrice: line.supplierUnitPrice,
            supplierTaxAmount: line.supplierTaxAmount,
            taxPercent: line.taxPercent,
            exchangeRate: draft.exchangeRate,
            locationId: draft.locationId,
            sortOrder: index + 1,
            companyId: context.companyId,
            createdBy: context.actorId,
            updatedBy: context.actorId
          }))
        )
        .execute();

      // Last, so that a concurrent retry which already committed loses here on
      // the unique key and rolls back everything above.
      await trx
        .insertInto("portalCommandReceipt")
        .values({
          companyId: context.companyId,
          actorId: context.actorId,
          action: PROCUREMENT_COMMAND_ACTION,
          version: PROCUREMENT_DRAFT_PAYLOAD_VERSION,
          idempotencyKey: input.idempotencyKey,
          payloadHash: input.payloadHash,
          purchaseOrderId: order.id
        })
        .execute();

      return { purchaseOrderId: order.id, replayed: false };
    });
  } catch (error) {
    // The receipt's unique key is the concurrency authority: when another
    // transaction committed the same command first, answer with its order.
    if (isUniqueViolation(error)) {
      const replay = await readProcurementReceipt(db, context, input);
      if (replay) return replay;
    }
    throw error;
  }
}

// ─── Procurement draft command ───

/** The page whose Create level a procurement command needs. */
const PURCHASE_ORDERS_PAGE = "purchasing.purchaseOrders";

type ScheduleRow = {
  id: string;
  payloadHash: string;
  status: string;
  purchaseOrderId: string | null;
  executeAt: string;
};

/**
 * Whether the actor may create purchase orders in this company RIGHT NOW: an
 * active user, an active employee of the company, and Create on Purchase
 * Orders. The level is `util.access_level`, the function
 * `get_companies_with_employee_permission` asks for `auth.uid()`, asked here
 * for a named user: the person's grants, then their employee type's, and Full
 * for the Admin type.
 */
export async function actorCanCreatePurchasing(
  db: Db,
  companyId: string,
  actorId: string
): Promise<boolean> {
  const result = await sql<{ allowed: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM public.employee AS employee
      JOIN public."user" AS app_user ON app_user.id = employee.id
      JOIN public."userToCompany" AS membership
        ON membership."userId" = employee.id
       AND membership."companyId" = employee."companyId"
      WHERE employee."companyId" = ${companyId}
        AND employee.id = ${actorId}
        AND employee.active
        AND app_user.active
        AND membership.role = 'employee'
        AND util.access_level(
          ${actorId}, NULL, ${companyId}, ${PURCHASE_ORDERS_PAGE}
        ) >= 'Create'::public."permissionLevel"
    ) AS allowed
  `.execute(db);
  return result.rows[0]?.allowed === true;
}

/** The draft transaction's input: numbers at the ERP boundary, strings before it. */
function procurementInput(
  command: ProcurementDraftCommand
): ProcurementDraftInput {
  return {
    idempotencyKey: command.idempotencyKey,
    payloadHash: command.payloadHash,
    supplierId: command.supplierId,
    receivingLocationId: command.receivingLocationId,
    // requestedArrivalDate is receiving context and never becomes the order
    // date; an absent proposedOrderByDate means today on the company calendar.
    orderDate: command.proposedOrderByDate,
    requestedArrivalDate: command.requestedArrivalDate,
    lines: command.lines.map((line) => ({
      itemId: line.itemId,
      itemRevisionId: line.itemRevisionId,
      quantity: Number(line.quantity),
      purchaseUnitOfMeasureCode: line.purchaseUnitOfMeasureCode,
      inventoryUnitOfMeasureCode: line.inventoryUnitOfMeasureCode,
      conversionFactor: Number(line.conversionFactor),
      supplierUnitPrice:
        line.supplierUnitPrice === undefined
          ? undefined
          : Number(line.supplierUnitPrice)
    }))
  };
}

async function authorizedContext(db: Db, context: ProcurementCommandContext) {
  return {
    ...context,
    canCreatePurchasing: await actorCanCreatePurchasing(
      db,
      context.companyId,
      context.actorId
    )
  };
}

/**
 * When a durable schedule owns this command, it decides whether the command may
 * still run. The proposal the schedule stored is the approved one: a different
 * payload under the same key, a payload version this build cannot execute, or a
 * cancelled row all stop execution here. A schedule the worker has not claimed
 * is not executable either — that is what keeps the command from running early
 * through the immediate path.
 */
async function assertScheduleStillExecutable(
  db: Db,
  context: ProcurementCommandContext,
  command: ProcurementDraftCommand
): Promise<void> {
  const schedule = await sql<{
    version: number;
    payloadHash: string;
    status: string;
  }>`
    SELECT version, "payloadHash", status
    FROM public."portalProcurementSchedule"
    WHERE "companyId" = ${context.companyId}
      AND "actorId" = ${context.actorId}
      AND action = ${PROCUREMENT_COMMAND_ACTION}
      AND "idempotencyKey" = ${command.idempotencyKey}
  `.execute(db);
  const row = schedule.rows[0];
  if (!row) return;
  if (Number(row.version) !== PROCUREMENT_COMMAND_VERSION) {
    throw new Error(
      `Scheduled procurement payload version ${row.version} is not executable`
    );
  }
  if (row.payloadHash !== command.payloadHash) {
    throw new Error("Scheduled procurement proposal has changed");
  }
  if (row.status === "cancelled" || row.status === "failed") {
    throw new Error(`Scheduled procurement command is ${row.status}`);
  }
  if (row.status === "scheduled") {
    throw new Error("Scheduled procurement command is not due yet");
  }
}

/**
 * The canonical command path — the ONE way a procurement command becomes a
 * Draft purchase order, whether it arrived from the API now or from the jobs
 * worker when its moment came. It re-validates the payload against its hash,
 * rechecks the actor's CURRENT purchasing permission, re-checks any durable
 * schedule that owns the command, and hands the rest to
 * `createProcurementDraft`, which re-verifies supplier, location and item
 * revision.
 */
export async function executeProcurementDraftCommand(
  db: Db,
  context: ProcurementCommandContext,
  raw: unknown
): Promise<{ purchaseOrderId: string; replayed: boolean }> {
  const command = procurementDraftCommandValidator.parse(raw);
  await assertScheduleStillExecutable(db, context, command);
  return await createProcurementDraft(
    db,
    await authorizedContext(db, context),
    procurementInput(command)
  );
}

/** Is the command's moment already here? Instants compare without a timezone. */
function isDue(executeAt: string): boolean {
  return (
    parseAbsolute(executeAt, "UTC").compare(
      parseAbsolute(datetime.timestamp(), "UTC")
    ) <= 0
  );
}

/**
 * Create the Draft now, or persist a durable command reference for later. A
 * scheduled row carries the validated command and the actor's id — never a
 * credential — and the worker rechecks everything at execution time. The
 * proposal is preflighted against Carbon before it is accepted, so a missing
 * supplier, location or item revision is refused while the person is still
 * there to fix it rather than at three in the morning.
 */
export async function scheduleProcurementDraftCommand(
  db: Db,
  context: ProcurementCommandContext,
  raw: unknown
): Promise<ProcurementCommandResult> {
  const command = procurementDraftCommandValidator.parse(raw);
  if (!command.executeAt || isDue(command.executeAt)) {
    return await executeProcurementDraftCommand(db, context, command);
  }

  const authorized = await authorizedContext(db, context);
  if (!authorized.canCreatePurchasing) {
    throw new Error("Purchasing create permission is required");
  }
  await resolveProcurementDraft(db, authorized, procurementInput(command));

  const inserted = await sql<ScheduleRow>`
    INSERT INTO public."portalProcurementSchedule" (
      "companyId", "actorId", action, version, payload, "payloadHash",
      "idempotencyKey", "executeAt", "createdBy", "companyGroupId"
    ) VALUES (
      ${context.companyId}, ${context.actorId}, ${PROCUREMENT_COMMAND_ACTION},
      ${PROCUREMENT_COMMAND_VERSION}, ${JSON.stringify(command)}::jsonb,
      ${command.payloadHash}, ${command.idempotencyKey},
      ${command.executeAt}::timestamptz, ${context.actorId}, ${context.companyGroupId}
    )
    ON CONFLICT ("companyId", "actorId", action, "idempotencyKey") DO NOTHING
    RETURNING id, "payloadHash", status, "purchaseOrderId", "executeAt"::text AS "executeAt"
  `.execute(db);
  const row =
    inserted.rows[0] ??
    (
      await sql<ScheduleRow>`
        SELECT id, "payloadHash", status, "purchaseOrderId", "executeAt"::text AS "executeAt"
        FROM public."portalProcurementSchedule"
        WHERE "companyId" = ${context.companyId}
          AND "actorId" = ${context.actorId}
          AND action = ${PROCUREMENT_COMMAND_ACTION}
          AND "idempotencyKey" = ${command.idempotencyKey}
      `.execute(db)
    ).rows[0];
  if (!row) throw new Error("Could not persist procurement schedule");
  if (row.payloadHash !== command.payloadHash) {
    throw new Error("Idempotency key was reused with a different payload");
  }
  return {
    scheduleId: row.id,
    status: row.status,
    executeAt: row.executeAt,
    ...(row.purchaseOrderId ? { purchaseOrderId: row.purchaseOrderId } : {}),
    replayed: inserted.rows.length === 0
  };
}
