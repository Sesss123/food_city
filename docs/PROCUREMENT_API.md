# Procurement and supplier payables

The Admin application now opens Procurement & payables, with Inventory & warehouse available alongside it. APIs use `/api/v1/procurement`. Existing HttpOnly session, exact trusted Origin, CSRF header, MFA enrollment and recent step-up protect every mutation. The shared Zod command schemas live in `packages/validation/src/procurement.ts`; the typed client validates requests and responses. Server services recheck active branch, tenant, terminal binding, live session and current permissions inside the transaction.

## Read contracts

- `GET list/suppliers|agreements|documents|payables?branchId=...&q=...&page=1&limit=25&sort=created&direction=desc`: returns `{items,total}`. Document filters include `kind`, `state`, and `supplierId`; agreements support `supplierId`. Search escapes SQL wildcards; sort fields are allowlisted; pages are bounded to 100 rows. Supplier directory is tenant-wide but requires an authorized active branch context. Financial documents/payables require finance authority. Read-only warehouse users can see purchasing orders and their linked deliveries, not invoices/payment evidence.
- `GET suppliers/:id?branchId=...`: profile, append-only contacts and previous profile snapshots. Terms/active status updates use optimistic version checks. Supplier code cannot change.
- `GET documents/:id`: frozen header/lines, staged decisions, recent audit events, attachments, linked delivery/GRN state and invoice match evidence. Copy its ID when creating dependent documents in the composer.
- `GET notifications?branchId=...`: up to 200 pending approval rows filtered to the next permission and branch. In-app notifications and transactional outbox events are real; external email delivery is not implied.
- `GET reports/performance|suggestions?branchId=...`: real SQL aggregates, capped at 1,000 rows. Performance exposes delivery, completion/late delivery, planned/actual quantities and disputed invoices. Suggestions subtract available stock and open PO commitments from explicit reorder targets and show eligible supplier agreement/minimum quantity/lead time for human review. They never send supplier orders automatically.
- `GET files/:id`: scoped, hash-verified document bytes as base64, name, MIME type and SHA-256. UI downloads rather than renders arbitrary attachments inline.

## Commands

All commands carry `{sourceEvent: UUID, branchId: UUID, ...}`. Retain the exact event and payload across an uncertain retry. Existing actor-bound inventory command persistence commits the response, purchasing changes, stock effects where applicable, HMAC audit and outbox together. A different actor/payload cannot reuse the event.

`POST commands/:action` handles `supplier`, `contact`, `agreement`, `policy`, and `create`. `POST documents/:id/:action` handles `submit`, `decide`, `cancel`, `delivery`, `delivery-close`, `match`, `post`, `settle`, `upload`, and `pdf`. For a supplier profile update, the compatibility action is `POST documents/:supplierId/supplier` with its current `version`; the service authorizes a supplier, not a purchasing document. Strict schemas reject unrecognized fields.

| Action | Additional fields and behavior | Authority |
|---|---|---|
| supplier | code, name, address, taxReference, paymentDays, active; version on update | current organization-wide purchases.manage |
| contact | supplierId, name, email/phone nullable, position; append-only | current organization-wide purchases.manage |
| agreement | supplierId, productId, supplierSku, unitCost, minimumQuantity, startsOn, endsOn, leadDays | current organization-wide purchases.manage |
| policy | quantityToleranceBps, steps[{minimum,permission}]; explicit zero base level required | settings.manage at branch |
| create | kind, supplierId, reference, reason, parentId?, revisionOf?, expectedOn, dueOn, lines[{productId,quantity,unitCost,taxBps,orderLineId?,positionId?,agreementId?}]; payment uses amount and no lines | purchases.manage for requisition/order/return; finance.post for invoice/credit/payment |
| submit | freeze applicable policy steps, terms/price/tolerance already snapshotted; invoices use match | creator and document preparation authority |
| decide | approved, note; current step, different creator and distinct reviewer per level | frozen next permission, checked against live grants |
| cancel | reason; no destructive deletion, received/downstream commitments block order cancellation | preparation authority for drafts; separate highest-level authority for approved commitments |
| delivery | deliveryReference, expectedOn, lines[{orderLineId,quantity}]; creates linked independently approved GRN, does not pretend goods arrived | warehouse.transfers.create |
| delivery-close | grnId, reason; unreceived delivery becomes canceled, partial delivery closes at actual counters; shortage evidence retained | independent purchases.approve |
| match | recompute PO/actual received/previous invoice consumption and exact price/tax evidence | finance.post |
| post | matched invoice creates AP; approved credit reduces AP; approved return deducts actual original lot through inventory ledger | finance.post or warehouse.transfers.create for returns |
| upload | name, mime, base64; PDF/text up to 2 MB; PDF signature checked | document preparation authority |
| pdf | generate/store/download approved immutable PO PDF | purchases.read |
| settle | externalReference, evidenceDocument, settledOn; records actual external settlement and AP reduction | finance.payments.record, different payment authorizer |

Amounts use decimal strings (money four places, base quantity three). Tax basis points are explicitly configured, exclusive per-line tax; the server calculates and snapshots amounts. No local tax rate or compliance is inferred. Receiving and supplier prices are per **base unit**. Existing inventory APIs configure case/weight conversions. Currency is LKR; supplier currency conversion is not fabricated.

## Document chain and matching

Requisition draft → pending → approved/rejected. An order consumes approved requisition quantities, snapshots supplier profile/terms, product descriptions, line costs/taxes, references and an explicit approval policy. Policy steps with minimum amounts at/below the server total apply in configured order. At least one base step is mandatory; no monetary thresholds are invented. A reviewer cannot approve two levels on one document. Existing built-in finance managers gain high purchasing review and payment authority; these remain distinct permissions and incompatible actors for the same order/payment. Custom roles are not overwritten.

Approved orders cannot be edited. Create a new immutable revision with `revisionOf`, reason, parent and complete replacement lines. An unconsumed original is superseded atomically; the revision must pass fresh approvals. Received/consumed orders need explicit supplemental requisition/order documents and returns/credits instead of rewritten history. Rejected/canceled source documents remain visible. The original external invoice/credit reference is case-insensitively unique per supplier even after cancellation.

Deliveries reserve PO quantity against the order's frozen tolerance. Over-tolerance quantities require approved supplemental commitments. Receiving uses **the existing** `/inventory/grns/:id/receive` command with actual quantities/lot/expiry/bin: duplicate posting is prevented by event persistence and ledger constraints. More than one delivery/receipt is supported. Closing a shortage preserves approved vs actual quantities and audit evidence; another delivery may use the released shortfall. A received order cannot be canceled to erase liabilities.

Invoice lines reference order lines. Three-way matching compares exact frozen unit price and tax and net actual GRN receipts less posted returns and other matched/posted invoices. PO row locks serialize consumption. Discrepancies produce immutable match evidence and disputed status, never a simulated successful match. Correct the supplier document or approve legitimate supplemental commitments. There is no unchecked 'force match'. Posting revalidates the match and requires a different finance person from the invoice creator, plus an explicit due date. It creates a real payable and immutable positive AP entry in the transaction.

Supplier returns require an actual position originating from this PO's GRN, original lot cost/tax and independently approved return quantities. Actual posting takes the same inventory locks and guarded ledger path as checkout; reserved/transit stock cannot return. Supplier credits reference posted invoice lines, cannot exceed cumulative line quantity/price/tax or remaining payable, and need separate finance approval. Return of goods does not pretend a supplier has issued a credit; the documents are separate and can be cross-referenced by documented reason/evidence.

Payment documents reference posted invoices. Payment preparation, payment authorization and settlement evidence have separate gates. The invoice creator/poster and this order's procurement approvers cannot authorize its payment. The authorizer cannot record settlement. Recording requires an attached document belonging to the payment/invoice, unique external reference, actual nonfuture date and enough remaining AP balance. This records a completed bank/cash operation; it does not call a bank or claim funds moved. Transactional outbox events provide a real integration boundary for a separately configured GL/banking consumer. AP debit balances, FX, bank payment execution and a full chart of accounts are not simulated.
