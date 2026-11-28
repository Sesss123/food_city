import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { IdentityStore } from "../identity/store.js";
import type { IdentityContext, IdentityRequest } from "../identity/types.js";
import { canAccessBranch, contextOf } from "../identity/types.js";
import { Audit } from "../identity/audit.js";
import { createPrivateKey, createPublicKey, randomUUID, X509Certificate } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { readEnvironment } from "../config.js";
import { createCatalogSnapshot, createOfflineAuthorization } from "./offline-security.js";

export type BranchEvent = { id: string; branchId: string; deviceId: string; sequence: number; type: string; payload: unknown; occurredAt: string };
export type ClientSyncEvent = { id: string; branchId: string; sequence: number; type: string; payload: unknown; occurredAt: string };
type ClientCertificate = { certificate: X509Certificate; serial: string; fingerprint: string; notBefore: Date; notAfter: Date };
type RegisteredCertificate = { id:string; organization_id:string; branch_id:string; certificate_serial:string; device_fingerprint:string; status:"active"|"revoked"|"expired"; certificate_not_before:Date|null; certificate_not_after:Date|null; revoked_at:Date|null };

@Injectable()
export class BranchSyncService {
  constructor(@Inject(IdentityStore) private readonly db: IdentityStore, @Inject(Audit) private readonly audit: Audit) {}
  private clientCertificate(pem: string): ClientCertificate {
    const env = readEnvironment();
    if (!env.BRANCH_SYNC_CLIENT_CA) throw new ServiceUnavailableException("Branch sync client certificate trust is not configured");
    if (typeof pem !== "string" || pem.length > 16384 || !pem.includes("BEGIN CERTIFICATE")) throw new ForbiddenException("A bounded PEM client certificate is required");
    try {
      const certificate = new X509Certificate(pem), ca = new X509Certificate(env.BRANCH_SYNC_CLIENT_CA);
      const now = Date.now(), notBefore = new Date(Date.parse(certificate.validFrom)), notAfter = new Date(Date.parse(certificate.validTo));
      const clientAuthOid = "1.3.6.1.5.5.7.3.2";
      if (certificate.ca || certificate.issuer !== ca.subject || !certificate.verify(ca.publicKey) || !certificate.keyUsage?.includes(clientAuthOid) || !Number.isFinite(notBefore.getTime()) || !Number.isFinite(notAfter.getTime()) || notBefore.getTime() > now || notAfter.getTime() <= now)
        throw new Error("client certificate is not currently valid for the configured CA and client-auth purpose");
      return { certificate, serial: certificate.serialNumber.replaceAll(":", "").toUpperCase(), fingerprint: certificate.fingerprint256.replaceAll(":", "").toLowerCase(), notBefore, notAfter };
    } catch { throw new ForbiddenException("Client certificate is invalid, expired, not yet valid, or not issued for client authentication by the configured CA"); }
  }
  async enrollClientCertificate(p: IdentityContext, branchId: string, pem: string, requestId: string) {
    if (!canAccessBranch(p, "security.devices.manage", branchId)) throw new ForbiddenException();
    const certificate = this.clientCertificate(pem), id = randomUUID();
    try {
      return await this.db.transaction(`branch-sync-certificate:${p.organizationId}:${branchId}`, async tx => {
        const [branch] = await tx.query<{id:string}>(`SELECT id FROM public."Branch" WHERE id=$1 AND "organizationId"=$2 AND active=true`, [branchId,p.organizationId]);
        if (!branch) throw new NotFoundException("Active organization branch not found");
        const duplicate = await tx.query(`SELECT id FROM branch_sync.devices WHERE organization_id=$1 AND (certificate_serial=$2 OR device_fingerprint=$3) FOR UPDATE`, [p.organizationId,certificate.serial,certificate.fingerprint]);
        if (duplicate.length) throw new ConflictException("Client certificate is already registered");
        await tx.query(`INSERT INTO branch_sync.devices(id,organization_id,branch_id,device_fingerprint,certificate_serial,status,certificate_not_before,certificate_not_after) VALUES($1,$2,$3,$4,$5,'active',$6,$7)`, [id,p.organizationId,branchId,certificate.fingerprint,certificate.serial,certificate.notBefore,certificate.notAfter]);
        await tx.query(`INSERT INTO branch_sync.certificate_events(id,organization_id,branch_id,device_id,action,certificate_serial,device_fingerprint,actor_id) VALUES($1,$2,$3,$4,'enrolled',$5,$6,$7)`, [randomUUID(),p.organizationId,branchId,id,certificate.serial,certificate.fingerprint,p.userId]);
        await this.audit.append(tx,contextOf(p,requestId),"branch_sync.client_certificate.enrolled","branch_sync.device",id,{operation:"enroll",targetId:id});
        return {id,branchId,status:"active",serial:certificate.serial,fingerprint:certificate.fingerprint,notBefore:certificate.notBefore.toISOString(),notAfter:certificate.notAfter.toISOString()};
      });
    } catch (error) { if ((error as {code?:string})?.code === "23505") throw new ConflictException("Client certificate is already registered"); throw error; }
  }
  async rotateClientCertificate(p: IdentityContext, id: string, pem: string, requestId: string) {
    const certificate = this.clientCertificate(pem);
    try { return await this.db.transaction(`branch-sync-certificate:${p.organizationId}:${id}`, async tx => {
      const [current] = await tx.query<RegisteredCertificate>("SELECT * FROM branch_sync.devices WHERE id=$1 AND organization_id=$2 FOR UPDATE",[id,p.organizationId]);
      if (!current) throw new NotFoundException();
      if (!canAccessBranch(p,"security.devices.manage",current.branch_id)) throw new ForbiddenException();
      if (current.status !== "active") throw new ConflictException("Revoked or expired client certificates cannot be rotated");
      if (certificate.serial === current.certificate_serial || certificate.fingerprint === current.device_fingerprint) throw new ConflictException("Rotation requires a new certificate");
      const duplicate = await tx.query("SELECT id FROM branch_sync.devices WHERE organization_id=$1 AND id<>$2 AND (certificate_serial=$3 OR device_fingerprint=$4) FOR UPDATE",[p.organizationId,id,certificate.serial,certificate.fingerprint]);
      if (duplicate.length) throw new ConflictException("Replacement certificate is already registered");
      await tx.query("UPDATE branch_sync.devices SET certificate_serial=$2,device_fingerprint=$3,certificate_not_before=$4,certificate_not_after=$5 WHERE id=$1",[id,certificate.serial,certificate.fingerprint,certificate.notBefore,certificate.notAfter]);
      await tx.query(`INSERT INTO branch_sync.certificate_events(id,organization_id,branch_id,device_id,action,certificate_serial,device_fingerprint,replaced_serial,actor_id) VALUES($1,$2,$3,$4,'rotated',$5,$6,$7,$8)`,[randomUUID(),p.organizationId,current.branch_id,id,certificate.serial,certificate.fingerprint,current.certificate_serial,p.userId]);
      await this.audit.append(tx,contextOf(p,requestId),"branch_sync.client_certificate.rotated","branch_sync.device",id,{operation:"rotate",targetId:id});
      return {id,branchId:current.branch_id,status:"active",serial:certificate.serial,fingerprint:certificate.fingerprint,notBefore:certificate.notBefore.toISOString(),notAfter:certificate.notAfter.toISOString()};
    }); } catch (error) { if ((error as {code?:string})?.code === "23505") throw new ConflictException("Replacement certificate is already registered"); throw error; }
  }
  async revokeClientCertificate(p: IdentityContext, id: string, reason: string, requestId: string) {
    return this.db.transaction(`branch-sync-certificate:${p.organizationId}:${id}`,async tx=>{
      const [current]=await tx.query<RegisteredCertificate>("SELECT * FROM branch_sync.devices WHERE id=$1 AND organization_id=$2 FOR UPDATE",[id,p.organizationId]);
      if(!current) throw new NotFoundException();
      if(!canAccessBranch(p,"security.devices.manage",current.branch_id)) throw new ForbiddenException();
      if(current.status!=="active") throw new ConflictException("Client certificate is already revoked or expired");
      await tx.query("UPDATE branch_sync.devices SET status='revoked',revoked_at=now() WHERE id=$1",[id]);
      await tx.query(`INSERT INTO branch_sync.certificate_events(id,organization_id,branch_id,device_id,action,certificate_serial,device_fingerprint,actor_id,reason) VALUES($1,$2,$3,$4,'revoked',$5,$6,$7,$8)`,[randomUUID(),p.organizationId,current.branch_id,id,current.certificate_serial,current.device_fingerprint,p.userId,reason.trim()]);
      await this.audit.append(tx,contextOf(p,requestId),"branch_sync.client_certificate.revoked","branch_sync.device",id,{operation:"revoke",reason:reason.trim(),targetId:id});
      return {id,status:"revoked"};
    });
  }
  async clientCertificateDetails(p: IdentityContext, id: string) {
    const [device]=await this.db.query<RegisteredCertificate>("SELECT * FROM branch_sync.devices WHERE id=$1 AND organization_id=$2",[id,p.organizationId]);
    if(!device) throw new NotFoundException();
    if(!canAccessBranch(p,"security.devices.read",device.branch_id)&&!canAccessBranch(p,"security.devices.manage",device.branch_id)) throw new ForbiddenException();
    return {id:device.id,branchId:device.branch_id,status:device.status,serial:device.certificate_serial,fingerprint:device.device_fingerprint,notBefore:device.certificate_not_before?.toISOString()??null,notAfter:device.certificate_not_after?.toISOString()??null,revokedAt:device.revoked_at?.toISOString()??null,events:await this.db.query("SELECT action,certificate_serial AS serial,device_fingerprint AS fingerprint,replaced_serial AS \"replacedSerial\",reason,created_at AS \"createdAt\" FROM branch_sync.certificate_events WHERE organization_id=$1 AND device_id=$2 ORDER BY created_at,id",[p.organizationId,id])};
  }
  private peerCertificate(request: IdentityRequest) {
    const socket=request.socket as TLSSocket;
    if(!socket.encrypted||!socket.authorized) throw new UnauthorizedException("Trusted client certificate required");
    const peer=socket.getPeerCertificate();
    if(!peer?.serialNumber||!peer.fingerprint256) throw new UnauthorizedException("Client certificate required");
    return {serial:peer.serialNumber.replaceAll(":","").toUpperCase(),fingerprint:peer.fingerprint256.replaceAll(":","").toLowerCase()};
  }
  async clientCertificateStatus(request: IdentityRequest) {
    const peer=this.peerCertificate(request);
    return this.db.transaction(`branch-sync-mtls:${peer.serial}`,async tx=>{
      const [device]=await tx.query<RegisteredCertificate>("SELECT d.* FROM branch_sync.devices d JOIN public.\"Branch\" b ON b.id=d.branch_id WHERE d.certificate_serial=$1 AND d.device_fingerprint=$2 AND d.status='active' AND d.certificate_not_before<=now() AND d.certificate_not_after>now() AND b.active=true FOR UPDATE OF d",[peer.serial,peer.fingerprint]);
      if(!device) throw new ForbiddenException("Client certificate is revoked, expired, or not registered");
      await tx.query("UPDATE branch_sync.devices SET last_seen_at=now() WHERE id=$1",[device.id]);
      return {deviceId:device.id,branchId:device.branch_id,status:"active",serial:device.certificate_serial,notAfter:device.certificate_not_after?.toISOString()??null};
    });
  }
  async uploadFromClientCertificate(request: IdentityRequest, events: ClientSyncEvent[]) {
    if(events.length>500) throw new ForbiddenException("Sync batch exceeds limit");
    const peer=this.peerCertificate(request);
    return this.db.transaction(`branch-sync-mtls:${peer.serial}`,async tx=>{
      const [device]=await tx.query<RegisteredCertificate>("SELECT d.* FROM branch_sync.devices d JOIN public.\"Branch\" b ON b.id=d.branch_id WHERE d.certificate_serial=$1 AND d.device_fingerprint=$2 AND d.status='active' AND d.certificate_not_before<=now() AND d.certificate_not_after>now() AND b.active=true FOR UPDATE OF d",[peer.serial,peer.fingerprint]);
      if(!device) throw new ForbiddenException("Client certificate is revoked, expired, or not registered");
      if(events.some(event=>event.branchId!==device.branch_id)) throw new ForbiddenException("Client certificate is scoped to another branch");
      const accepted:string[]=[],duplicate:string[]=[],rejected:string[]=[];
      for(const event of events){try{const inserted=await tx.query(`INSERT INTO branch_sync.events(id,organization_id,branch_id,device_id,sequence,event_type,payload,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT DO NOTHING RETURNING id`,[event.id,device.organization_id,device.branch_id,device.id,event.sequence,event.type,JSON.stringify(event.payload),event.occurredAt]);if(inserted[0])accepted.push(event.id);else duplicate.push(event.id);}catch{rejected.push(event.id);}}
      await tx.query("UPDATE branch_sync.devices SET last_seen_at=now() WHERE id=$1",[device.id]);
      return {deviceId:device.id,accepted,duplicate,rejected};
    });
  }
  private signing() {
    let env;
    try { env = readEnvironment(); } catch (error) { console.error(`OFFLINE_SIGNING_ENV_PARSE_FAILED ${(error as Error).message.replaceAll(/[A-Za-z0-9_./:-]{20,}/g, "[redacted]")}`); throw new ServiceUnavailableException("Offline signing keys are not configured"); }
    const privatePresent = Boolean(env.OFFLINE_SIGNING_PRIVATE_KEY), publicPresent = Boolean(env.OFFLINE_SIGNING_PUBLIC_KEY);
    let privateParseable = false, publicParseable = false, matching = false;
    try { if (privatePresent) { const privateKey = createPrivateKey(env.OFFLINE_SIGNING_PRIVATE_KEY!); privateParseable = privateKey.asymmetricKeyType === "ed25519"; if (publicPresent) { const publicKey = createPublicKey(env.OFFLINE_SIGNING_PUBLIC_KEY!); publicParseable = publicKey.asymmetricKeyType === "ed25519"; matching = createPublicKey(privateKey).export({ format: "der", type: "spki" }).equals(publicKey.export({ format: "der", type: "spki" })); } } } catch { /* diagnostic remains secret-free */ }
    console.error(`OFFLINE_SIGNING_DIAGNOSTIC privatePresent=${privatePresent} publicPresent=${publicPresent} privateParseable=${privateParseable} publicParseable=${publicParseable} matching=${matching}`);
    if (!privateParseable || !publicParseable || !matching) throw new ServiceUnavailableException("Offline signing keys are not configured");
    return { env, key: createPrivateKey(env.OFFLINE_SIGNING_PRIVATE_KEY!) };
  }
  async authorization(p: IdentityContext, input: { branchId: string; terminalId: string; cashierId: string; expiresAt?: string | undefined }) {
    if (input.cashierId !== p.userId && !p.globalPermissions.includes("staff.manage")) throw new ForbiddenException();
    const { env, key } = this.signing();
    const [terminal] = await this.db.query<{ id: string; branch_id: string }>('SELECT t.id,t."branchId" AS branch_id FROM public."Terminal" t JOIN public."Branch" b ON b.id=t."branchId" WHERE t.id=$1 AND t."organizationId"=$2 AND t."branchId"=$3 AND t.active=true AND b.active=true', [input.terminalId, p.organizationId, input.branchId]);
    if (!terminal) throw new ForbiddenException("Terminal is not enrolled for this branch");
    const expires = input.expiresAt ? Date.parse(input.expiresAt) : Date.now() + env.OFFLINE_MAX_DURATION_SECONDS * 1000;
    if (!Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + env.OFFLINE_MAX_DURATION_SECONDS * 1000) throw new ConflictException("Offline authorization expiry exceeds policy");
    const token = createOfflineAuthorization({ organizationId: p.organizationId, branchId: input.branchId, terminalId: input.terminalId, cashierId: input.cashierId, permissions: ["pos.sales.create"], issuedAt: new Date().toISOString(), expiresAt: new Date(expires).toISOString() }, key, env.OFFLINE_SIGNING_KEY_ID);
    await this.db.query('INSERT INTO public."OutboxEvent"(id,"organizationId",type,payload) VALUES(gen_random_uuid(),$1,$2,$3)', [p.organizationId, "security.offline_authorization.issued", { branchId: input.branchId, terminalId: input.terminalId, cashierId: input.cashierId }]);
    return { authorization: token, keyId: env.OFFLINE_SIGNING_KEY_ID, publicKey: env.OFFLINE_SIGNING_PUBLIC_KEY, expiresAt: new Date(expires).toISOString() };
  }
  async snapshot(p: IdentityContext, branchId: string) {
    const { env, key } = this.signing();
    const branch = await this.db.query<{ id: string }>('SELECT id FROM public."Branch" WHERE id=$1 AND "organizationId"=$2 AND active=true', [branchId, p.organizationId]);
    if (!branch[0]) throw new ForbiddenException("Branch is not part of this organization");
    const products = await this.db.query("SELECT p.id,p.sku,p.name,p.unit,b.code AS barcode FROM retail.products p JOIN retail.branch_catalog bc ON bc.product_id=p.id AND bc.organization_id=p.organization_id AND bc.branch_id=$2 AND bc.active LEFT JOIN retail.barcodes b ON b.product_id=p.id AND b.organization_id=p.organization_id WHERE p.organization_id=$1 AND p.active=true ORDER BY p.id", [p.organizationId, branchId]);
    const prices = await this.db.query("SELECT product_id,price::text,tax_bps,tax_inclusive FROM retail.prices WHERE organization_id=$1 AND branch_id=$2", [p.organizationId, branchId]);
    const stock = await this.db.query("SELECT product_id,quantity::text FROM retail.stock WHERE organization_id=$1 AND branch_id=$2", [p.organizationId, branchId]);
    const now = new Date(), expires = new Date(now.getTime() + env.OFFLINE_MAX_DURATION_SECONDS * 1000), version = now.toISOString();
    const token = createCatalogSnapshot({ organizationId: p.organizationId, branchId, version, generatedAt: now.toISOString(), expiresAt: expires.toISOString(), products, prices, taxRules: [], stock }, key, env.OFFLINE_SIGNING_KEY_ID);
    return { snapshot: token, keyId: env.OFFLINE_SIGNING_KEY_ID, publicKey: env.OFFLINE_SIGNING_PUBLIC_KEY, version, expiresAt: expires.toISOString() };
  }
  private scope(p: IdentityContext, branchId: string) {
    if (p.branchId !== branchId && !p.globalPermissions.includes("security.audit.read")) throw new Error("branch scope denied");
  }
  async upload(p: IdentityContext, events: BranchEvent[]) {
    if (events.length > 500) throw new Error("sync batch exceeds 500 events");
    for (const e of events) this.scope(p, e.branchId);
    return this.db.transaction("branch-sync:" + (events[0]?.branchId ?? p.branchId ?? p.organizationId), async (tx) => {
      const accepted: string[] = [], duplicate: string[] = [], rejected: string[] = [];
      for (const e of events) {
        try {
          const rows = await tx.query<{ id: string }>(`INSERT INTO branch_sync.events(id,organization_id,branch_id,device_id,sequence,event_type,payload,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT DO NOTHING RETURNING id`, [e.id, p.organizationId, e.branchId, e.deviceId, e.sequence, e.type, JSON.stringify(e.payload), e.occurredAt]);
          if (rows[0]) accepted.push(e.id); else duplicate.push(e.id);
        } catch { rejected.push(e.id); }
      }
      return { accepted, duplicate, rejected, next: await this.checkpoints(p) };
    });
  }
  async checkpoints(p: IdentityContext) { return this.db.query<{ branch_id: string; consumer: string; last_sequence: string }>("SELECT branch_id,consumer,last_sequence::text FROM branch_sync.checkpoints WHERE organization_id=$1 ORDER BY branch_id,consumer", [p.organizationId]); }
  async status(p: IdentityContext, branchId: string) { this.scope(p, branchId); return this.db.query("SELECT branch_id, count(*) FILTER (WHERE state='accepted')::int AS pending, count(*) FILTER (WHERE state='quarantined')::int AS quarantined, max(sequence)::text AS latest_sequence, max(received_at) AS last_received_at FROM branch_sync.events WHERE organization_id=$1 AND branch_id=$2 GROUP BY branch_id", [p.organizationId, branchId]); }
  async quarantine(p: IdentityContext, id: string, reason: string) { return this.db.transaction("sync-quarantine:" + id, async (tx) => { const rows = await tx.query<{ branch_id: string }>("SELECT branch_id FROM branch_sync.events WHERE organization_id=$1 AND id=$2", [p.organizationId, id]); if (!rows[0]) throw new Error("sync event not found"); this.scope(p, rows[0].branch_id); await tx.query("UPDATE branch_sync.events SET state='quarantined',error_code=$3 WHERE organization_id=$1 AND id=$2", [p.organizationId, id, reason.slice(0, 64)]); return { id, state: "quarantined" }; }); }
}
