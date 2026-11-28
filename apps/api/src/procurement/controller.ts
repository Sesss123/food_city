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
  BadRequestException,
} from "@nestjs/common";
import {
  ApiBody,
  ApiCookieAuth,
  ApiTags,
  type SchemaObject,
} from "@nestjs/swagger";
import {
  z,
  procurementCommands as schemas,
  procurementQuerySchema,
} from "@retail/validation";
import { SessionAccess, StepUp } from "../identity/guard.js";
import { SchemaPipe } from "../identity/http-security.js";
import type { IdentityRequest } from "../identity/types.js";
import { InventoryModule } from "../inventory/controller.js";
import { ProcurementBase } from "./base.js";
import { Suppliers } from "./suppliers.js";
import { PurchasingDocuments } from "./documents.js";
import { PurchasingAccounting } from "./accounting.js";
import { PurchasingQueries } from "./queries.js";
import { PostgresDocuments } from "./storage.js";
const uuid = new ParseUUIDPipe(),
  who = (r: IdentityRequest) => {
    if (!r.principal) throw new Error("Identity missing");
    return r.principal;
  },
  branch = z.object({ branchId: z.uuid() }).strict();
@ApiTags("Procurement and payables")
@ApiCookieAuth()
@Controller({ path: "procurement", version: "1" })
export class ProcurementController {
  constructor(
    @Inject(Suppliers) readonly suppliers: Suppliers,
    @Inject(PurchasingDocuments) readonly docs: PurchasingDocuments,
    @Inject(PurchasingAccounting) readonly accounting: PurchasingAccounting,
    @Inject(PurchasingQueries) readonly queries: PurchasingQueries,
  ) {}
  @SessionAccess() @Get("list/:kind") list(
    @Req() r: IdentityRequest,
    @Param("kind") kind: string,
    @Query(new SchemaPipe(procurementQuerySchema))
    q: z.infer<typeof procurementQuerySchema>,
  ) {
    if (!["suppliers", "documents", "agreements", "payables"].includes(kind))
      throw new BadRequestException();
    return this.queries.list(
      who(r),
      kind as "suppliers" | "documents" | "agreements" | "payables",
      q,
    );
  }
  @SessionAccess() @Get("suppliers/:id") supplier(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Query(new SchemaPipe(branch)) q: z.infer<typeof branch>,
  ) {
    return this.queries.supplier(who(r), id, q.branchId);
  }
  @SessionAccess() @Get("documents/:id") document(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
  ) {
    return this.queries.document(who(r), id);
  }
  @SessionAccess() @Get("files/:id") file(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
  ) {
    return this.accounting.file(who(r), id);
  }
  @SessionAccess() @Get("notifications") notifications(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(branch)) q: z.infer<typeof branch>,
  ) {
    return this.queries.notifications(who(r), q.branchId);
  }
  @SessionAccess() @Get("reports/:type") report(
    @Req() r: IdentityRequest,
    @Param("type") type: string,
    @Query(new SchemaPipe(branch)) q: z.infer<typeof branch>,
  ) {
    if (type !== "performance" && type !== "suggestions")
      throw new BadRequestException();
    return this.queries.report(who(r), q.branchId, type);
  }
  @SessionAccess()
  @StepUp()
  @Post("commands/:action")
  @ApiBody({
    schema: {
      anyOf: Object.values(schemas).map(
        (s) =>
          z.toJSONSchema(s, {
            target: "openapi-3.0",
            io: "input",
          }) as SchemaObject,
      ),
    },
  })
  command(
    @Req() r: IdentityRequest,
    @Param("action") action: string,
    @Body() body: unknown,
  ) {
    return this.execute(r, action, body);
  }
  @SessionAccess()
  @StepUp()
  @Post("documents/:id/:action")
  @ApiBody({
    schema: {
      anyOf: Object.values(schemas).map(
        (s) =>
          z.toJSONSchema(s, {
            target: "openapi-3.0",
            io: "input",
          }) as SchemaObject,
      ),
    },
  })
  documentCommand(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
    @Param("action") action: string,
    @Body() body: unknown,
  ) {
    if (
      ![
        "submit",
        "decide",
        "cancel",
        "delivery",
        "delivery-close",
        "match",
        "post",
        "settle",
        "upload",
        "pdf",
        "supplier",
      ].includes(action)
    )
      throw new BadRequestException();
    return this.execute(r, action, body, id);
  }
  execute(r: IdentityRequest, action: string, body: unknown, id?: string) {
    const p = who(r),
      request = r.correlationId ?? "missing-request-id";
    const parse = <T>(s: z.ZodType<T>) => {
      const result = s.safeParse(body);
      if (!result.success)
        throw new BadRequestException("Invalid procurement request");
      return result.data;
    };
    switch (action) {
      case "supplier":
        return this.suppliers.supplier(p, parse(schemas.supplier), request, id);
      case "contact":
        return this.suppliers.contact(p, parse(schemas.contact), request);
      case "agreement":
        return this.suppliers.agreement(p, parse(schemas.agreement), request);
      case "policy":
        return this.suppliers.policy(p, parse(schemas.policy), request);
      case "create":
        if (id) throw new BadRequestException();
        return this.docs.create(p, parse(schemas.create), request);
      default:
        if (!id) throw new BadRequestException("Document ID required");
        switch (action) {
          case "submit":
            return this.docs.submit(p, id, parse(schemas.submit), request);
          case "decide":
            return this.docs.decide(p, id, parse(schemas.decide), request);
          case "cancel":
            return this.docs.cancel(p, id, parse(schemas.cancel), request);
          case "delivery-close":
            return this.docs.closeDelivery(
              p,
              id,
              parse(schemas["delivery-close"]),
              request,
            );
          case "delivery":
            return this.docs.delivery(p, id, parse(schemas.delivery), request);
          case "match":
            return this.accounting.match(p, id, parse(schemas.match), request);
          case "post":
            return this.accounting.post(p, id, parse(schemas.post), request);
          case "settle":
            return this.accounting.settle(
              p,
              id,
              parse(schemas.settle),
              request,
            );
          case "upload":
            return this.accounting.upload(
              p,
              id,
              parse(schemas.upload),
              request,
            );
          case "pdf":
            return this.accounting.pdf(p, id, parse(schemas.pdf), request);
          default:
            throw new BadRequestException("Unknown procurement action");
        }
    }
  }
}
@Module({
  imports: [InventoryModule],
  providers: [
    ProcurementBase,
    Suppliers,
    PurchasingDocuments,
    PurchasingAccounting,
    PurchasingQueries,
    PostgresDocuments,
  ],
  controllers: [ProcurementController],
})
export class ProcurementModule {}
