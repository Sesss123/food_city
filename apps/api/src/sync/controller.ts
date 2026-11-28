import { Body, Controller, Get, Inject, Module, Param, Post, Query, Req } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "@retail/validation";
import { BranchSyncService } from "./service.js";
import { IdentityModule } from "../identity/controller.js";
import { ExternalWebhook, Permissions, Public, StepUp } from "../security.js";
import type { IdentityRequest } from "../identity/types.js";
import { OfflineConflictService } from "./offline-conflicts.js";

const event = z.object({ id: z.uuid(), branchId: z.uuid(), deviceId: z.uuid(), sequence: z.number().int().positive(), type: z.string().min(1).max(128), payload: z.unknown(), occurredAt: z.iso.datetime() });
const batch = z.object({ events: z.array(event).max(500) });
const principal = (r: IdentityRequest) => r.principal!;
const authorization = z.object({ branchId: z.uuid(), terminalId: z.uuid(), cashierId: z.uuid(), expiresAt: z.iso.datetime().optional() }).strict();
const snapshot = z.object({ branchId: z.uuid() }).strict();
const certificateEnrollment = z.object({ branchId:z.uuid(),certificatePem:z.string().min(100).max(16384) }).strict();
const certificateRotation = z.object({ certificatePem:z.string().min(100).max(16384) }).strict();
const certificateRevocation = z.object({ reason:z.string().trim().min(10).max(500) }).strict();
const clientEvent = z.object({id:z.uuid(),branchId:z.uuid(),sequence:z.number().int().positive(),type:z.string().min(1).max(128),payload:z.unknown(),occurredAt:z.iso.datetime()}).strict();
const clientBatch = z.object({events:z.array(clientEvent).max(500)}).strict();
const offlineConflictReport = z.object({saleId:z.uuid(),branchId:z.uuid(),terminalId:z.uuid(),cashierId:z.uuid(),shiftId:z.uuid(),createdAt:z.iso.datetime(),payload:z.string().min(2).max(262144),payloadHash:z.string().regex(/^[a-f0-9]{64}$/),errorCode:z.string().regex(/^[A-Z0-9_]{1,64}$/),error:z.string().min(1).max(500),attempts:z.number().int().min(1).max(10000)}).strict();
const offlineConflictDecision = z.object({action:z.enum(["REVIEW","RETRY","VOID","ESCALATE"]),reason:z.string().trim().min(10).max(500)}).strict();
const requestId = (r:IdentityRequest) => r.correlationId ?? randomUUID();
@Controller({ path: "sync", version: "1" })
export class SyncController {
  constructor(@Inject(BranchSyncService) private readonly sync: BranchSyncService, @Inject(OfflineConflictService) private readonly conflicts: OfflineConflictService) {}
  @Post("offline/authorization") @Permissions("pos.sales.create") @StepUp() authorization(@Req() r: IdentityRequest, @Body() body: unknown) { return this.sync.authorization(principal(r), authorization.parse(body)); }
  @Get("offline/snapshot/:branchId") @Permissions("pos.sales.create") snapshot(@Req() r: IdentityRequest, @Param("branchId") branchId: string) { return this.sync.snapshot(principal(r), snapshot.parse({ branchId } ).branchId); }
  @Post("upload") @Permissions("pos.sales.create") upload(@Req() r: IdentityRequest, @Body() body: unknown) { return this.sync.upload(principal(r), batch.parse(body).events); }
  @Post("offline/conflicts") @Permissions("pos.sales.create") reportOfflineConflict(@Req() r:IdentityRequest,@Body() body:unknown){return this.conflicts.report(principal(r),offlineConflictReport.parse(body),requestId(r));}
  @Get("offline/conflicts") @Permissions("pos.sales.read") listOfflineConflicts(@Req() r:IdentityRequest,@Query("branchId") branchId:string,@Query("status") status?:string){return this.conflicts.list(principal(r),z.uuid().parse(branchId),status);}
  @Get("offline/conflicts/:saleId/command") @Permissions("pos.sales.create") offlineConflictCommand(@Req() r:IdentityRequest,@Param("saleId") saleId:string){return this.conflicts.command(principal(r),z.uuid().parse(saleId));}
  @Post("offline/conflicts/:saleId/acknowledge") @Permissions("pos.sales.create") acknowledgeOfflineConflictRetry(@Req() r:IdentityRequest,@Param("saleId") saleId:string){return this.conflicts.acknowledgeRetry(principal(r),z.uuid().parse(saleId),requestId(r));}
  @Get("offline/conflicts/:saleId") @Permissions("pos.sales.read") offlineConflictDetails(@Req() r:IdentityRequest,@Param("saleId") saleId:string){return this.conflicts.details(principal(r),z.uuid().parse(saleId));}
  @Post("offline/conflicts/:saleId/decision") @Permissions("pos.sales.read","pos.voids.create") @StepUp() decideOfflineConflict(@Req() r:IdentityRequest,@Param("saleId") saleId:string,@Body() body:unknown){return this.conflicts.decide(principal(r),z.uuid().parse(saleId),offlineConflictDecision.parse(body),requestId(r));}
  @Get("checkpoints") @Permissions("security.audit.read") checkpoints(@Req() r: IdentityRequest) { return this.sync.checkpoints(principal(r)); }
  @Get("status/:branchId") @Permissions("security.audit.read") status(@Req() r: IdentityRequest, @Param("branchId") branchId: string) { return this.sync.status(principal(r), branchId); }
  @Post("events/:id/quarantine") @Permissions("security.audit.read") quarantine(@Req() r: IdentityRequest, @Param("id") id: string, @Body() body: { reason?: string }) { return this.sync.quarantine(principal(r), id, body.reason ?? "operator_review"); }
  @Post("client-certificates") @Permissions("security.devices.manage") @StepUp() enrollClientCertificate(@Req() r:IdentityRequest,@Body() body:unknown){const input=certificateEnrollment.parse(body);return this.sync.enrollClientCertificate(principal(r),input.branchId,input.certificatePem,requestId(r));}
  @Get("client-certificates/:id") @Permissions("security.devices.read") clientCertificateDetails(@Req() r:IdentityRequest,@Param("id") id:string){return this.sync.clientCertificateDetails(principal(r),id);}
  @Post("client-certificates/:id/rotate") @Permissions("security.devices.manage") @StepUp() rotateClientCertificate(@Req() r:IdentityRequest,@Param("id") id:string,@Body() body:unknown){return this.sync.rotateClientCertificate(principal(r),id,certificateRotation.parse(body).certificatePem,requestId(r));}
  @Post("client-certificates/:id/revoke") @Permissions("security.devices.manage") @StepUp() revokeClientCertificate(@Req() r:IdentityRequest,@Param("id") id:string,@Body() body:unknown){const input=certificateRevocation.parse(body);return this.sync.revokeClientCertificate(principal(r),id,input.reason,requestId(r));}
  @Public() @Get("mtls/status") mtlsStatus(@Req() r:IdentityRequest){return this.sync.clientCertificateStatus(r);}
  @Public() @ExternalWebhook() @Post("mtls/events") mtlsEvents(@Req() r:IdentityRequest,@Body() body:unknown){return this.sync.uploadFromClientCertificate(r,clientBatch.parse(body).events);}
}
@Module({ imports: [IdentityModule], providers: [BranchSyncService,OfflineConflictService], controllers: [SyncController], exports: [BranchSyncService,OfflineConflictService] })
export class SyncModule {}
