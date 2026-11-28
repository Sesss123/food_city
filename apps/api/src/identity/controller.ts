import { ApiHeader } from "@nestjs/swagger";
import { ResetMail } from "./mail.js";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Patch,
  Query,
  Req,
  Res,
  Module,
} from "@nestjs/common";
import {
  ApiCookieAuth,
  ApiOperation,
  ApiTags,
  ApiBody,
  ApiCreatedResponse,
  type SchemaObject,
} from "@nestjs/swagger";
import type { Response } from "express";
import { z } from "@retail/validation";
import {
  approvalDecisionSchema,
  approvalRequestSchema,
  approvalUseSchema,
  branchSchema,
  branchUpdateSchema,
  assignmentSchema,
  deviceSchema,
  factorSchema,
  forgotSchema,
  loginSchema,
  mfaEnrollmentResponseSchema,
  recoveryCodesResponseSchema,
  pageSchema,
  pairSchema,
  policySchema,
  resetSchema,
  roleSchema,
  stepUpSchema,
  userSchema,
  userProfileUpdateSchema,
  type ApprovalRequestInput,
  type LoginInput,
  type ResetInput,
  type StepUpInput,
} from "@retail/validation";
import { AuthService } from "./auth.service.js";
import {
  Public,
  EnrollmentAccess,
  Permissions,
  SessionAccess,
  StepUp,
} from "./guard.js";
import { SchemaPipe, issueCsrf } from "./http-security.js";
import { type IdentityRequest, type IdentityContext } from "./types.js";
import { Approvals } from "./approvals.js";
import { Management } from "./management.js";
import { IdentityStore } from "./store.js";
import { Passwords } from "./passwords.js";
import { Audit } from "./audit.js";
import { Throttle } from "./http-security.js";
import { permissionCodes } from "./catalog.js";
const enrollmentSchema = z
  .object({ password: z.string().min(1).max(128) })
  .strict();
const terminalSchema = z
  .object({
    branchId: z.uuid(),
    code: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
  })
  .strict();
const auditKeyTransitionSchema = z.object({ previousKeyId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), reason: z.string().trim().min(8).max(256) }).strict();
const who = (req: IdentityRequest): IdentityContext => {
  if (!req.principal) throw new Error("Authenticated principal missing");
  return req.principal;
};
const requestId = (req: IdentityRequest) =>
  req.correlationId ?? "missing-request-id";
@ApiTags("Authentication")
@Controller({ path: "auth", version: "1" })
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}
  @Public()
  @Get("csrf")
  @ApiOperation({
    summary:
      "Obtain a CSRF token; cookie is HttpOnly and response must never be cached",
  })
  csrf(@Req() req: IdentityRequest, @Res({ passthrough: true }) res: Response) {
    return issueCsrf(req, res);
  }
  @Public()
  @Post("login")
  @CsrfDoc()
  @payloadDoc(loginSchema)
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Password login; returns branch selection or MFA challenge without issuing authority prematurely",
  })
  login(
    @Body(new SchemaPipe(loginSchema)) body: LoginInput,
    @Req() req: IdentityRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.login(body, req, res, requestId(req));
  }
  @Public()
  @Post("mfa/challenge")
  @CsrfDoc()
  @payloadDoc(factorSchema)
  @HttpCode(200)
  challenge(
    @Body(new SchemaPipe(factorSchema)) body: z.infer<typeof factorSchema>,
    @Req() req: IdentityRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.challenge(body.code, req, res, requestId(req));
  }
  @Public() @Post("refresh") @CsrfDoc() @HttpCode(200) refresh(
    @Req() req: IdentityRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.refresh(req, res, requestId(req));
  }
  @Public() @Post("logout") @CsrfDoc() @HttpCode(200) logout(
    @Req() req: IdentityRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.logout(req, res, requestId(req));
  }
  @Public()
  @Post("forgot-password")
  @CsrfDoc()
  @payloadDoc(forgotSchema)
  @HttpCode(202)
  forgot(
    @Body(new SchemaPipe(forgotSchema)) body: z.infer<typeof forgotSchema>,
    @Req() req: IdentityRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.forgot(
      body.organization,
      body.email,
      req,
      res,
      requestId(req),
    );
  }
  @Public()
  @Post("reset-password")
  @CsrfDoc()
  @payloadDoc(resetSchema)
  @HttpCode(200)
  reset(
    @Body(new SchemaPipe(resetSchema)) body: ResetInput,
    @Req() req: IdentityRequest,
  ) {
    return this.auth.reset(body, requestId(req));
  }
  @Public()
  @Post("pair-device")
  @CsrfDoc()
  @payloadDoc(pairSchema)
  @HttpCode(200)
  pair(
    @Body(new SchemaPipe(pairSchema)) body: z.infer<typeof pairSchema>,
    @Req() req: IdentityRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.pair(body.credential, req, res);
  }
  @SessionAccess() @ApiCookieAuth() @EnrollmentAccess() @Get("me") me(
    @Req() req: IdentityRequest,
  ) {
    return who(req);
  }
  @SessionAccess()
  @ApiCookieAuth()
  @EnrollmentAccess()
  @Get("offline-policy")
  offline() {
    return {
      authenticationEnabled: false,
      privilegedAccessSeconds: 0,
      cachedPermissionsAuthorizeMutations: false,
    };
  }
  @SessionAccess()
  @ApiCookieAuth()
  @Post("step-up")
  @CsrfDoc()
  @payloadDoc(stepUpSchema)
  @HttpCode(200)
  stepUp(
    @Body(new SchemaPipe(stepUpSchema)) body: StepUpInput,
    @Req() req: IdentityRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.stepUp(body, who(req), req, res, requestId(req));
  }
  @SessionAccess()
  @ApiCookieAuth()
  @EnrollmentAccess()
  @Post("mfa/enroll")
  @CsrfDoc()
  @payloadDoc(enrollmentSchema)
  @ApiCreatedResponse({
    schema: z.toJSONSchema(mfaEnrollmentResponseSchema, {
      target: "openapi-3.0",
    }) as SchemaObject,
  })
  enroll(
    @Body(new SchemaPipe(enrollmentSchema))
    body: z.infer<typeof enrollmentSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.auth.startMfa(body.password, who(req), requestId(req));
  }
  @SessionAccess()
  @ApiCookieAuth()
  @EnrollmentAccess()
  @Post("mfa/confirm")
  @CsrfDoc()
  @payloadDoc(factorSchema)
  @ApiCreatedResponse({
    schema: z.toJSONSchema(recoveryCodesResponseSchema, {
      target: "openapi-3.0",
    }) as SchemaObject,
  })
  async confirm(
    @Body(new SchemaPipe(factorSchema)) body: z.infer<typeof factorSchema>,
    @Req() req: IdentityRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.confirmMfa(
      body.code,
      who(req),
      requestId(req),
    );
    await this.auth.refresh(req, res, requestId(req));
    return result;
  }
  @SessionAccess()
  @ApiCookieAuth()
  @StepUp()
  @Post("mfa/recovery-codes")
  @CsrfDoc()
  recovery(@Req() req: IdentityRequest) {
    return this.auth.regenerateRecovery(who(req), requestId(req));
  }
  @SessionAccess()
  @ApiCookieAuth()
  @EnrollmentAccess()
  @Get("sessions")
  sessions(@Req() req: IdentityRequest) {
    return this.auth.sessions(who(req));
  }
  @SessionAccess()
  @ApiCookieAuth()
  @EnrollmentAccess()
  @Post("sessions/:id/revoke")
  @CsrfDoc()
  revoke(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Req() req: IdentityRequest,
  ) {
    return this.auth.revokeSession(id, who(req), requestId(req));
  }
}
@ApiTags("Security administration")
@ApiCookieAuth()
@Controller({ path: "security", version: "1" })
export class SecurityController {
  constructor(
    @Inject(Management) private readonly management: Management,
    @Inject(Approvals) private readonly approvals: Approvals,
    @Inject(Audit) private readonly audit: Audit,
  ) {}
  @Permissions("settings.manage") @Get("branches") branches(@Req() req: IdentityRequest) {
    return this.management.branches(who(req));
  }
  @Permissions("settings.manage") @Get("readiness") readiness(@Req() req: IdentityRequest) {
    return this.management.readiness(who(req));
  }
  @Permissions("settings.manage") @StepUp() @Post("branches") @CsrfDoc() @payloadDoc(branchSchema)
  createBranch(@Body(new SchemaPipe(branchSchema)) body: z.infer<typeof branchSchema>, @Req() req: IdentityRequest) {
    return this.management.createBranch(who(req), body, requestId(req));
  }
  @Permissions("settings.manage") @StepUp() @Patch("branches/:id") @CsrfDoc() @payloadDoc(branchUpdateSchema)
  updateBranch(@Param("id", ParseUUIDPipe) id: string, @Body(new SchemaPipe(branchUpdateSchema)) body: z.infer<typeof branchUpdateSchema>, @Req() req: IdentityRequest) {
    return this.management.updateBranch(who(req), { ...body, id }, requestId(req));
  }
  @Permissions("staff.read") @Get("users") users(
    @Query(new SchemaPipe(pageSchema)) page: z.infer<typeof pageSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.users(who(req), page.limit, page.offset);
  }
  @Permissions("staff.manage")
  @StepUp()
  @Post("users")
  @CsrfDoc()
  @payloadDoc(userSchema)
  createUser(
    @Body(new SchemaPipe(userSchema)) body: z.infer<typeof userSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.createUser(who(req), body, requestId(req));
  }
  @Permissions("staff.manage")
  @StepUp()
  @Post("users/:id/disable")
  @CsrfDoc()
  @payloadDoc(approvalUseSchema)
  disable(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new SchemaPipe(approvalUseSchema))
    body: z.infer<typeof approvalUseSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.disable(
      who(req),
      id,
      body.approvalId,
      requestId(req),
    );
  }
  @Permissions("staff.manage") @StepUp() @Patch("users/:id") @CsrfDoc() @payloadDoc(userProfileUpdateSchema)
  updateProfile(@Param("id", new ParseUUIDPipe()) id: string, @Body(new SchemaPipe(userProfileUpdateSchema)) body: z.infer<typeof userProfileUpdateSchema>, @Req() req: IdentityRequest) {
    return this.management.updateUserProfile(who(req), id, body, requestId(req));
  }
  @Permissions("security.roles.read") @Get("roles") roles(
    @Req() req: IdentityRequest,
  ) {
    return this.management.roles(who(req));
  }
  @Permissions("security.roles.manage")
  @StepUp()
  @Post("roles")
  @CsrfDoc()
  @payloadDoc(roleSchema)
  createRole(
    @Body(new SchemaPipe(roleSchema)) body: z.infer<typeof roleSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.createRole(who(req), body, requestId(req));
  }
  @Permissions("security.roles.read") @Get("permissions") permissions() {
    return permissionCodes;
  }
  @Permissions("security.roles.manage")
  @StepUp()
  @Post("users/:id/roles")
  @CsrfDoc()
  @payloadDoc(assignmentSchema)
  assign(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new SchemaPipe(assignmentSchema))
    body: z.infer<typeof assignmentSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.assign(who(req), id, body, requestId(req));
  }
  @SessionAccess() @Get("devices") devices(@Req() req: IdentityRequest) {
    return this.management.devices(who(req));
  }
  @SessionAccess() @Post("devices/:id/self-revoke") @CsrfDoc() selfRevoke(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Req() req: IdentityRequest,
  ) {
    return this.management.revokeOwnDevice(who(req), id, requestId(req));
  }
  @Permissions("security.roles.manage")
  @StepUp()
  @Post("assignments/:id/revoke")
  @CsrfDoc()
  @payloadDoc(approvalUseSchema)
  revokeAssignment(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new SchemaPipe(approvalUseSchema))
    body: z.infer<typeof approvalUseSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.revokeAssignment(
      who(req),
      id,
      body.approvalId,
      requestId(req),
    );
  }
  @Permissions("security.devices.read") @Get("terminals") terminals(
    @Req() req: IdentityRequest,
  ) {
    return this.management.terminals(who(req));
  }
  @Permissions("security.devices.manage")
  @StepUp()
  @Post("terminals")
  @CsrfDoc()
  @payloadDoc(terminalSchema)
  terminal(
    @Body(new SchemaPipe(terminalSchema)) body: z.infer<typeof terminalSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.createTerminal(
      who(req),
      body.branchId,
      body.code,
      requestId(req),
    );
  }
  @Permissions("security.devices.manage")
  @StepUp()
  @Post("terminals/:id/status")
  @CsrfDoc()
  updateTerminalStatus(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new SchemaPipe(z.object({ active: z.boolean() }).strict())) body: { active: boolean },
    @Req() req: IdentityRequest,
  ) {
    return this.management.updateTerminalStatus(who(req), id, body.active, requestId(req));
  }
  @Permissions("security.devices.manage") @StepUp() @Patch("terminals/:id") @CsrfDoc()
  @payloadDoc(terminalSchema.pick({ code: true }))
  updateTerminalCode(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new SchemaPipe(terminalSchema.pick({ code: true }))) body: { code: string },
    @Req() req: IdentityRequest,
  ) {
    return this.management.updateTerminalCode(who(req),id,body.code,requestId(req));
  }
  @Permissions("security.devices.manage")
  @StepUp()
  @Post("devices")
  @CsrfDoc()
  @payloadDoc(deviceSchema)
  register(
    @Body(new SchemaPipe(deviceSchema)) body: z.infer<typeof deviceSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.register(who(req), body, requestId(req));
  }
  @Permissions("security.devices.manage")
  @StepUp()
  @Post("devices/:id/revoke")
  @CsrfDoc()
  @payloadDoc(approvalUseSchema)
  revokeDevice(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new SchemaPipe(approvalUseSchema))
    body: z.infer<typeof approvalUseSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.revokeDevice(
      who(req),
      id,
      body.approvalId,
      requestId(req),
    );
  }
  @Permissions("security.approvals.request")
  @StepUp()
  @Post("approvals")
  @CsrfDoc()
  @payloadDoc(approvalRequestSchema)
  request(
    @Body(new SchemaPipe(approvalRequestSchema)) body: ApprovalRequestInput,
    @Req() req: IdentityRequest,
  ) {
    return this.approvals.request(who(req), body, requestId(req));
  }
  @SessionAccess() @Get("approvals") approvalsList(
    @Req() req: IdentityRequest,
  ) {
    return this.approvals.list(who(req));
  }
  @Permissions("security.approvals.approve")
  @StepUp()
  @Post("approvals/:id/decision")
  @CsrfDoc()
  @payloadDoc(approvalDecisionSchema)
  decide(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new SchemaPipe(approvalDecisionSchema))
    body: z.infer<typeof approvalDecisionSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.approvals.decide(who(req), id, body.approve, requestId(req));
  }
  @Permissions("security.policies.manage") @Get("policies") policies(
    @Req() req: IdentityRequest,
  ) {
    return this.management.policies(who(req));
  }
  @Permissions("security.policies.manage")
  @StepUp()
  @Post("policies")
  @CsrfDoc()
  @payloadDoc(policySchema)
  policy(
    @Body(new SchemaPipe(policySchema)) body: z.infer<typeof policySchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.updatePolicy(who(req), body, requestId(req));
  }
  @Permissions("security.audit.read") @Get("audit") records(
    @Query(new SchemaPipe(pageSchema)) page: z.infer<typeof pageSchema>,
    @Req() req: IdentityRequest,
  ) {
    return this.management.audit(who(req), page.limit, page.offset);
  }
  @Permissions("security.audit.verify") @StepUp() @Get("audit/verify") verify(
    @Req() req: IdentityRequest,
  ) {
    const p = who(req);
    this.approvals.global(p, "security.audit.verify");
    return this.audit.verify(p.organizationId);
  }
  @Permissions("security.audit.verify") @StepUp() @Post("audit/key-rotation") @CsrfDoc() @payloadDoc(auditKeyTransitionSchema)
  async recordAuditKeyRotation(@Body(new SchemaPipe(auditKeyTransitionSchema)) body: z.infer<typeof auditKeyTransitionSchema>, @Req() req: IdentityRequest) {
    const p = who(req);
    this.approvals.global(p, "security.audit.verify");
    return this.audit.transition({ organizationId: p.organizationId, actorId: p.userId, branchId: p.branchId, terminalId: p.terminalId, requestId: requestId(req) }, body.previousKeyId, body.reason);
  }
}
@Module({
  providers: [
    ResetMail,
    IdentityStore,
    Passwords,
    Audit,
    Throttle,
    AuthService,
    Approvals,
    Management,
  ],
  controllers: [AuthController, SecurityController],
  exports: [AuthService, Audit, Throttle, IdentityStore, Approvals],
})
export class IdentityModule {}

function payloadDoc(schema: z.ZodType) {
  return ApiBody({
    schema: z.toJSONSchema(schema, {
      target: "openapi-3.0",
      io: "input",
      unrepresentable: "any",
    }) as SchemaObject,
  });
}

function CsrfDoc() {
  return ApiHeader({
    name: "X-CSRF-Token",
    required: true,
    description:
      "Fetch /auth/csrf with cookies first. Exact trusted Origin is also required.",
  });
}
