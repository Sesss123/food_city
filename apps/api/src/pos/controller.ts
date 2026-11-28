import {CommerceRules} from '../commerce/rules.js';
import { InventoryModule } from "../inventory/controller.js";
import {
  Body,
  Controller,
  Get,
  Inject,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import {
  ApiBody,
  ApiHeader,
  ApiCookieAuth,
  ApiTags,
  type SchemaObject,
} from "@nestjs/swagger";
import {
  z,
  basketSchema,
  openShiftSchema,
  closeShiftSchema,
  cashMovementSchema,
  checkoutSchema,
  holdSchema,
  paymentAttemptSchema,
  offlineSaleSchema,
  posSearchSchema,
  refundQuoteSchema,
  commitRefundSchema,
  posApprovalSchema,
  productSetupSchema,
  productUpdateSchema,
  priceSetupSchema,
  categorySetupSchema,
  stockReceiptSchema,
  customerSetupSchema,
  couponSetupSchema,
  promotionSetupSchema,
  branchCatalogQuerySchema,
  branchCatalogMutationSchema,
  branchCatalogBulkSchema,
  productMasterSchema,
  productMasterQuerySchema,
  productMasterImportSchema,
  productMasterRequestSchema,
  productMasterRequestDecisionSchema,
  productMasterRequestResubmitSchema,
} from "@retail/validation";
import { ExternalWebhook, Permissions, StepUp } from "../identity/guard.js";
import { SchemaPipe } from "../identity/http-security.js";
import type { IdentityRequest } from "../identity/types.js";
import { IdentityModule } from "../identity/controller.js";
import { CheckoutService } from "./checkout.service.js";
import { SyncModule } from "../sync/controller.js";
import { CatalogService } from "./catalog.service.js";
import { RefundsService } from "./refunds.service.js";
import { PosAccess } from "./access.js";
import { PaymentRegistry } from "./payments.js";
import { PaymentWebhookService } from "./payment-webhooks.js";
import { randomUUID } from "node:crypto";
const principal = (r: IdentityRequest) => {
  if (!r.principal) throw new Error("Missing identity");
  return r.principal;
};
const rid = (r: IdentityRequest) => r.correlationId ?? "missing-request-id";
const idPipe = new ParseUUIDPipe();
const terminalQuery = z.object({ terminalId: z.uuid() }).strict();
const resumeSchema = z
  .object({ terminalId: z.uuid(), shiftId: z.uuid() })
  .strict();
const recoverSchema = z.object({ key: z.uuid() }).strict();
const lookupQuery = z
  .object({ terminalId: z.uuid(), code: z.string().min(1).max(64) })
  .strict();
const customerQuery = z
  .object({ terminalId: z.uuid(), q: z.string().trim().min(1).max(100) })
  .strict();
const branchSchema = z
  .object({
    code: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
    name: z.string().trim().min(1).max(200),
  })
  .strict();
const loyaltySchema = z
  .object({ spendPerPoint: z.string().regex(/^[1-9]\d{0,9}(\.\d{1,4})?$/) })
  .strict();
const doc = (schema: z.ZodType) =>
  ApiBody({
    schema: z.toJSONSchema(schema, {
      target: "openapi-3.0",
      io: "input",
      unrepresentable: "any",
    }) as SchemaObject,
  });
@ApiTags("POS checkout")
@ApiCookieAuth()
@ApiHeader({
  name: "X-CSRF-Token",
  required: false,
  description:
    "Required on every POST. Fetch /api/v1/auth/csrf with cookies first. Requests also require the exact trusted Origin.",
})
@Controller({ path: "pos", version: "1" })
export class PosController {
  constructor(
    @Inject(CheckoutService) readonly checkout: CheckoutService,
    @Inject(CatalogService) readonly catalog: CatalogService,
    @Inject(RefundsService) readonly refunds: RefundsService,
    private readonly webhooks: PaymentWebhookService,
  ) {}

  @ExternalWebhook()
  @Permissions("payments.webhooks.receive")
  @Post("payments/webhooks/:provider")
  webhook(
    @Param("provider") provider: string,
    @Req() request: IdentityRequest & { body: unknown; rawBody?: Buffer },
  ) {
    const raw = request.rawBody?.toString("utf8") ?? JSON.stringify(request.body);
    return this.webhooks.receive(
      provider.slice(0, 64), raw,
      request.header("x-payment-signature"),
      request.header("x-payment-timestamp"),
      request.body,
    );
  }
  @Permissions("pos.sales.create") @Get("terminals") terminals(
    @Req() r: IdentityRequest,
  ) {
    return this.catalog.terminals(principal(r));
  }
  @Permissions("pos.sales.create") @Get("capabilities") capabilities() {
    return {
      payments: this.checkout.payments.capabilities(),
      offline: { salesEnabled: false, synchronization: "online-only" },
      hardware: {
        keyboardScanner: true,
        browserPrint: true,
        bridge: "requires local pairing and configured device adapters",
      },
    };
  }
  @Permissions("pos.sales.create") @Get("products") products(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(posSearchSchema)) q: z.infer<typeof posSearchSchema>,
  ) {
    return this.catalog.search(principal(r), q);
  }
  @Permissions("pos.sales.create") @Get("lookup") lookup(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(lookupQuery)) q: z.infer<typeof lookupQuery>,
  ) {
    return this.catalog.search(
      principal(r),
      { terminalId: q.terminalId, q: "", limit: 1 },
      q.code,
    );
  }
  @Permissions("pos.sales.create") @Get("customers") customers(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(customerQuery)) q: z.infer<typeof customerQuery>,
  ) {
    return this.catalog.customers(principal(r), q.terminalId, q.q);
  }
  @Permissions("pos.sales.create") @Get("shifts/current") current(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(terminalQuery)) q: z.infer<typeof terminalQuery>,
  ) {
    return this.checkout.currentShift(principal(r), q.terminalId);
  }
  @Permissions("pos.sales.create") @Post("shifts") @doc(openShiftSchema) open(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(openShiftSchema)) b: z.infer<typeof openShiftSchema>,
  ) {
    return this.checkout.open(principal(r), b, rid(r));
  }
  @Permissions("pos.sales.create")
  @Get("shifts/:id/reconciliation")
  reconciliation(@Req() r: IdentityRequest, @Param("id", idPipe) id: string) {
    return this.checkout.reconciliation(principal(r), id);
  }
  @Permissions("pos.sales.create")
  @Post("shifts/:id/close")
  @doc(closeShiftSchema)
  close(
    @Req() r: IdentityRequest,
    @Param("id", idPipe) id: string,
    @Body(new SchemaPipe(closeShiftSchema)) b: z.infer<typeof closeShiftSchema>,
  ) {
    return this.checkout.close(principal(r), id, b, rid(r));
  }
  @Permissions("pos.voids.create")
  @StepUp()
  @Post("shifts/:id/cash")
  @doc(cashMovementSchema)
  cash(
    @Req() r: IdentityRequest,
    @Param("id", idPipe) id: string,
    @Body(new SchemaPipe(cashMovementSchema))
    b: z.infer<typeof cashMovementSchema>,
  ) {
    return this.checkout.cash(principal(r), id, b, rid(r));
  }
  @Permissions("pos.sales.create") @Post("quotes") @doc(basketSchema) quote(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(basketSchema)) b: z.infer<typeof basketSchema>,
  ) {
    return this.checkout.quote(principal(r), b);
  }
  @Permissions("security.approvals.request")
  @Post("approvals")
  @doc(posApprovalSchema)
  approval(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(posApprovalSchema))
    b: z.infer<typeof posApprovalSchema>,
  ) {
    return b.kind === "discount"
      ? this.checkout.approval(principal(r), b.quoteId, rid(r))
      : this.refunds.approval(principal(r), b.quoteId, rid(r));
  }
  @Permissions("pos.sales.create")
  @Post("checkout")
  @doc(checkoutSchema)
  checkoutSale(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(checkoutSchema)) b: z.infer<typeof checkoutSchema>,
  ) {
    return this.checkout.checkout(principal(r), b, rid(r));
  }
  @Permissions("pos.sales.create")
  @Post("checkout/recover")
  @doc(recoverSchema)
  recover(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(recoverSchema)) b: z.infer<typeof recoverSchema>,
  ) {
    return this.checkout.recover(principal(r), b.key);
  }
  @Permissions("pos.sales.read") @Get("receipts/:reference") receipt(
    @Req() r: IdentityRequest,
    @Param("reference") id: string,
  ) {
    return this.checkout.receipt(
      this.checkout.access.auth.store,
      principal(r),
      id.slice(0, 100),
    );
  }
  @Permissions("pos.sales.read") @Post("receipts/:reference/reprint") reprint(
    @Req() r: IdentityRequest,
    @Param("reference") id: string,
  ) {
    return this.checkout.reprint(principal(r), id.slice(0, 100), rid(r));
  }
  @Permissions("pos.sales.create") @Post("held") @doc(holdSchema) hold(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(holdSchema)) b: z.infer<typeof holdSchema>,
  ) {
    return this.checkout.hold(principal(r), b, rid(r));
  }
  @Permissions("pos.sales.create") @Get("held") held(
    @Req() r: IdentityRequest,
  ) {
    return this.checkout.held(principal(r));
  }
  @Permissions("pos.sales.create")
  @Post("held/:id/resume")
  @doc(resumeSchema)
  resume(
    @Req() r: IdentityRequest,
    @Param("id", idPipe) id: string,
    @Body(new SchemaPipe(resumeSchema)) b: z.infer<typeof resumeSchema>,
  ) {
    return this.checkout.resume(principal(r), id, rid(r), b);
  }
  @Permissions("pos.sales.create")
  @Post("payments")
  @doc(paymentAttemptSchema)
  attempt(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(paymentAttemptSchema))
    b: z.infer<typeof paymentAttemptSchema>,
  ) {
    return this.checkout.attempt(principal(r), b, rid(r));
  }
  @Permissions("pos.sales.create") @Get("payments/:id") payment(
    @Req() r: IdentityRequest,
    @Param("id", idPipe) id: string,
  ) {
    return this.checkout.payment(principal(r), id);
  }
  @Permissions("pos.sales.create")
  @Post("offline/sales")
  @doc(offlineSaleSchema)
  offlineSale(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(offlineSaleSchema)) b: z.infer<typeof offlineSaleSchema>,
  ) {
    return this.checkout.offlineSale(principal(r), b, rid(r));
  }
  @Permissions("pos.refunds.create")
  @StepUp()
  @Post("refunds/quotes")
  @doc(refundQuoteSchema)
  refundQuote(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(refundQuoteSchema))
    b: z.infer<typeof refundQuoteSchema>,
  ) {
    return this.refunds.quote(principal(r), b);
  }
  @Permissions("pos.refunds.create")
  @StepUp()
  @Post("refunds")
  @doc(commitRefundSchema)
  refund(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(commitRefundSchema))
    b: z.infer<typeof commitRefundSchema>,
  ) {
    return this.refunds.commit(principal(r), b, rid(r));
  }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/branches")
  @doc(branchSchema)
  async branch(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(branchSchema)) b: z.infer<typeof branchSchema>,
  ) {
    const p = principal(r);
    this.catalog.global(p);
    return this.checkout.access.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.checkout.access.live(tx, p, "settings.manage");
        const id = randomUUID();
        await tx.query(
          'INSERT INTO public."Branch"(id,"organizationId",code,name,"updatedAt") VALUES($1,$2,$3,$4,now())',
          [id, p.organizationId, b.code, b.name],
        );
        await this.checkout.access.auth.audit.append(
          tx,
          {
            organizationId: p.organizationId,
            actorId: p.userId,
            branchId: id,
            terminalId: null,
            requestId: rid(r),
          },
          "organization.branch.created",
          "branch",
          id,
        );
        return { id };
      },
    );
  }
  @Permissions("settings.manage")
  @StepUp()
  @Get("setup/categories")
  categories(@Req() r: IdentityRequest) { return this.catalog.categories(principal(r)); }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/categories")
  category(@Req() r: IdentityRequest, @Body(new SchemaPipe(categorySetupSchema)) b: z.infer<typeof categorySetupSchema>) { return this.catalog.category(principal(r), b, rid(r)); }
  @Permissions("settings.manage")
  @StepUp()
  @Get("setup/branches/:branchId/catalog")
  branchCatalog(
    @Req() r: IdentityRequest,
    @Param("branchId", idPipe) branchId: string,
    @Query(new SchemaPipe(branchCatalogQuerySchema)) q: z.infer<typeof branchCatalogQuerySchema>,
  ) { return this.catalog.branchCatalog(principal(r), branchId, q.q); }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/branches/:branchId/catalog")
  @doc(branchCatalogMutationSchema)
  branchCatalogMutation(
    @Req() r: IdentityRequest,
    @Param("branchId", idPipe) branchId: string,
    @Body(new SchemaPipe(branchCatalogMutationSchema)) b: z.infer<typeof branchCatalogMutationSchema>,
  ) { return this.catalog.setBranchCatalog(principal(r), branchId, b.productId, b.active, rid(r)); }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/branches/:branchId/catalog/bulk")
  @doc(branchCatalogBulkSchema)
  branchCatalogBulk(
    @Req() r: IdentityRequest,
    @Param("branchId", idPipe) branchId: string,
    @Body(new SchemaPipe(branchCatalogBulkSchema)) b: z.infer<typeof branchCatalogBulkSchema>,
  ) { return this.catalog.bulkBranchCatalog(principal(r), branchId, b.productIds, b.active, rid(r)); }
  @Permissions("security.audit.read")
  @Get("setup/branches/:branchId/catalog/audit")
  branchCatalogAudit(@Req() r: IdentityRequest, @Param("branchId", idPipe) branchId: string) {
    return this.catalog.branchCatalogAudit(principal(r), branchId);
  }
  @Permissions("settings.manage")
  @StepUp()
  @Get("setup/product-master")
  productMaster(@Req() r: IdentityRequest, @Query(new SchemaPipe(productMasterQuerySchema)) q: z.infer<typeof productMasterQuerySchema>) { return this.catalog.productMasterSearch(principal(r), q.q); }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/product-master")
  @doc(productMasterSchema)
  productMasterCreate(@Req() r: IdentityRequest, @Body(new SchemaPipe(productMasterSchema)) b: z.infer<typeof productMasterSchema>) { return this.catalog.productMasterCreate(principal(r), b, rid(r)); }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/product-master/import")
  @doc(productMasterImportSchema)
  productMasterImport(@Req() r: IdentityRequest, @Body(new SchemaPipe(productMasterImportSchema)) b: z.infer<typeof productMasterImportSchema>) { return this.catalog.importProductMaster(principal(r), b, rid(r)); }
  @Permissions("settings.manage") @Get("setup/product-master/requests") productMasterRequests(@Req() r: IdentityRequest) { return this.catalog.productMasterRequests(principal(r)); }
  @Permissions("security.approvals.approve") @Get("setup/product-master/reviewer/requests") platformProductMasterRequests(@Req() r: IdentityRequest, @Query("status") status?: string) { return this.catalog.platformProductMasterRequests(principal(r), status ?? "PENDING"); }
  @Permissions("settings.manage") @StepUp() @Post("setup/product-master/requests") productMasterRequest(@Req() r: IdentityRequest, @Body(new SchemaPipe(productMasterRequestSchema)) b: z.infer<typeof productMasterRequestSchema>) { return this.catalog.productMasterRequest(principal(r), b, rid(r)); }
  @Permissions("security.approvals.approve") @StepUp() @Post("setup/product-master/requests/:id/decision") productMasterDecision(@Req() r: IdentityRequest, @Param("id", idPipe) id: string, @Body(new SchemaPipe(productMasterRequestDecisionSchema)) b: z.infer<typeof productMasterRequestDecisionSchema>) { return this.catalog.decideProductMasterRequest(principal(r), id, b, rid(r)); }
  @Permissions("settings.manage") @StepUp() @Post("setup/product-master/requests/:id/resubmit") productMasterResubmit(@Req() r: IdentityRequest, @Param("id", idPipe) id: string, @Body(new SchemaPipe(productMasterRequestResubmitSchema)) b: z.infer<typeof productMasterRequestResubmitSchema>) { return this.catalog.resubmitProductMasterRequest(principal(r), id, b, rid(r)); }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/products")
  @doc(productSetupSchema)
  product(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(productSetupSchema))
    b: z.infer<typeof productSetupSchema>,
  ) {
    return this.catalog.product(principal(r), b, rid(r));
  }
  @Permissions("settings.manage") @StepUp() @Post("setup/products/:id/update")
  updateProduct(@Param("id", idPipe) id: string, @Req() r: IdentityRequest, @Body(new SchemaPipe(productUpdateSchema)) b: z.infer<typeof productUpdateSchema>) {
    return this.catalog.updateProduct(principal(r), { ...b, id }, rid(r));
  }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/prices")
  @doc(priceSetupSchema)
  price(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(priceSetupSchema)) b: z.infer<typeof priceSetupSchema>,
  ) {
    return this.catalog.price(principal(r), b, rid(r));
  }
  @Permissions("inventory.adjust")
  @StepUp()
  @Post("setup/stock-receipts")
  @doc(stockReceiptSchema)
  stock(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(stockReceiptSchema))
    b: z.infer<typeof stockReceiptSchema>,
  ) {
    return this.catalog.stock(principal(r), b, rid(r));
  }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/customers")
  @doc(customerSetupSchema)
  customer(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(customerSetupSchema))
    b: z.infer<typeof customerSetupSchema>,
  ) {
    return this.catalog.customer(principal(r), b, rid(r));
  }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/coupons")
  @doc(couponSetupSchema)
  coupon(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(couponSetupSchema))
    b: z.infer<typeof couponSetupSchema>,
  ) {
    return this.catalog.coupon(principal(r), b, rid(r));
  }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/promotions")
  @doc(promotionSetupSchema)
  promotion(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(promotionSetupSchema))
    b: z.infer<typeof promotionSetupSchema>,
  ) {
    return this.catalog.promotion(principal(r), b, rid(r));
  }
  @Permissions("settings.manage")
  @StepUp()
  @Post("setup/loyalty-policy")
  @doc(loyaltySchema)
  async loyaltyPolicy(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(loyaltySchema)) b: z.infer<typeof loyaltySchema>,
  ) {
    const p = principal(r);
    this.catalog.global(p);
    return this.checkout.access.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.checkout.access.live(tx, p, "settings.manage");
        await tx.query(
          "INSERT INTO retail.loyalty_policy(organization_id,spend_per_point) VALUES($1,$2) ON CONFLICT(organization_id) DO UPDATE SET spend_per_point=excluded.spend_per_point",
          [p.organizationId, b.spendPerPoint],
        );
        await this.checkout.access.auth.audit.append(
          tx,
          {
            organizationId: p.organizationId,
            actorId: p.userId,
            branchId: null,
            terminalId: null,
            requestId: rid(r),
          },
          "loyalty.policy.updated",
          "organization",
          p.organizationId,
        );
        return { updated: true };
      },
    );
  }
}
@Module({
  imports: [IdentityModule, InventoryModule, SyncModule],
  providers: [
    CommerceRules,
    PosAccess,
    PaymentRegistry,
    PaymentWebhookService,
    CatalogService,
    CheckoutService,
    RefundsService,
  ],
  controllers: [PosController],
})
export class PosModule {}
