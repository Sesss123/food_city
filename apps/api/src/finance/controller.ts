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
  financeCommands as schemas,
  financeQuery,
  type FinanceCommand,
} from "@retail/validation";
import { SessionAccess, StepUp } from "../identity/guard.js";
import { SchemaPipe } from "../identity/http-security.js";
import type { IdentityRequest } from "../identity/types.js";
import { InventoryModule } from "../inventory/controller.js";
import { FinanceService } from "./service.js";
import { FinanceQueries } from "./queries.js";
import { CommerceRules } from "../commerce/rules.js";
import { CommerceManagement } from "../commerce/management.js";
const uuid = new ParseUUIDPipe(),
  principal = (r: IdentityRequest) => {
    if (!r.principal) throw new Error("Identity missing");
    return r.principal;
  };
@ApiTags("Accounting, loyalty and campaigns")
@ApiCookieAuth()
@Controller({ path: "finance", version: "1" })
export class FinanceController {
  @SessionAccess() @Get("branches") branches(@Req() r: IdentityRequest) {
    return this.queries.branches(principal(r));
  }
  @SessionAccess() @Get("products") products(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(financeQuery)) q: z.infer<typeof financeQuery>,
  ) {
    return this.queries.products(principal(r), q);
  }
  constructor(
    @Inject(FinanceService) readonly service: FinanceService,
    @Inject(FinanceQueries) readonly queries: FinanceQueries,
    @Inject(CommerceManagement) readonly commerce: CommerceManagement,
  ) {}
  @SessionAccess() @Get("list/:kind") list(
    @Req() r: IdentityRequest,
    @Param("kind") kind: string,
    @Query(new SchemaPipe(financeQuery)) q: z.infer<typeof financeQuery>,
  ) {
    return this.queries.list(principal(r), kind, q);
  }
  @SessionAccess() @Get("journals/:id") journal(
    @Req() r: IdentityRequest,
    @Param("id", uuid) id: string,
  ) {
    return this.queries.journal(principal(r), id);
  }
  @SessionAccess() @Get("customer") customer(
    @Req() r: IdentityRequest,
    @Query(new SchemaPipe(financeQuery)) q: z.infer<typeof financeQuery>,
  ) {
    return this.queries.customer(principal(r), q);
  }
  @SessionAccess() @Get("reports/:type") report(
    @Req() r: IdentityRequest,
    @Param("type") type: string,
    @Query(new SchemaPipe(financeQuery)) q: z.infer<typeof financeQuery>,
  ) {
    return this.queries.report(principal(r), type, q);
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
    return this.execute(r, action, body, id);
  }
  execute(r: IdentityRequest, action: string, body: unknown, id?: string) {
    if (!Object.hasOwn(schemas, action))
      throw new BadRequestException("Unknown finance action");
    const schema = schemas[action as FinanceCommand],
      parsed = schema.safeParse(body);
    if (!parsed.success)
      throw new BadRequestException("Invalid financial request");
    const p = principal(r),
      request = r.correlationId ?? "missing-request-id";
    switch (action) {
      case "account":
        return this.service.account(p, schemas.account.parse(body), request);
      case "period":
        return this.service.period(p, schemas.period.parse(body), request);
      case "profile":
        return this.service.profile(p, schemas.profile.parse(body), request);
      case "journal":
        return this.service.journal(p, schemas.journal.parse(body), request);
      case "credit-limit":
        return this.service.credit(
          p,
          schemas["credit-limit"].parse(body),
          request,
        );
      case "journal-post":
        if (!id) throw new BadRequestException();
        return this.service.post(
          p,
          id,
          schemas["journal-post"].parse(body),
          request,
        );
      case "journal-cancel":
        if (!id) throw new BadRequestException();
        return this.service.cancel(
          p,
          id,
          schemas["journal-cancel"].parse(body),
          request,
        );
      case "reverse":
        if (!id) throw new BadRequestException();
        return this.service.reverse(
          p,
          id,
          schemas.reverse.parse(body),
          request,
        );
      case "period-close":
      case "period-reopen":
      case "period-decide":
        if (!id) throw new BadRequestException();
        return this.service.periodAction(
          p,
          id,
          action === "period-close"
            ? "close"
            : action === "period-reopen"
              ? "reopen"
              : "decide",
          parsed.data as {
            branchId: string;
            sourceEvent: string;
            reason: string;
            approved?: boolean;
          },
          request,
        );
      default:
        return this.commerce.configure(
          p,
          action as FinanceCommand,
          parsed.data,
          request,
        );
    }
  }
}
@Module({
  imports: [InventoryModule],
  providers: [
    FinanceService,
    FinanceQueries,
    CommerceRules,
    CommerceManagement,
  ],
  controllers: [FinanceController],
})
export class FinanceModule {}
