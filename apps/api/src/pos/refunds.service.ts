import { PosFault } from "./errors.js";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type {
  z,
  refundQuoteSchema,
  commitRefundSchema,
} from "@retail/validation";
import { CheckoutService } from "./checkout.service.js";
import type { IdentityContext } from "../identity/types.js";
import type { Sql } from "../identity/store.js";
import { decimal, fixed, refundAmount } from "./engine.js";
import type { PricedLine } from "./engine.js";
interface ReturnItem {
  lineId: string;
  productId: string;
  quantity: string;
  previousQuantity: string;
  previousAmount: string;
  amount: string;
}
interface ReturnQuote extends Record<string, unknown> {
  id: string;
  organization_id: string;
  sale_id: string;
  shift_id: string;
  cashier_id: string;
  items: ReturnItem[];
  amount: string;
  reason: string;
  restock: boolean;
  expires_at: Date;
  consumed_at: Date | null;
}
@Injectable()
export class RefundsService {
  constructor(@Inject(CheckoutService) readonly checkout: CheckoutService) {}
  async price(
    tx: Sql,
    p: IdentityContext,
    saleId: string,
    items: { lineId: string; quantity: string }[],
  ) {
    if (new Set(items.map((i) => i.lineId)).size !== items.length)
      throw new BadRequestException("Duplicate return lines");
    const output: ReturnItem[] = [];
    for (const item of [...items].sort((a, b) =>
      a.lineId.localeCompare(b.lineId),
    )) {
      const [line] = await tx.query<{
        product_id: string;
        quantity: string;
        returned_quantity: string;
        refunded_amount: string;
        total: string;
        snapshot: PricedLine;
      }>(
        "SELECT * FROM retail.sale_lines WHERE id=$1 AND sale_id=$2 AND organization_id=$3 FOR UPDATE",
        [item.lineId, saleId, p.organizationId],
      );
      if (!line) throw new NotFoundException();
      if (
        line.snapshot.unit === "each" &&
        fixed(item.quantity, 3) % 1000n !== 0n
      )
        throw new BadRequestException("Each items require whole quantities");
      let amount: string;
      try {
        amount = refundAmount(
          line.total,
          line.quantity,
          line.returned_quantity,
          line.refunded_amount,
          item.quantity,
        );
      } catch {
        throw new PosFault("POS_RETURN_LIMIT");
      }
      output.push({
        lineId: item.lineId,
        productId: line.product_id,
        quantity: item.quantity,
        previousQuantity: line.returned_quantity,
        previousAmount: line.refunded_amount,
        amount,
      });
    }
    return output;
  }
  async quote(p: IdentityContext, input: z.infer<typeof refundQuoteSchema>) {
    const a = this.checkout.access;
    return a.auth.store.transaction("shift:" + input.shiftId, async (tx) => {
      await a.live(tx, p, "pos.refunds.create");
      const shift = await this.checkout.shift(
        tx,
        p,
        input.shiftId,
        input.terminalId,
      );
      const [sale] = await tx.query<{
        total: string;
        cash_applied: string;
        branch_id: string;
      }>(
        "SELECT total::text,cash_applied::text,branch_id FROM retail.sales WHERE id=$1 AND organization_id=$2",
        [input.saleId, p.organizationId],
      );
      if (!sale || sale.branch_id !== shift.branch_id)
        throw new NotFoundException();
      if (fixed(sale.cash_applied) !== fixed(sale.total))
        throw new ConflictException(
          "External tender refunds require the original provider adapter; cash substitution is prohibited",
        );
      const items = await this.price(tx, p, input.saleId, input.items),
        amount = decimal(items.reduce((n, i) => n + fixed(i.amount), 0n));
      if (fixed(amount) <= 0n)
        throw new BadRequestException("No refundable value");
      const id = randomUUID(),
        expiresAt = new Date(Date.now() + 120000);
      await tx.query(
        "INSERT INTO retail.refund_quotes(id,organization_id,sale_id,shift_id,cashier_id,items,amount,reason,restock,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [
          id,
          p.organizationId,
          input.saleId,
          input.shiftId,
          p.userId,
          JSON.stringify(items),
          amount,
          input.reason,
          input.restock,
          expiresAt,
        ],
      );
      return {
        id,
        amount,
        expiresAt: expiresAt.toISOString(),
        approvalRequired: await this.checkout.requiresApproval(
          tx,
          p,
          "pos.refunds.create",
          amount,
        ),
      };
    }).catch((error: unknown) => {
      // Preserve the original error for diagnostics; the HTTP layer maps it to the
      // appropriate domain response. This also prevents an opaque 500 during native
      // acceptance runs when a persisted sale is not refund-eligible.
      console.error("refund quote failed", error);
      throw error;
    });
  }
  async get(tx: Sql, p: IdentityContext, id: string) {
    const [quote] = await tx.query<ReturnQuote>(
      "SELECT * FROM retail.refund_quotes WHERE id=$1 AND organization_id=$2 AND cashier_id=$3 FOR UPDATE",
      [id, p.organizationId, p.userId],
    );
    if (!quote) throw new NotFoundException();
    if (quote.consumed_at || quote.expires_at <= new Date())
      throw new ConflictException("Return quote expired or consumed");
    return quote;
  }
  payload(quote: ReturnQuote, terminalId: string) {
    return {
      quoteId: quote.id,
      saleId: quote.sale_id,
      items: quote.items,
      amount: quote.amount,
      reason: quote.reason,
      restock: quote.restock,
      terminalId,
    };
  }
  async approval(p: IdentityContext, id: string, requestId: string) {
    const a = this.checkout.access;
    return a.auth.store.transaction("refund-approval:" + id, async (tx) => {
      await a.live(tx, p, "pos.refunds.create");
      const quote = await this.get(tx, p, id);
      const shift = await this.checkout.shift(tx, p, quote.shift_id);
      return this.checkout.issueApproval(
        tx,
        p,
        "pos.refunds.create",
        id,
        shift.branch_id,
        quote.amount,
        this.payload(quote, shift.terminal_id),
        requestId,
        quote.expires_at,
      );
    });
  }
  commit(
    p: IdentityContext,
    input: z.infer<typeof commitRefundSchema>,
    requestId: string,
  ) {
    const a = this.checkout.access;
    return a.command(
      p,
      input.idempotencyKey,
      "refund.complete",
      input,
      async (tx) => {
        await a.live(tx, p, "pos.refunds.create");
        const quote = await this.get(tx, p, input.quoteId);
        const shift = await this.checkout.shift(tx, p, quote.shift_id);
        const terminal = await a.terminal(
          tx,
          p,
          shift.terminal_id,
          "pos.refunds.create",
        );
        const current = await this.price(tx, p, quote.sale_id, quote.items);
        for (let i = 0; i < current.length; i++) {
          const now = current[i],
            before = quote.items[i];
          if (
            !now ||
            !before ||
            now.previousQuantity !== before.previousQuantity ||
            now.previousAmount !== before.previousAmount ||
            now.amount !== before.amount
          )
            throw new ConflictException(
              "Another return changed the refundable balance; recalculate",
            );
        }
        const approval = await this.checkout.approvals.consume(
          tx,
          p,
          "pos.refunds.create",
          quote.id,
          shift.branch_id,
          this.payload(quote, shift.terminal_id),
          input.approvalId,
          quote.amount,
        );
        const totals = await this.checkout.totals(tx, shift.id);
        if (
          fixed(shift.opening_float) +
            fixed(totals.sales) -
            fixed(totals.refunds) +
            fixed(totals.cash_in) -
            fixed(totals.cash_out) <
          fixed(quote.amount)
        )
          throw new ConflictException("Insufficient expected cash in drawer");
        const id = randomUUID(),
          receiptNumber = await this.checkout.number(tx, p, terminal, "R");
        for (const item of quote.items)
          await tx.query(
            "UPDATE retail.sale_lines SET returned_quantity=returned_quantity+$2,refunded_amount=refunded_amount+$3 WHERE id=$1",
            [item.lineId, item.quantity, item.amount],
          );
        await this.checkout.inventory.returns(
          tx,
          p,
          shift.branch_id,
          quote.items,
          quote.sale_id,
          id,
          quote.restock,
          requestId,
        );
        const snapshot = {
          saleId: quote.sale_id,
          items: quote.items,
          amount: quote.amount,
          reason: quote.reason,
          restock: quote.restock,
          method: "cash",
        };
        await tx.query(
          "INSERT INTO retail.refunds(id,organization_id,sale_id,shift_id,cashier_id,quote_id,receipt_number,amount,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
          [
            id,
            p.organizationId,
            quote.sale_id,
            shift.id,
            p.userId,
            quote.id,
            receiptNumber,
            quote.amount,
            snapshot,
          ],
        );
        const [loyalty] = await tx.query<{
          id: string;
          customer_id: string;
          points: string;
          reversed_points: string;
          total: string;
          refunded: string;
        }>(
          "SELECT l.id,l.customer_id,l.points::text,l.reversed_points::text,s.total::text,(SELECT COALESCE(sum(amount),0)::text FROM retail.refunds r WHERE r.sale_id=s.id) AS refunded FROM retail.loyalty_ledger l JOIN retail.sales s ON s.id=l.sale_id WHERE l.sale_id=$1 FOR UPDATE OF l",
          [quote.sale_id],
        );
        const newLoyalty = await this.checkout.commerce.refund(
          tx,
          p,
          quote.sale_id,
          id,
        );
        if (loyalty && !newLoyalty) {
          const reversed =
              (BigInt(loyalty.points) * fixed(loyalty.refunded)) /
              fixed(loyalty.total),
            delta = reversed - BigInt(loyalty.reversed_points);
          await tx.query(
            "UPDATE retail.loyalty_ledger SET reversed_points=$2 WHERE id=$1",
            [loyalty.id, reversed.toString()],
          );
          if (
            !(await this.checkout.commerce.legacyRefund(
              tx,
              p,
              loyalty.customer_id,
              quote.sale_id,
              id,
            ))
          )
            await tx.query(
              "UPDATE retail.customers SET points=points-$2 WHERE id=$1",
              [loyalty.customer_id, delta.toString()],
            );
        }
        await tx.query(
          "UPDATE retail.refund_quotes SET consumed_at=now() WHERE id=$1",
          [quote.id],
        );
        await a.event(
          tx,
          p,
          shift.branch_id,
          shift.terminal_id,
          "pos.refund.completed",
          id,
          requestId,
          approval,
        );
        await a.outbox(tx, p, "pos.refund.completed", {
          refundId: id,
          saleId: quote.sale_id,
          receiptNumber,
        });
        return { id, receiptNumber, amount: quote.amount, method: "cash" };
      },
    );
  }
}
