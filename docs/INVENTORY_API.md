# Inventory and warehouse API

All paths start `/api/v1/inventory`. Use the existing rotated HttpOnly session, exact trusted Origin and `X-CSRF-Token` on POST. JSON bodies are strict Zod contracts in `packages/validation/src/inventory.ts`; generated OpenAPI includes request schemas. No browser permission authorizes a server operation. Services enforce tenant, active branch, terminal scope and current grants inside mutation transactions.

## Reads

`GET branches`, `directory`, `bins?branchId=`, `products?branchId=&q=&limit=`, `stock?branchId=&productId=&binId=&q=&cursor=&limit=`, `movements?branchId=&productId=&binId=&cursor=&limit=`, `dashboard?branchId=`. Directory exposes active site names to transfer requesters; stock remains branch protected. Product search is escaped prefix search. Stock/movements use keyset cursors, at most 100 rows per page.

`GET grns|transfers|counts|adjustments|replenishments?branchId=` returns the latest 100 documents. `GET grns/:id`, `transfers/:id`, `counts/:id`, `adjustments/:id` returns scoped document evidence. Lists intentionally have a bounded recent-document window; retain document IDs for historical retrieval.

`GET reports?branchId=&type=valuation|variance|shrinkage|tieout|low-stock|expiry&days=30` computes actual PostgreSQL reports, bounded to 1,000 rows. Export in the UI exports displayed results, not an unbounded financial statement. Unknown costs remain separate; historical cost layers are not market valuation. Expiry uses each branch's timezone and includes the expiry date as sellable through that date. Tieout returns differences rather than silently repairing balances.

## Commands

Every command requires `sourceEvent` (caller UUID). Keep it and the exact payload across uncertain retries. Same event/different payload or actor conflicts. Responses are saved atomically with movements, document state, audit and outbox. Event and receipt histories cannot be updated/deleted. These events do not authorize offline operations.

| POST | Payload in addition to sourceEvent | Required authority |
|---|---|---|
| bins | branchId, code, name, kind (sellable/quarantine/damaged) | settings.manage + step-up |
| sites | branchId, isWarehouse, pickingPolicy (FIFO/FEFO) | settings.manage + step-up |
| units | branchId, productId, code, factor, expiryRequired | organization settings.manage + step-up |
| grns | branchId, supplierReference, lines[{productId, quantity, unit, unitCost}] | purchases.manage |
| grns/:id/approve | event only | different purchases.approve + step-up |
| grns/:id/receive | items[{lineId, quantity, lotCode, expiresOn, binId}] | warehouse.transfers.create |
| transfers | sourceBranch, destinationBranch, reason, lines[{productId,quantity,unit}], optional replenishmentId | warehouse.transfers.create at source or destination |
| transfers/:id/approve | event only | different warehouse.transfers.approve at source + step-up |
| transfers/:id/pick | items[{lineId,quantity}], note | warehouse.transfers.create at source |
| transfers/:id/dispatch | event only | warehouse.transfers.create at source |
| transfers/:id/receive | binId, items[{allocationId,good,hold}], note | warehouse.transfers.create at destination |
| transfers/:id/loss | reason | inventory.adjust at source + step-up |
| damage | branchId, positionId, quantity, reason, kind=damage | warehouse.transfers.create |
| expiry | branchId | warehouse.transfers.create |
| counts | branchId, binId, kind (physical/cycle), productIds, reason | warehouse.transfers.create |
| counts/:id/capture | items[{lineId,quantity}] | document creator, warehouse.transfers.create |
| counts/:id/submit or cancel | event only | document creator, warehouse.transfers.create |
| adjustments | branchId, kind (adjustment/writeoff/release), reason, items[{positionId,quantity,destinationBinId?}] | inventory.adjust + step-up |
| found | branchId, productId, quantity, lotCode, expiresOn, unitCost (nullable), reason | inventory.adjust + step-up |
| counts/:id/approval, adjustments/:id/approval | event only | document creator |
| counts/:id/post, adjustments/:id/post | approvalId | document creator |
| reorder | branchId, productId, minimum, target, sourceBranch | inventory.adjust + step-up |
| replenishments | branchId, productId | warehouse.transfers.create |

See controller decorators/OpenAPI for final step-up and permission metadata. Approval decisions use existing `/api/v1/security/approvals/:id/decision`; reviewers need the specific `inventory.adjust` authority as well as generic approval authority. Every count/adjustment posting requires a different reviewer even below monetary policy thresholds or when cost is unknown. Approval payloads freeze exact quantities, revisions, destinations and valuation. Expiring, consumed, self-approved, mismatched and stale approvals cannot post.

Money is decimal text with four places; base quantity uses three places; unit factors six. Receiving and picking use frozen conversions, rejecting fractional `each` or precision loss. `unitCost` is per base unit, not per case. GRNs are independently approved internal receiving documents; supplier purchase-order/AP integration is not represented as completed. Configure catalog products through existing catalog APIs; no inventory seed creates business products or quantities.

## State and failure handling

Transfers: requested → approved → picked → in_transit → completed, or discrepancy until remaining goods are received. Pick reserves real lots in PICKED. Dispatch relocates to source IN_TRANSIT. Good and held destination receipts are separate legs. Short quantities remain in transit; an independently approved loss adjustment yields completed_with_loss. A short pick requires an explicit note and records actual allocations. No endpoint silently cancels or resolves missing goods.

GRN draft → approved → receiving → received; approved quantities/costs cannot change. Counts draft → submitted → posted/canceled. Adjustments submitted → posted. Stocktakes snapshot quantity AND revision, require all counted quantities, and reject stale snapshots; cancel and recount instead of overwriting intervening movements. One count covers at most 1,000 positions. Found products not represented in a position use the separate approved found-stock workflow and enter quarantine.

The retired `/pos/stock/receive` endpoint returns 410 `INVENTORY_GRN_REQUIRED`; use approved GRNs. `INVENTORY_STALE_SNAPSHOT` and `INVENTORY_STOCK_UNAVAILABLE` are recoverable conflicts; refresh actual stock/document state and start a new reviewed action where appropriate. The server never retries acquiring payments or invents inventory to complete a sale.
