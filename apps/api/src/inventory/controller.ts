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
  ApiCookieAuth,
  ApiHeader,
  ApiTags,
  type SchemaObject,
} from "@nestjs/swagger";
import {
  z,
  inventoryQuerySchema,
  inventoryBinSchema,
  inventorySiteSchema,
  inventoryUnitSchema,
  grnCreateSchema,
  grnReceiveSchema,
  inventoryEventSchema,
  transferCreateSchema,
  transferPickSchema,
  transferReceiveSchema,
  transferLossSchema,
  countCreateSchema,
  countCaptureSchema,
  inventoryPostSchema,
  adjustmentCreateSchema,
  inventoryMoveSchema,
  inventorySweepSchema,
  reorderSchema,
  replenishSchema,
  inventoryFoundSchema,
} from "@retail/validation";
import { Permissions, SessionAccess, StepUp } from "../identity/guard.js";
import { SchemaPipe } from "../identity/http-security.js";
import { IdentityModule } from "../identity/controller.js";
import type { IdentityRequest } from "../identity/types.js";
import { InventoryAccess } from "./access.js";
import { InventoryLedger } from "./ledger.js";
import { InventoryQueries } from "./queries.js";
import { ReceivingService } from "./receiving.js";
import { TransferService } from "./transfers.js";
import { InventoryControls } from "./controls.js";
import { ReplenishmentService } from "./replenishment.js";
const who = (r: IdentityRequest) => {
    if (!r.principal) throw new Error("Authenticated identity missing");
    return r.principal;
  },
  rid = (r: IdentityRequest) => r.correlationId ?? "missing-request-id",
  uuid = new ParseUUIDPipe();
const branchQuery = z.object({ branchId: z.uuid() }).strict(),
  productQuery = inventoryQuerySchema;
const reports = z
  .object({
    branchId: z.uuid(),
    type: z.enum([
      "valuation",
      "variance",
      "shrinkage",
      "tieout",
      "low-stock",
      "expiry",
    ]),
    days: z.coerce.number().int().min(0).max(365).default(30),
  })
  .strict();
const doc = (schema: z.ZodType) =>
  ApiBody({
    schema: z.toJSONSchema(schema, {
      target: "openapi-3.0",
      io: "input",
      unrepresentable: "any",
    }) as SchemaObject,
  });
@ApiTags("Inventory and warehouse")
@ApiCookieAuth()
@ApiHeader({
  name: "X-CSRF-Token",
  required: false,
  description:
    "Required for every POST; fetch /auth/csrf with cookies first. Exact trusted Origin is required.",
})
@Controller({ path: "inventory", version: "1" })
export class InventoryController {
  constructor(
    @Inject(InventoryQueries) readonly queries: InventoryQueries,
    @Inject(ReceivingService) readonly receiving: ReceivingService,
    @Inject(TransferService) readonly transfers: TransferService,
    @Inject(InventoryControls) readonly controls: InventoryControls,
    @Inject(ReplenishmentService) readonly replenishment: ReplenishmentService,
  ) {}
  @SessionAccess() @Get("branches") branches(@Req() r: IdentityRequest) {
    return this.queries.branches(who(r));
  }
  @Permissions("warehouse.transfers.create") @Get("directory") directory(
    @Req() r: IdentityRequest,
  ) {
    return this.queries.branches(who(r), true);
  }
  @SessionAccess() @Get("bins") bins(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(branchQuery)) q: z.infer<typeof branchQuery>,
  ) {
    return this.queries.bins(who(r), q.branchId);
  }
  @SessionAccess() @Get("products") products(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(productQuery)) q: z.infer<typeof productQuery>,
  ) {
    return this.queries.products(who(r), q);
  }
  @SessionAccess() @Get("stock") stock(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(inventoryQuerySchema))
    q: z.infer<typeof inventoryQuerySchema>,
  ) {
    return this.queries.stock(who(r), q);
  }
  @SessionAccess() @Get("movements") movements(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(inventoryQuerySchema))
    q: z.infer<typeof inventoryQuerySchema>,
  ) {
    return this.queries.movements(who(r), q);
  }
  @SessionAccess() @Get("dashboard") dashboard(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(branchQuery)) q: z.infer<typeof branchQuery>,
  ) {
    return this.queries.dashboard(who(r), q.branchId);
  }
  @SessionAccess() @Get("reports") report(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(reports)) q: z.infer<typeof reports>,
  ) {
    return this.queries.report(
      who(r),
      { branchId: q.branchId, days: q.days, q: "", limit: 100 },
      q.type,
    );
  }
  @SessionAccess() @Get("grns") grns(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(branchQuery)) q: z.infer<typeof branchQuery>,
  ) {
    return this.queries.documents(who(r), q.branchId, "grns");
  }
  @SessionAccess() @Get("grns/:id") grn(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
  ) {
    return this.receiving.get(who(r), id);
  }
  @Permissions("purchases.manage")
  @StepUp()
  @Post("grns")
  @doc(grnCreateSchema)
  grnCreate(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(grnCreateSchema)) b: z.infer<typeof grnCreateSchema>,
  ) {
    return this.receiving.create(who(r), b, rid(r));
  }
  @Permissions("purchases.approve")
  @StepUp()
  @Post("grns/:id/approve")
  @doc(inventoryEventSchema)
  grnApprove(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(inventoryEventSchema))
    b: z.infer<typeof inventoryEventSchema>,
  ) {
    return this.receiving.approve(who(r), id, b.sourceEvent, rid(r));
  }
  @Permissions("warehouse.transfers.create")
  @Post("grns/:id/receive")
  @doc(grnReceiveSchema)
  grnReceive(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(grnReceiveSchema)) b: z.infer<typeof grnReceiveSchema>,
  ) {
    return this.receiving.receive(who(r), id, b, rid(r));
  }
  @SessionAccess() @Get("transfers") transferList(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(branchQuery)) q: z.infer<typeof branchQuery>,
  ) {
    return this.queries.documents(who(r), q.branchId, "transfers");
  }
  @SessionAccess() @Get("transfers/:id") transfer(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
  ) {
    return this.transfers.get(who(r), id);
  }
  @Permissions("warehouse.transfers.create")
  @Post("transfers")
  @doc(transferCreateSchema)
  transferCreate(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(transferCreateSchema))
    b: z.infer<typeof transferCreateSchema>,
  ) {
    return this.transfers.create(who(r), b, rid(r));
  }
  @Permissions("warehouse.transfers.approve")
  @StepUp()
  @Post("transfers/:id/approve")
  @doc(inventoryEventSchema)
  transferApprove(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(inventoryEventSchema))
    b: z.infer<typeof inventoryEventSchema>,
  ) {
    return this.transfers.approve(who(r), id, b.sourceEvent, rid(r));
  }
  @Permissions("warehouse.transfers.create")
  @Post("transfers/:id/cancel")
  @doc(inventoryEventSchema)
  transferCancel(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(inventoryEventSchema))
    b: z.infer<typeof inventoryEventSchema>,
  ) {
    return this.transfers.cancel(who(r), id, b.sourceEvent, rid(r));
  }
  @Permissions("warehouse.transfers.create")
  @Post("transfers/:id/pick")
  @doc(transferPickSchema)
  transferPick(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(transferPickSchema))
    b: z.infer<typeof transferPickSchema>,
  ) {
    return this.transfers.pick(who(r), id, b, rid(r));
  }
  @Permissions("warehouse.transfers.create")
  @Post("transfers/:id/dispatch")
  @doc(inventoryEventSchema)
  transferDispatch(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(inventoryEventSchema))
    b: z.infer<typeof inventoryEventSchema>,
  ) {
    return this.transfers.dispatch(who(r), id, b.sourceEvent, rid(r));
  }
  @Permissions("warehouse.transfers.create")
  @Post("transfers/:id/receive")
  @doc(transferReceiveSchema)
  transferReceive(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(transferReceiveSchema))
    b: z.infer<typeof transferReceiveSchema>,
  ) {
    return this.transfers.receive(who(r), id, b, rid(r));
  }
  @Permissions("inventory.adjust")
  @StepUp()
  @Post("transfers/:id/loss")
  @doc(transferLossSchema)
  transferLoss(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(transferLossSchema))
    b: z.infer<typeof transferLossSchema>,
  ) {
    return this.controls.transferLoss(
      who(r),
      id,
      b.sourceEvent,
      b.reason,
      rid(r),
    );
  }
  @SessionAccess() @Get("counts") countList(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(branchQuery)) q: z.infer<typeof branchQuery>,
  ) {
    return this.queries.documents(who(r), q.branchId, "counts");
  }
  @SessionAccess() @Get("counts/:id") count(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
  ) {
    return this.controls.get(who(r), id, "count");
  }
  @Permissions("warehouse.transfers.create")
  @Post("counts")
  @doc(countCreateSchema)
  countCreate(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(countCreateSchema))
    b: z.infer<typeof countCreateSchema>,
  ) {
    return this.controls.createCount(who(r), b, rid(r));
  }
  @Permissions("warehouse.transfers.create")
  @Post("counts/:id/capture")
  @doc(countCaptureSchema)
  countCapture(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(countCaptureSchema))
    b: z.infer<typeof countCaptureSchema>,
  ) {
    return this.controls.capture(who(r), id, b, rid(r));
  }
  @Permissions("warehouse.transfers.create")
  @Post("counts/:id/submit")
  @doc(inventoryEventSchema)
  countSubmit(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(inventoryEventSchema))
    b: z.infer<typeof inventoryEventSchema>,
  ) {
    return this.controls.submitCount(who(r), id, b.sourceEvent, rid(r));
  }
  @Permissions("warehouse.transfers.create")
  @Post("counts/:id/cancel")
  @doc(inventoryEventSchema)
  countCancel(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(inventoryEventSchema))
    b: z.infer<typeof inventoryEventSchema>,
  ) {
    return this.controls.submitCount(who(r), id, b.sourceEvent, rid(r), true);
  }
  @Permissions("security.approvals.request")
  @Post("counts/:id/approval")
  @doc(inventoryEventSchema)
  countApproval(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(inventoryEventSchema))
    b: z.infer<typeof inventoryEventSchema>,
  ) {
    return this.controls.approval(who(r), id, "count", b.sourceEvent, rid(r));
  }
  @Permissions("warehouse.transfers.create")
  @Post("counts/:id/post")
  @doc(inventoryPostSchema)
  countPost(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(inventoryPostSchema))
    b: z.infer<typeof inventoryPostSchema>,
  ) {
    return this.controls.post(
      who(r),
      id,
      "count",
      b.sourceEvent,
      b.approvalId,
      rid(r),
    );
  }
  @SessionAccess() @Get("adjustments") adjustmentList(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(branchQuery)) q: z.infer<typeof branchQuery>,
  ) {
    return this.queries.documents(who(r), q.branchId, "adjustments");
  }
  @SessionAccess() @Get("adjustments/:id") adjustment(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
  ) {
    return this.controls.get(who(r), id, "adjustment");
  }
  @Permissions("inventory.adjust")
  @StepUp()
  @Post("adjustments")
  @doc(adjustmentCreateSchema)
  adjustmentCreate(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(adjustmentCreateSchema))
    b: z.infer<typeof adjustmentCreateSchema>,
  ) {
    return this.controls.createAdjustment(who(r), b, rid(r));
  }
  @Permissions("inventory.adjust")
  @StepUp()
  @Post("found")
  @doc(inventoryFoundSchema)
  found(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(inventoryFoundSchema))
    b: z.infer<typeof inventoryFoundSchema>,
  ) {
    return this.controls.found(who(r), b, rid(r));
  }
  @Permissions("inventory.adjust")
  @StepUp()
  @Post("adjustments/:id/approval")
  @doc(inventoryEventSchema)
  adjustmentApproval(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(inventoryEventSchema))
    b: z.infer<typeof inventoryEventSchema>,
  ) {
    return this.controls.approval(
      who(r),
      id,
      "adjustment",
      b.sourceEvent,
      rid(r),
    );
  }
  @Permissions("inventory.adjust")
  @StepUp()
  @Post("adjustments/:id/post")
  @doc(inventoryPostSchema)
  adjustmentPost(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Body(new SchemaPipe(inventoryPostSchema))
    b: z.infer<typeof inventoryPostSchema>,
  ) {
    return this.controls.post(
      who(r),
      id,
      "adjustment",
      b.sourceEvent,
      b.approvalId,
      rid(r),
    );
  }
  @Permissions("warehouse.transfers.create")
  @Post("damage")
  @doc(inventoryMoveSchema)
  damage(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(inventoryMoveSchema))
    b: z.infer<typeof inventoryMoveSchema>,
  ) {
    return this.controls.move(who(r), b, rid(r));
  }
  @Permissions("warehouse.transfers.create")
  @Post("expiry")
  @doc(inventorySweepSchema)
  expiry(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(inventorySweepSchema))
    b: z.infer<typeof inventorySweepSchema>,
  ) {
    return this.controls.quarantineExpired(who(r), b, rid(r));
  }
  @Permissions("settings.manage")
  @StepUp()
  @Post("sites")
  @doc(inventorySiteSchema)
  site(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(inventorySiteSchema))
    b: z.infer<typeof inventorySiteSchema>,
  ) {
    return this.receiving.configureSite(who(r), b, rid(r));
  }
  @Permissions("settings.manage")
  @StepUp()
  @Post("bins")
  @doc(inventoryBinSchema)
  binCreate(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(inventoryBinSchema))
    b: z.infer<typeof inventoryBinSchema>,
  ) {
    return this.receiving.configureBin(who(r), b, rid(r));
  }
  @Permissions("settings.manage")
  @StepUp()
  @Post("units")
  @doc(inventoryUnitSchema)
  unit(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(inventoryUnitSchema))
    b: z.infer<typeof inventoryUnitSchema>,
  ) {
    return this.receiving.configureUnit(who(r), b, rid(r));
  }
  @Permissions("inventory.adjust")
  @StepUp()
  @Post("reorder")
  @doc(reorderSchema)
  reorder(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(reorderSchema)) b: z.infer<typeof reorderSchema>,
  ) {
    return this.replenishment.rule(who(r), b, rid(r));
  }
  @SessionAccess() @Get("replenishments") replenishments(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(branchQuery)) q: z.infer<typeof branchQuery>,
  ) {
    return this.queries.documents(who(r), q.branchId, "replenishments");
  }
  @Permissions("warehouse.transfers.create")
  @Post("replenishments")
  @doc(replenishSchema)
  replenish(
    @Req() r: IdentityRequest,
    @Body(new SchemaPipe(replenishSchema)) b: z.infer<typeof replenishSchema>,
  ) {
    return this.replenishment.request(who(r), b, rid(r));
  }
}
@Module({
  imports: [IdentityModule],
  providers: [
    InventoryAccess,
    InventoryLedger,
    InventoryQueries,
    ReceivingService,
    TransferService,
    InventoryControls,
    ReplenishmentService,
  ],
  controllers: [InventoryController],
  exports: [InventoryLedger, InventoryAccess, ReceivingService],
})
export class InventoryModule {}
