# Portal Module (fork)

The read surface (plus one command) the company portal platform's services call on Carbon for a verified workforce user, and the source-changes feed its indexer pulls. No UI: each operation is a `defineServiceFn` in `portal.server.ts`, published as `portal_*` and served only to the delegated `workforce` auth kind.

## Domain terms

- Workforce caller — a portal service presenting its own token plus the user's identity evidence. `authenticate.server.ts` resolves it to `authKind: "workforce"` with the caller registry's `allowedOperations`, the principal's `capabilities`, the user's fresh permissions and an `assurance` verdict.
- Capability — what the principal's identity binding grants: `portal.read` (the six identity reads), `portal.read.pricing` (the one read that discloses money), `carbon.procurement.draft` (the write). Assigned per operation by `PORTAL_OPERATIONS` (`portal.utils.ts`).
- Identity read — a bounded projection of items, receipts, documents or purchase status with no price or cost field. Pinned on the manifest's response schemas by `portal.read.integration.test.ts`.
- Procurement draft command — `createProcurementDraft` calls `scheduleProcurementDraftCommand`: a Draft purchase order now, or a `portalProcurementSchedule` row when `executeAt` is in the future, after a read-only preflight (`resolveProcurementDraft`). Actor and company come from the caller; `procurementDraftCommandValidator` recomputes `payloadHash` over the business content (`procurementCommandPayloadHash` in `@carbon/portal/commands/procurement`).
- Execution-time recheck — immediate or scheduled, the command runs `executeProcurementDraftCommand`: `actorCanCreatePurchasing` re-reads the actor's employee membership and Create on Purchase Orders (`util.access_level`), `assertScheduleStillExecutable` refuses a changed payload, an unknown payload `version`, a cancelled row or one not yet due, and `createProcurementDraft` (the transaction in `portal.service.ts`) re-verifies supplier, location, item revision and supplier purchase settings.
- Disclosure — portal operations stay in the manifest and its digest but are left out of MCP discovery, `/.well-known/mcp.json` and `/api/v1/openapi.json` (`isDisclosedOperation` in `routes/api+/v1+/lib/operations.server.ts`).

## Where things live

- `portal.server.ts` — the eight service functions and their page gates.
- `portal.service.ts` — the reads, the source outbox (`claimPendingPortalEvents`, `acknowledgePortalEvent`), the source-changes feed for `routes/api+/v1+/portal.source-changes.ts`, the Draft-PO transaction and the command path.
- `portal.models.ts` — read validators, `procurementDraftInputValidator`, `procurementDraftCommandValidator`, `PROCUREMENT_COMMAND_VERSION`.
- `portal.utils.ts` — `PORTAL_OPERATIONS`, `portalCapabilityFor`, `isPortalOperation` (read by `base.server.ts` and `operations.server.ts`), and `summarizeReceiptIdentities`.

## Always

- Add every new operation to `PORTAL_OPERATIONS` with its capability: `assertWorkforceAuthorization` refuses anything unlisted, and `portal.gate.test.ts` fails when a generated `portal_*` operation is missing.
- Gate a read on the page whose data it reads, and pin it in `OVERRIDES` in `routes/api+/mcp+/lib/tool-permissions.test.ts`.
- Scope every read by `ctx.company.id` and run it as the caller (`ctx.asCaller.supabase`); RLS is the second boundary, not the first.
- Validate identifiers and search terms with `portalIdentifier` / `portalItemSearch` before they reach a PostgREST filter string, and keep every validator `.strict()`.
- Run `pnpm generate:mcp` after changing a service function or its validator, and commit `tool-manifest.digest.json`.
- Give a new operation a route on the platform side too: an entry in the transport allowlist in `packages/portal/src/sources/http.server.ts`, or a named reason in `EXCLUDED_CARBON_OPERATIONS`. `packages/portal/src/sources/carbon-operations.test.ts` reads this module's digest and fails on the gap.

## Ask first

- Adding a field that names money, cost, margin or a supplier price to an identity read: that is a new capability, not a projection change.
- Adding a second write operation.

## Never

- Serve a portal operation to an API key, OAuth connector or session: the gate answers NOT_FOUND on purpose (`base.server.ts`).
- Call the building blocks `createProcurementDraft` or `resolveProcurementDraft` (`portal.service.ts`) from a service function: they trust an authorized context the caller would then supply. The published `createProcurementDraft` goes through `scheduleProcurementDraftCommand`.
- Read `supplierPart.supplierUnitPrice`, `supplierPartPrice`, `itemCost` or any purchase amount anywhere but `getItemSupplierPricing` (and `resolveProcurementDraft`, which prices the draft it writes).
- Key a receipt read on `itemLedger.documentLineId`: `post-receipt` never writes it. The posted status is the posting evidence; `receiptLine.receivedQuantity` and the line's tracked entities are the quantity and the lot or serial.

## Tables

| Table | Use |
| --- | --- |
| `item` | `resolveItems` / `getItemIdentity`: readable id, revision, MPN, unit, active |
| `receipt` / `receiptLine` / `trackedEntity` | `getRecentReceipts` / `getRecentReceiptItems`: posted receipts, received quantities, serial or lot identities |
| `purchaseOrder` | `getPurchaseStatus`: status and dates, no amounts |
| `supplierPart` / `supplier` | `getItemSupplierPricing`: active unit price, supplier unit, currency |
| `storage.objects` (the company's own bucket, `<companyId>/parts/<itemId>`) | `getDocumentReferences`: object keys, no signed URLs |
| `portalProcurementSchedule` | Deferred commands with `version` and `payloadHash`, unique on `(companyId, actorId, action, idempotencyKey)` |
| `portalCommandReceipt` | One row per executed command and its `purchaseOrderId`; the same uniqueness makes a retry a replay |
| `portalSourceOutbox` | Change events written by source-table triggers in the business transaction; leased and acknowledged here |

## Tests

```bash
cd apps/erp && pnpm exec vitest run app/modules/portal app/routes/api+/v1+/lib/portal.gate.test.ts app/routes/api+/mcp+/lib/tool-permissions.test.ts
pnpm exec turbo run typecheck --filter=erp
```

The `*.integration.test.ts` files skip unless their isolated local database variables are set.

## See also

- `.claude/rules/authentication-system.md` — auth kinds and permission claims
- `.claude/rules/module-files.md` — service functions, building blocks, no barrels
- `.claude/rules/database-patterns.md` — batched reads, no query in a loop
