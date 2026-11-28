import { CommerceRules } from "../commerce/rules.js";
import { InventoryLedger } from "../inventory/ledger.js";
import { PosFault } from "./errors.js";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type {
  BasketInput,
  CheckoutInput,
  z,
  openShiftSchema,
  closeShiftSchema,
  cashMovementSchema,
  holdSchema,
  paymentAttemptSchema,
} from "@retail/validation";
import { basketSchema } from "@retail/validation";
import { PosAccess, type Terminal } from "./access.js";
import { Approvals, approvalDigest } from "../identity/approvals.js";
import type { IdentityContext } from "../identity/types.js";
import type { Sql } from "../identity/store.js";
import { canonical, digest } from "../identity/crypto.js";
import {
  calculate,
  decimal,
  fixed,
  reconcile,
  validateTenders,
  type PricedBasket,
  type ResolvedLine,
} from "./engine.js";
import {
  PaymentRegistry,
  paymentStatus,
  type PaymentState,
} from "./payments.js";
import { OfflineConflictService } from "../sync/offline-conflicts.js";
export interface Shift extends Record<string, unknown> {
  id: string;
  organization_id: string;
  branch_id: string;
  terminal_id: string;
  cashier_id: string;
  opening_float: string;
  opened_at: Date;
  closed_at: Date | null;
  expected_cash: string | null;
  counted_cash: string | null;
  variance: string | null;
}
export interface Quote extends Record<string, unknown> {
  id: string;
  organization_id: string;
  branch_id: string;
  terminal_id: string;
  shift_id: string;
  cashier_id: string;
  customer_id: string | null;
  coupon_id: string | null;
  input: BasketInput;
  snapshot: PricedBasket;
  total: string;
  discount_amount: string;
  snapshot_hash: string;
  expires_at: Date;
  consumed_at: Date | null;
}
export const shiftView = (s: Shift) => ({
  id: s.id,
  terminalId: s.terminal_id,
  openingFloat: s.opening_float,
  openedAt: s.opened_at.toISOString(),
  closedAt: s.closed_at?.toISOString() ?? null,
  expectedCash: s.expected_cash,
  countedCash: s.counted_cash,
  variance: s.variance,
});
@Injectable()
export class CheckoutService {
  async offlineSale(p: IdentityContext, input: { saleId: string; idempotencyKey: string; terminalId: string; shiftId: string; snapshotVersion: string; snapshotHash: string; lines: { productId: string; quantity: string }[]; cashAmount: string }, requestId: string) {
    if (!input.snapshotVersion || !/^[a-f0-9]{64}$/i.test(input.snapshotHash)) throw new BadRequestException("Invalid offline snapshot metadata");
    await this.access.live(this.access.auth.store, p, "pos.sales.create");
    await this.access.terminal(this.access.auth.store, p, input.terminalId);
    // Persist the original quote before committing the sale. Re-quoting a replay
    // changes checkout's request hash and breaks recovery after a lost response.
    const prepareHash = digest(`offline-prepare:${input.idempotencyKey}`).slice(0, 32);
    const prepareKey = prepareHash.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5");
    const quote = await this.access.command(p, prepareKey, "offline.prepare", input, async (tx) => {
      const value = await this.quote(p, { terminalId: input.terminalId, shiftId: input.shiftId, lines: input.lines.map((line) => ({ ...line, discountBps: 0 })), customerId: null, coupon: "", redeemPoints: "0", heldId: null }, tx);
      if (fixed(value.total) !== fixed(input.cashAmount)) throw new BadRequestException("Offline cash tender does not match authoritative total");
      return value;
    });
    const receipt = await this.checkout(p, { quoteId: quote.id, saleId: input.saleId, idempotencyKey: input.idempotencyKey, tenders: [{ method: "cash", amount: input.cashAmount }] }, requestId, input);
    return { ...receipt, offlineSaleId: input.saleId, snapshotVersion: input.snapshotVersion, snapshotHash: input.snapshotHash, syncState: "SYNCED" as const };
  }
  constructor(
    @Inject(PosAccess) readonly access: PosAccess,
    @Inject(Approvals) readonly approvals: Approvals,
    @Inject(PaymentRegistry) readonly payments: PaymentRegistry,
    @Inject(InventoryLedger) readonly inventory: InventoryLedger,
    @Inject(OfflineConflictService) readonly offlineConflicts: OfflineConflictService,
    @Inject(CommerceRules) readonly commerce:CommerceRules=new CommerceRules(),
  ) {}
  recover(p: IdentityContext, key: string) {
    return this.access.auth.store.transaction(
      "pos-command:" + p.organizationId + ":" + p.userId + ":" + key,
      async (tx) => {
        await this.access.live(tx, p, "pos.sales.create");
        const [existing] = await tx.query<{
          operation: string;
          response: unknown;
        }>(
          "SELECT operation,response FROM retail.idempotency WHERE organization_id=$1 AND actor_id=$2 AND key=$3",
          [p.organizationId, p.userId, key],
        );
        if (existing) {
          if (existing.operation === "sale.complete")
            return { status: "committed", receipt: existing.response };
          if (existing.operation === "sale.canceled")
            return { status: "canceled" };
          throw new ConflictException("Key belongs to another operation");
        }
        await tx.query(
          "INSERT INTO retail.idempotency(organization_id,actor_id,key,operation,request_hash,response) VALUES($1,$2,$3,$4,$5,$6)",
          [
            p.organizationId,
            p.userId,
            key,
            "sale.canceled",
            digest("canceled"),
            { status: "canceled" },
          ],
        );
        return { status: "canceled" };
      },
    );
  }
  async shift(tx: Sql, p: IdentityContext, id: string, terminalId?: string) {
    const [shift] = await tx.query<Shift>(
      "SELECT * FROM retail.shifts WHERE id=$1 AND organization_id=$2 AND cashier_id=$3 FOR UPDATE",
      [id, p.organizationId, p.userId],
    );
    if (!shift) throw new NotFoundException();
    if (shift.closed_at || (terminalId && shift.terminal_id !== terminalId))
      throw new PosFault("POS_SHIFT_CLOSED");
    await this.access.terminal(tx, p, shift.terminal_id);
    return shift;
  }
  async currentShift(p: IdentityContext, terminalId: string) {
    await this.access.terminal(this.access.auth.store, p, terminalId);
    const [shift] = await this.access.auth.store.query<Shift>(
      "SELECT * FROM retail.shifts WHERE organization_id=$1 AND terminal_id=$2 AND cashier_id=$3 AND closed_at IS NULL",
      [p.organizationId, terminalId, p.userId],
    );
    return shift ? shiftView(shift) : null;
  }
  open(
    p: IdentityContext,
    input: z.infer<typeof openShiftSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.idempotencyKey,
      "shift.open",
      input,
      async (tx) => {
        await this.access.live(tx, p, "pos.sales.create");
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          "pos-terminal:" + input.terminalId,
        ]);
        const terminal = await this.access.terminal(tx, p, input.terminalId);
        const occupied = await tx.query(
          "SELECT id FROM retail.shifts WHERE organization_id=$1 AND (terminal_id=$2 OR cashier_id=$3) AND closed_at IS NULL",
          [p.organizationId, terminal.id, p.userId],
        );
        if (occupied.length)
          throw new ConflictException(
            "Terminal or cashier already has an open shift",
          );
        const id = randomUUID();
        const [shift] = await tx.query<Shift>(
          "INSERT INTO retail.shifts(id,organization_id,branch_id,terminal_id,cashier_id,opening_float) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
          [
            id,
            p.organizationId,
            terminal.branch_id,
            terminal.id,
            p.userId,
            input.openingFloat,
          ],
        );
        if (!shift) throw new Error("Shift persistence failed");
        await this.access.event(
          tx,
          p,
          terminal.branch_id,
          terminal.id,
          "pos.shift.opened",
          id,
          requestId,
        );
        return shiftView(shift);
      },
    );
  }
  async totals(tx: Sql, shiftId: string) {
    const [s] = await tx.query<{
      sales: string;
      refunds: string;
      cash_in: string;
      cash_out: string;
    }>(
      "SELECT (SELECT COALESCE(sum(cash_applied),0)::text FROM retail.sales WHERE shift_id=$1) AS sales,(SELECT COALESCE(sum(amount),0)::text FROM retail.refunds WHERE shift_id=$1) AS refunds,(SELECT COALESCE(sum(amount),0)::text FROM retail.cash_movements WHERE shift_id=$1 AND kind='in') AS cash_in,(SELECT COALESCE(sum(amount),0)::text FROM retail.cash_movements WHERE shift_id=$1 AND kind='out') AS cash_out",
      [shiftId],
    );
    if (!s) throw new Error("Shift totals unavailable");
    return s;
  }
  async reconciliation(p: IdentityContext, id: string) {
    return this.access.auth.store.transaction("shift:" + id, async (tx) => {
      const shift = await this.shift(tx, p, id);
      const t = await this.totals(tx, id);
      return {
        ...t,
        openingFloat: shift.opening_float,
        ...reconcile(
          shift.opening_float,
          t.sales,
          t.refunds,
          t.cash_in,
          t.cash_out,
          "0",
        ),
      };
    });
  }
  close(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof closeShiftSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.idempotencyKey,
      "shift.close",
      { id, ...input },
      async (tx) => {
        await this.access.live(tx, p, "pos.sales.create");
        const shift = await this.shift(tx, p, id);
        const [pending] = await tx.query(
          "SELECT a.id FROM retail.payment_attempts a JOIN retail.quotes q ON q.id=a.quote_id WHERE q.shift_id=$1 AND a.status='pending' AND a.expires_at>now() LIMIT 1",
          [id],
        );
        if (pending)
          throw new ConflictException(
            "Resolve pending payments before closing",
          );
        const t = await this.totals(tx, id);
        const result = reconcile(
          shift.opening_float,
          t.sales,
          t.refunds,
          t.cash_in,
          t.cash_out,
          input.countedCash,
        );
        await tx.query(
          "UPDATE retail.shifts SET closed_at=now(),counted_cash=$2,expected_cash=$3,variance=$4,close_reason=$5 WHERE id=$1",
          [
            id,
            result.countedCash,
            result.expectedCash,
            result.variance,
            input.reason,
          ],
        );
        await this.access.event(
          tx,
          p,
          shift.branch_id,
          shift.terminal_id,
          "pos.shift.closed",
          id,
          requestId,
        );
        return { id, ...result };
      },
    );
  }
  cash(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof cashMovementSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.idempotencyKey,
      "cash.move",
      { id, ...input },
      async (tx) => {
        await this.access.live(tx, p, "pos.voids.create");
        const shift = await this.shift(tx, p, id);
        if (fixed(input.amount) <= 0n) throw new BadRequestException();
        const t = await this.totals(tx, id);
        const expected =
          fixed(shift.opening_float) +
          fixed(t.sales) -
          fixed(t.refunds) +
          fixed(t.cash_in) -
          fixed(t.cash_out);
        if (input.kind === "out" && fixed(input.amount) > expected)
          throw new ConflictException(
            "Cash out exceeds expected drawer balance",
          );
        const movement = randomUUID();
        await tx.query(
          "INSERT INTO retail.cash_movements(id,organization_id,shift_id,actor_id,kind,amount,reason) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            movement,
            p.organizationId,
            id,
            p.userId,
            input.kind,
            input.amount,
            input.reason,
          ],
        );
        await this.access.event(
          tx,
          p,
          shift.branch_id,
          shift.terminal_id,
          "pos.cash." + input.kind,
          movement,
          requestId,
        );
        return { id: movement };
      },
    );
  }
  async quote(p: IdentityContext, input: BasketInput, transaction?: Sql) {
    const resolve = async (tx: Sql) => {
        await this.access.live(tx, p, "pos.sales.create");
        await this.shift(tx, p, input.shiftId, input.terminalId);
        const terminal = await this.access.terminal(tx, p, input.terminalId);
        if (
          new Set(input.lines.map((l) => l.productId)).size !==
          input.lines.length
        )
          throw new BadRequestException("Duplicate product lines");
        const resolved: ResolvedLine[] = [];
        for (const line of input.lines) {
          const [product] = await tx.query<{
            id: string;
            sku: string;
            name: string;
            unit: "each" | "kg";
            price: string;
            tax_bps: number;
            tax_inclusive: boolean;
            promotion_bps: number;
          }>(
            "SELECT p.id,p.sku,p.name,p.unit,r.price::text,r.tax_bps,r.tax_inclusive,COALESCE((SELECT max(discount_bps) FROM retail.promotions m WHERE m.organization_id=$1 AND m.branch_id=$2 AND (m.product_id IS NULL OR m.product_id=p.id) AND m.starts_at<=now() AND m.ends_at>now()),0)::integer AS promotion_bps FROM retail.products p JOIN retail.branch_catalog bc ON bc.product_id=p.id AND bc.organization_id=p.organization_id AND bc.branch_id=$2 AND bc.active JOIN retail.prices r ON r.product_id=p.id AND r.branch_id=$2 WHERE p.id=$3 AND p.organization_id=$1 AND p.active=true",
            [p.organizationId, terminal.branch_id, line.productId],
          );
          if (!product)
            throw new BadRequestException(
              "Product is unavailable or has no branch price",
            );
          resolved.push({
            productId: product.id,
            sku: product.sku,
            name: product.name,
            unit: product.unit,
            quantity: line.quantity,
            price: product.price,
            taxBps: product.tax_bps,
            taxInclusive: product.tax_inclusive,
            discountBps: line.discountBps,
            promotionBps: product.promotion_bps,
          });
        }
        let coupon:
          | {
              id: string;
              kind: "fixed" | "percent";
              value: string;
              minimum: string;
            }
          | undefined;
        if (input.coupon) {
          [coupon] = await tx.query<{
            id: string;
            kind: "fixed" | "percent";
            value: string;
            minimum: string;
          }>(
            "SELECT id,kind,value::text,minimum::text FROM retail.coupons WHERE organization_id=$1 AND branch_id=$2 AND code=$3 AND starts_at<=now() AND ends_at>now() AND used<usage_limit",
            [p.organizationId, terminal.branch_id, input.coupon],
          );
          if (!coupon)
            throw new BadRequestException(
              "Coupon is expired, exhausted or not valid in this branch",
            );
        }
        if (input.customerId) {
          const [customer] = await tx.query(
            "SELECT id FROM retail.customers WHERE id=$1 AND organization_id=$2 AND active=true",
            [input.customerId, p.organizationId],
          );
          if (!customer) throw new NotFoundException();
        }
        let snapshot: PricedBasket;
        try {
          const pricing = await this.commerce.prices(
            tx,
            p,
            terminal.branch_id,
            resolved,
            !!coupon,
          );
          snapshot = calculate(pricing.lines, coupon);
          const reward = await this.commerce.quoteRedemption(
            tx,
            p,
            input.customerId,
            input.redeemPoints,
            snapshot.total,
          );
          if (reward) {
            const value = decimal(
              fixed(reward.amount) +
                (coupon
                  ? snapshot.lines.reduce(
                      (n, l) => n + fixed(l.couponDiscount),
                      0n,
                    )
                  : 0n),
            );
            snapshot = calculate(pricing.lines, {
              kind: "fixed",
              value,
              minimum: "0",
            });
            snapshot.loyaltyRedemption = reward;
          }
          const threshold = pricing.maxAutoBps;
          const campaignExcess = snapshot.lines.reduce((n, l) => {
            const actual = fixed(l.discount) + fixed(l.couponDiscount),
              allowed = (fixed(l.base) * BigInt(threshold)) / 10000n;
            return n + (actual > allowed ? actual : 0n);
          }, 0n);
          if (campaignExcess > 0n) {
            snapshot.forceDiscountApproval = true;
            if (campaignExcess > fixed(snapshot.manualDiscount))
              snapshot.manualDiscount = decimal(campaignExcess);
          }
        } catch (error) {
          throw new BadRequestException(
            error instanceof Error ? error.message : "Invalid basket",
          );
        }
        const id = randomUUID(),
          expiresAt = new Date(Date.now() + 120000);
        await tx.query(
          "INSERT INTO retail.quotes(id,organization_id,branch_id,terminal_id,shift_id,cashier_id,customer_id,coupon_id,input,snapshot,total,discount_amount,snapshot_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
          [
            id,
            p.organizationId,
            terminal.branch_id,
            terminal.id,
            input.shiftId,
            p.userId,
            input.customerId,
            coupon?.id ?? null,
            input,
            snapshot,
            snapshot.total,
            snapshot.manualDiscount,
            digest(canonical(snapshot)),
            expiresAt,
          ],
        );
        return {
          id,
          expiresAt: expiresAt.toISOString(),
          approvalRequired:
            !!snapshot.forceDiscountApproval ||
            (await this.requiresApproval(
              tx,
              p,
              "pos.price_overrides.create",
              snapshot.manualDiscount,
            )),
          ...snapshot,
        };
    };
    return transaction ? resolve(transaction) : this.access.auth.store.transaction("shift:" + input.shiftId, resolve);
  }
  async requiresApproval(
    tx: Sql,
    p: IdentityContext,
    action: string,
    amount: string,
  ) {
    if (fixed(amount) === 0n && action === "pos.price_overrides.create")
      return false;
    const [policy] = await tx.query<{ threshold: string }>(
      "SELECT threshold::text FROM identity.approval_policies WHERE organization_id=$1 AND action=$2",
      [p.organizationId, action],
    );
    if (!policy) throw new ForbiddenException("Approval policy unavailable");
    return fixed(amount) >= fixed(policy.threshold);
  }
  async getQuote(
    tx: Sql,
    p: IdentityContext,
    id: string,
    allowConsumed = false,
  ) {
    const [quote] = await tx.query<Quote>(
      "SELECT * FROM retail.quotes WHERE id=$1 AND organization_id=$2 AND cashier_id=$3 FOR UPDATE",
      [id, p.organizationId, p.userId],
    );
    if (!quote) throw new NotFoundException();
    if (!allowConsumed && (quote.consumed_at || quote.expires_at <= new Date()))
      throw new PosFault("POS_QUOTE_EXPIRED");
    if (digest(canonical(quote.snapshot)) !== quote.snapshot_hash)
      throw new ConflictException("Quote integrity check failed");
    return quote;
  }
  discountPayload(quote: Quote) {
    return {
      quoteId: quote.id,
      pricingHash: quote.snapshot_hash,
      discountAmount: quote.discount_amount,
      terminalId: quote.terminal_id,
    };
  }
  async approval(p: IdentityContext, quoteId: string, requestId: string) {
    return this.access.auth.store.transaction(
      "pos-approval:" + quoteId,
      async (tx) => {
        await this.access.live(tx, p, "security.approvals.request");
        const quote = await this.getQuote(tx, p, quoteId);
        await this.shift(tx, p, quote.shift_id, quote.terminal_id);
        if (fixed(quote.discount_amount) === 0n)
          throw new BadRequestException("No manual discount to approve");
        return this.issueApproval(
          tx,
          p,
          "pos.price_overrides.create",
          quote.id,
          quote.branch_id,
          quote.discount_amount,
          this.discountPayload(quote),
          requestId,
          quote.expires_at,
        );
      },
    );
  }
  async issueApproval(
    tx: Sql,
    p: IdentityContext,
    action: string,
    targetId: string,
    branchId: string,
    amount: string,
    payload: Record<string, unknown>,
    requestId: string,
    expiresAt: Date,
  ) {
    const [policy] = await tx.query<{ ttl_seconds: number }>(
      "SELECT ttl_seconds FROM identity.approval_policies WHERE organization_id=$1 AND action=$2",
      [p.organizationId, action],
    );
    if (!policy) throw new ForbiddenException();
    const id = randomUUID();
    await tx.query(
      "INSERT INTO identity.approvals(id,organization_id,branch_id,requester_id,requester_session_id,action,target_id,payload_hash,payload,amount,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,least($11,now()+$12*interval '1 second'))",
      [
        id,
        p.organizationId,
        branchId,
        p.userId,
        p.sessionId,
        action,
        targetId,
        approvalDigest(action, targetId, branchId, amount, payload),
        payload,
        amount,
        expiresAt,
        policy.ttl_seconds,
      ],
    );
    await this.access.event(
      tx,
      p,
      branchId,
      p.terminalId ?? (payload.terminalId as string),
      "security.approval.requested",
      id,
      requestId,
      id,
    );
    return {
      id,
      status: "pending",
      message: "A different authorized supervisor must approve this request",
    };
  }
  async number(tx: Sql, p: IdentityContext, terminal: Terminal, prefix = "S") {
    const [row] = await tx.query<{ sequence: string; day: string }>(
      "INSERT INTO retail.receipt_counters(organization_id,branch_id,business_date,sequence) VALUES($1,$2,(now() AT TIME ZONE $3)::date,1) ON CONFLICT(branch_id,business_date) DO UPDATE SET sequence=retail.receipt_counters.sequence+1 RETURNING sequence::text,to_char(business_date,'YYYYMMDD') AS day",
      [p.organizationId, terminal.branch_id, terminal.timezone],
    );
    if (!row) throw new Error("Receipt allocation failed");
    return (
      prefix +
      "-" +
      terminal.branch_code +
      "-" +
      row.day +
      "-" +
      row.sequence.padStart(8, "0")
    );
  }
  checkout(p: IdentityContext, input: CheckoutInput, requestId: string, offlineInput?: { saleId: string; idempotencyKey: string; terminalId: string; shiftId: string; snapshotVersion: string; snapshotHash: string; lines: { productId: string; quantity: string }[]; cashAmount: string }) {
    return this.access.command(
      p,
      input.idempotencyKey,
      "sale.complete",
      input,
      async (tx) => {
        if (offlineInput) await this.offlineConflicts.authorizeSalePosting(tx,p,offlineInput);
        await this.access.live(tx, p, "pos.sales.create");
        const quote = await this.getQuote(tx, p, input.quoteId);
        await this.shift(tx, p, quote.shift_id, quote.terminal_id);
        const terminal = await this.access.terminal(tx, p, quote.terminal_id);
        let tenderTotals: ReturnType<typeof validateTenders>;
        try {
          tenderTotals = validateTenders(quote.total, input.tenders);
        } catch (error) {
          throw new BadRequestException(
            error instanceof Error ? error.message : "Invalid tender",
          );
        }
        for (const tender of input.tenders.filter((t) => t.method !== "cash")) {
          const [attempt] = await tx.query<{
            status: PaymentState;
            expires_at: Date;
            amount: string;
            method: string;
            provider_reference: string | null;
          }>(
            "SELECT * FROM retail.payment_attempts WHERE id=$1 AND organization_id=$2 AND quote_id=$3 FOR UPDATE",
            [tender.attemptId, p.organizationId, quote.id],
          );
          if (
            !attempt ||
            paymentStatus(attempt.status, attempt.expires_at) !== "settled" ||
            !attempt.provider_reference ||
            attempt.method !== tender.method ||
            fixed(attempt.amount) !== fixed(tender.amount)
          )
            throw new PosFault("POS_PAYMENT_UNSETTLED");
        }
        let approval: string | null = null;
        if (fixed(quote.discount_amount) > 0n)
          approval = await this.approvals.consume(
            tx,
            p,
            "pos.price_overrides.create",
            quote.id,
            quote.branch_id,
            this.discountPayload(quote),
            input.approvalId,
            quote.discount_amount,
            quote.snapshot.forceDiscountApproval ?? false,
          );
        if (quote.coupon_id) {
          const rows = await tx.query(
            "UPDATE retail.coupons SET used=used+1 WHERE id=$1 AND organization_id=$2 AND used<usage_limit AND starts_at<=now() AND ends_at>now() RETURNING id",
            [quote.coupon_id, p.organizationId],
          );
          if (!rows.length) throw new PosFault("POS_COUPON_UNAVAILABLE");
        }
        const id = input.saleId ?? randomUUID();
        await this.inventory.issue(
          tx,
          p,
          quote.branch_id,
          quote.snapshot.lines,
          id,
          requestId,
        );
        if (quote.input.heldId) {
          const held = await tx.query(
            "UPDATE retail.held_baskets SET resumed_at=now() WHERE id=$1 AND organization_id=$2 AND cashier_id=$3 AND resumed_at IS NULL RETURNING id",
            [quote.input.heldId, p.organizationId, p.userId],
          );
          if (!held.length)
            throw new ConflictException("Held basket was already completed");
        }
        const receiptNumber = await this.number(tx, p, terminal);
        await tx.query(
          "INSERT INTO retail.sales(id,organization_id,branch_id,terminal_id,shift_id,cashier_id,customer_id,quote_id,receipt_number,total,tax,discount,cash_applied,change,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
          [
            id,
            p.organizationId,
            quote.branch_id,
            quote.terminal_id,
            quote.shift_id,
            p.userId,
            quote.customer_id,
            quote.id,
            receiptNumber,
            quote.total,
            quote.snapshot.tax,
            quote.snapshot.discount,
            tenderTotals.cashApplied,
            tenderTotals.change,
            {
              ...quote.snapshot,
              organizationName: terminal.organization_name,
              branchName: terminal.branch_name,
              terminalCode: terminal.code,
              coupon: quote.input.coupon,
            },
          ],
        );
        for (const line of quote.snapshot.lines)
          await tx.query(
            "INSERT INTO retail.sale_lines(id,organization_id,sale_id,product_id,quantity,total,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7)",
            [
              randomUUID(),
              p.organizationId,
              id,
              line.productId,
              line.quantity,
              line.total,
              line,
            ],
          );
        let remainingCash = fixed(tenderTotals.cashApplied);
        for (const tender of input.tenders) {
          const received = fixed(tender.amount),
            applied =
              tender.method === "cash"
                ? received < remainingCash
                  ? received
                  : remainingCash
                : received;
          if (tender.method === "cash") remainingCash -= applied;
          await tx.query(
            "INSERT INTO retail.tenders(id,organization_id,sale_id,method,amount,applied,attempt_id) VALUES($1,$2,$3,$4,$5,$6,$7)",
            [
              randomUUID(),
              p.organizationId,
              id,
              tender.method,
              tender.amount,
              decimal(applied),
              tender.attemptId ?? null,
            ],
          );
        }
        if (
          quote.customer_id &&
          !(await this.commerce.settle(
            tx,
            p,
            quote.customer_id,
            id,
            quote.total,
            quote.snapshot,
          ))
        ) {
          const [policy] = await tx.query<{ spend_per_point: string }>(
            "SELECT spend_per_point::text FROM retail.loyalty_policy WHERE organization_id=$1",
            [p.organizationId],
          );
          if (policy) {
            const points = fixed(quote.total) / fixed(policy.spend_per_point);
            if (points > 0n) {
              await tx.query(
                "INSERT INTO retail.loyalty_ledger(id,organization_id,customer_id,sale_id,points) VALUES($1,$2,$3,$4,$5)",
                [
                  randomUUID(),
                  p.organizationId,
                  quote.customer_id,
                  id,
                  points.toString(),
                ],
              );
              await tx.query(
                "UPDATE retail.customers SET points=points+$2 WHERE id=$1",
                [quote.customer_id, points.toString()],
              );
            }
          }
        }
        await tx.query(
          "UPDATE retail.quotes SET consumed_at=now() WHERE id=$1",
          [quote.id],
        );
        await this.access.event(
          tx,
          p,
          quote.branch_id,
          quote.terminal_id,
          "pos.sale.completed",
          id,
          requestId,
          approval,
        );
        await this.access.outbox(tx, p, "pos.sale.completed", {
          saleId: id,
          branchId: quote.branch_id,
          receiptNumber,
        });
        return this.receipt(tx, p, id);
      },
    );
  }
  async receipt(tx: Sql, p: IdentityContext, id: string) {
    const [sale] = await tx.query<{
      id: string;
      receiptNumber: string;
      organizationName: string;
      branchName: string;
      terminalCode: string;
      createdAt: Date;
      currency: string;
      total: string;
      tax: string;
      discount: string;
      change: string;
      branchId: string;
      terminalId: string;
    }>(
      `SELECT id,receipt_number AS "receiptNumber",snapshot->>'organizationName' AS "organizationName",snapshot->>'branchName' AS "branchName",snapshot->>'terminalCode' AS "terminalCode",created_at AS "createdAt",currency,total::text,tax::text,discount::text,change::text,branch_id AS "branchId",terminal_id AS "terminalId" FROM retail.sales WHERE organization_id=$1 AND (id=$2::uuid OR receipt_number=$3)`,
      [
        p.organizationId,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        )
          ? id
          : null,
        id,
      ],
    );
    if (!sale) throw new NotFoundException();
    await this.access.terminal(tx, p, sale.terminalId, "pos.sales.read");
    const lines = await tx.query(
      "SELECT id,product_id AS \"productId\",snapshot->>'name' AS name,snapshot->>'sku' AS sku,snapshot->>'unit' AS unit,quantity::text,returned_quantity::text AS \"returnedQuantity\",total::text,snapshot->>'tax' AS tax FROM retail.sale_lines WHERE sale_id=$1 ORDER BY id",
      [sale.id],
    );
    const tenders = await tx.query(
      "SELECT method,amount::text,applied::text FROM retail.tenders WHERE sale_id=$1 ORDER BY id",
      [sale.id],
    );
    return { ...sale, createdAt: sale.createdAt.toISOString(), lines, tenders };
  }
  async reprint(p: IdentityContext, id: string, requestId: string) {
    return this.access.auth.store.transaction("receipt:" + id, async (tx) => {
      const receipt = await this.receipt(tx, p, id);
      await this.access.event(
        tx,
        p,
        receipt.branchId,
        receipt.terminalId,
        "pos.receipt.reprinted",
        receipt.id,
        requestId,
      );
      return receipt;
    });
  }
  hold(
    p: IdentityContext,
    input: z.infer<typeof holdSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.idempotencyKey,
      "basket.hold",
      input,
      async (tx) => {
        await this.access.live(tx, p, "pos.sales.create");
        const shift = await this.shift(
          tx,
          p,
          input.basket.shiftId,
          input.basket.terminalId,
        );
        if (input.basket.heldId) {
          const source = await tx.query(
            "UPDATE retail.held_baskets SET resumed_at=now() WHERE id=$1 AND organization_id=$2 AND cashier_id=$3 AND resumed_at IS NULL RETURNING id",
            [input.basket.heldId, p.organizationId, p.userId],
          );
          if (!source.length)
            throw new ConflictException("Source held basket already consumed");
        }
        const id = randomUUID();
        await tx.query(
          "INSERT INTO retail.held_baskets(id,organization_id,shift_id,cashier_id,label,basket) VALUES($1,$2,$3,$4,$5,$6)",
          [id, p.organizationId, shift.id, p.userId, input.label, input.basket],
        );
        await this.access.event(
          tx,
          p,
          shift.branch_id,
          shift.terminal_id,
          "pos.basket.held",
          id,
          requestId,
        );
        return { id };
      },
    );
  }
  held(p: IdentityContext) {
    return this.access.auth.store.query(
      'SELECT id,label,created_at AS "createdAt" FROM retail.held_baskets WHERE organization_id=$1 AND cashier_id=$2 AND resumed_at IS NULL ORDER BY created_at DESC LIMIT 50',
      [p.organizationId, p.userId],
    );
  }
  async resume(
    p: IdentityContext,
    id: string,
    requestId: string,
    location?: { terminalId: string; shiftId: string },
  ) {
    return this.access.auth.store.transaction("held:" + id, async (tx) => {
      await this.access.live(tx, p, "pos.sales.create");
      const [held] = await tx.query<{ basket: unknown; shift_id: string }>(
        "SELECT basket,shift_id FROM retail.held_baskets WHERE id=$1 AND organization_id=$2 AND cashier_id=$3 FOR UPDATE",
        [id, p.organizationId, p.userId],
      );
      if (!held) throw new NotFoundException();
      const basket = basketSchema.parse(held.basket);
      const shift = await this.shift(
        tx,
        p,
        location?.shiftId ?? held.shift_id,
        location?.terminalId ?? basket.terminalId,
      );
      const [source] = await tx.query<{ branch_id: string }>(
        "SELECT branch_id FROM retail.shifts WHERE id=$1",
        [held.shift_id],
      );
      if (!source || source.branch_id !== shift.branch_id)
        throw new ConflictException("Held basket belongs to another branch");
      await this.access.event(
        tx,
        p,
        shift.branch_id,
        shift.terminal_id,
        "pos.basket.resumed",
        id,
        requestId,
      );
      return {
        ...basket,
        terminalId: shift.terminal_id,
        shiftId: shift.id,
        heldId: id,
      };
    });
  }
  attempt(
    p: IdentityContext,
    input: z.infer<typeof paymentAttemptSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.idempotencyKey,
      "payment.attempt",
      input,
      async (tx) => {
        await this.access.live(tx, p, "pos.sales.create");
        const quote = await this.getQuote(tx, p, input.quoteId);
        await this.shift(tx, p, quote.shift_id, quote.terminal_id);
        if (
          fixed(input.amount) <= 0n ||
          fixed(input.amount) > fixed(quote.total)
        )
          throw new BadRequestException();
        const id = randomUUID(),
          result = this.payments.unavailable(input.method);
        await tx.query(
          "INSERT INTO retail.payment_attempts(id,organization_id,quote_id,method,amount,status,expires_at) VALUES($1,$2,$3,$4,$5,'unavailable',now()+interval '90 seconds')",
          [id, p.organizationId, quote.id, input.method, input.amount],
        );
        await this.access.event(
          tx,
          p,
          quote.branch_id,
          quote.terminal_id,
          "payments.attempt.unavailable",
          id,
          requestId,
        );
        return { id, method: input.method, amount: input.amount, ...result };
      },
    );
  }
  async payment(p: IdentityContext, id: string) {
    const [attempt] = await this.access.auth.store.query<{
      id: string;
      status: PaymentState;
      expires_at: Date;
      terminal_id: string;
      method: "card" | "qr";
      amount: string;
    }>(
      "SELECT a.*,q.terminal_id FROM retail.payment_attempts a JOIN retail.quotes q ON q.id=a.quote_id WHERE a.id=$1 AND a.organization_id=$2 AND q.cashier_id=$3",
      [id, p.organizationId, p.userId],
    );
    if (!attempt) throw new NotFoundException();
    await this.access.terminal(this.access.auth.store, p, attempt.terminal_id);
    const status = paymentStatus(attempt.status, attempt.expires_at);
    if (status === "timed_out")
      await this.access.auth.store.query(
        "UPDATE retail.payment_attempts SET status='timed_out' WHERE id=$1 AND status='pending'",
        [id],
      );
    return {
      id: attempt.id,
      status,
      method: attempt.method,
      amount: attempt.amount,
      message:
        status === "unavailable"
          ? this.payments.unavailable(attempt.method).message
          : status === "timed_out"
            ? "Payment timed out; reconciliation required before retrying"
            : "Payment status supplied by acquiring adapter",
    };
  }
}
