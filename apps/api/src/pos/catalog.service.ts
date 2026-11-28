import { InventoryFault } from "../inventory/errors.js";
import {CommerceRules} from '../commerce/rules.js';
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
  z,
  productSetupSchema,
  priceSetupSchema,
  stockReceiptSchema,
  customerSetupSchema,
  couponSetupSchema,
  promotionSetupSchema,
  posSearchSchema,
  categorySetupSchema,
  productMasterSchema,
  productMasterImportSchema,
  productMasterRequestSchema,
  productMasterRequestDecisionSchema,
  productMasterRequestResubmitSchema,
} from "@retail/validation";
import { PosAccess } from "./access.js";
import { type IdentityContext, contextOf } from "../identity/types.js";
import { fixed } from "./engine.js";
import { PosFault } from "./errors.js";
@Injectable()
export class CatalogService {
  constructor(@Inject(PosAccess) readonly access: PosAccess,@Inject(CommerceRules) readonly commerce:CommerceRules=new CommerceRules()) {}
  async terminals(p: IdentityContext) {
    return this.access.auth.store.query(
      'SELECT t.id,t."branchId" AS "branchId",t.code,b.name AS branch FROM public."Terminal" t JOIN public."Branch" b ON b.id=t."branchId" WHERE t."organizationId"=$1 AND t.active=true AND b.active=true AND ($2::boolean OR t."branchId"=$3) AND ($4::uuid IS NULL OR t.id=$4) ORDER BY b.name,t.code',
      [
        p.organizationId,
        p.globalPermissions.includes("pos.sales.create"),
        p.branchId,
        p.terminalId,
      ],
    );
  }
  async search(
    p: IdentityContext,
    input: z.infer<typeof posSearchSchema>,
    barcode?: string,
  ) {
    const terminal = await this.access.terminal(
      this.access.auth.store,
      p,
      input.terminalId,
    );
    const rows = await this.access.auth.store.query<{ id: string }>(
      "SELECT p.id,p.sku,p.name,p.unit,p.plu,r.price::text,r.tax_bps AS \"taxBps\",r.tax_inclusive AS \"taxInclusive\",COALESCE(s.quantity,0)::text AS stock FROM retail.products p JOIN retail.branch_catalog bc ON bc.product_id=p.id AND bc.organization_id=p.organization_id AND bc.branch_id=$2 AND bc.active JOIN retail.prices r ON r.product_id=p.id AND r.branch_id=$2 LEFT JOIN inventory.availability s ON s.product_id=p.id AND s.branch_id=$2 WHERE p.organization_id=$1 AND p.active=true AND ($3::uuid IS NULL OR p.id>$3) AND (($4::text IS NOT NULL AND (p.id::text=$4 OR p.plu=$4 OR p.sku=$4 OR EXISTS(SELECT 1 FROM retail.barcodes b WHERE b.product_id=p.id AND b.organization_id=$1 AND b.code=$4))) OR ($4::text IS NULL AND (lower(p.name) LIKE $5 ESCAPE '!' OR lower(p.sku) LIKE $5 ESCAPE '!'))) ORDER BY p.id LIMIT $6",
      [
        p.organizationId,
        terminal.branch_id,
        input.after ?? null,
        barcode ?? null,
        input.q.toLowerCase().replace(/[!%_]/g, (match) => "!" + match) + "%",
        input.limit + 1,
      ],
    );
    if (barcode && rows.length > 1) throw new PosFault("POS_LOOKUP_AMBIGUOUS");
    if (barcode && !rows.length)
      throw new NotFoundException(
        "Barcode or PLU is not listed for this branch",
      );
    return {
      items: rows.slice(0, input.limit),
      next:
        rows.length > input.limit ? (rows[input.limit - 1]?.id ?? null) : null,
    };
  }
  async customers(p: IdentityContext, terminalId: string, q: string) {
    await this.access.terminal(this.access.auth.store, p, terminalId);
    const rows=await this.access.auth.store.query<{id:string;name:string;memberCode:string;phone:string|null;points:string}>(
      "SELECT id,name,member_code AS \"memberCode\",phone,points::text FROM retail.customers WHERE organization_id=$1 AND active=true AND (member_code=$2 OR phone=$2 OR lower(name) LIKE $3 ESCAPE '!') ORDER BY id LIMIT 20",
      [
        p.organizationId,
        q,
        "%" + q.toLowerCase().replace(/[!%_]/g, "!$&") + "%",
      ],
    );
    if(!await this.commerce.policy(this.access.auth.store,p.organizationId))return rows;
    return Promise.all(rows.map(async row=>{const [member]=await this.access.auth.store.query<{valid:boolean}>('SELECT (consent AND retention_until>now() AND anonymized_at IS NULL) AS valid FROM commerce.members WHERE customer_id=$1 AND organization_id=$2',[row.id,p.organizationId]);return {...row,points:member?.valid?(await this.commerce.balance(this.access.auth.store,p.organizationId,row.id)).available:'0'};}));
  }
  global(p: IdentityContext) {
    if (!p.globalPermissions.includes("settings.manage"))
      throw new ForbiddenException();
  }
  async categories(p: IdentityContext) {
    this.global(p);
    return this.access.auth.store.query('SELECT id,code,name,parent_id AS "parentId",active FROM retail.categories WHERE organization_id=$1 ORDER BY name', [p.organizationId]);
  }
  async category(p: IdentityContext, input: z.infer<typeof categorySetupSchema>, requestId: string) {
    this.global(p);
    return this.access.auth.store.transaction("catalog:" + p.organizationId, async (tx) => {
      await this.access.live(tx, p, "settings.manage");
      if (input.parentId) {
        const parent = await tx.query("SELECT id FROM retail.categories WHERE id=$1 AND organization_id=$2", [input.parentId, p.organizationId]);
        if (!parent.length) throw new NotFoundException("Parent category not found");
      }
      const id = randomUUID();
      await tx.query("INSERT INTO retail.categories(id,organization_id,code,name,parent_id,active) VALUES($1,$2,$3,$4,$5,$6)", [id,p.organizationId,input.code,input.name,input.parentId,input.active]);
      await this.access.auth.audit.append(tx, contextOf(p, requestId), "catalog.category.created", "category", id);
      return { id };
    }).catch((error: unknown) => {
      if ((error as { code?: string })?.code === "23505") throw new ConflictException("Category code is already registered");
      throw error;
    });
  }
  async product(
    p: IdentityContext,
    input: z.infer<typeof productSetupSchema>,
    requestId: string,
  ) {
    this.global(p);
    return this.access.auth.store.transaction(
      "catalog:" + p.organizationId,
      async (tx) => {
        await this.access.live(tx, p, "settings.manage");
        const id = randomUUID();
        await tx.query(
          "INSERT INTO retail.products(id,organization_id,sku,name,unit,plu,category_id) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [id, p.organizationId, input.sku, input.name, input.unit, input.plu, input.categoryId],
        );
        await tx.query(
          "INSERT INTO retail.branch_catalog(organization_id,branch_id,product_id,active,created_by,updated_by) SELECT $1,id,$2,false,$3,$3 FROM public.\"Branch\" WHERE \"organizationId\"=$1 ON CONFLICT (branch_id,product_id) DO NOTHING",
          [p.organizationId, id, p.userId],
        );
        for (const code of new Set(input.barcodes))
          await tx.query(
            "INSERT INTO retail.barcodes(id,organization_id,product_id,code) VALUES($1,$2,$3,$4)",
            [randomUUID(), p.organizationId, id, code],
          );
        await this.access.auth.audit.append(
          tx,
          contextOf(p, requestId),
          "catalog.product.created",
          "product",
          id,
        );
        return { id };
      },
    ).catch((error: unknown) => {
      if ((error as { code?: string })?.code === "23505") {
        throw new ConflictException("SKU or barcode is already registered");
      }
      throw error;
    });
  }
  async updateProduct(p: IdentityContext, input: z.infer<typeof productSetupSchema> & { id: string }, requestId: string) {
    this.global(p);
    return this.access.auth.store.transaction("catalog-update:" + input.id, async (tx) => {
      await this.access.live(tx, p, "settings.manage");
      const existing = await tx.query<{ id: string }>("SELECT id FROM retail.products WHERE id=$1 AND organization_id=$2 FOR UPDATE", [input.id, p.organizationId]);
      if (!existing[0]) throw new NotFoundException("Product not found");
      await tx.query("UPDATE retail.products SET sku=$3,name=$4,unit=$5,plu=$6,category_id=$7,updated_at=now() WHERE id=$1 AND organization_id=$2", [input.id, p.organizationId, input.sku, input.name, input.unit, input.plu, input.categoryId]);
      await tx.query("DELETE FROM retail.barcodes WHERE product_id=$1 AND organization_id=$2", [input.id, p.organizationId]);
      for (const code of new Set(input.barcodes)) await tx.query("INSERT INTO retail.barcodes(id,organization_id,product_id,code) VALUES($1,$2,$3,$4)", [randomUUID(), p.organizationId, input.id, code]);
      await this.access.auth.audit.append(tx, contextOf(p, requestId), "catalog.product.updated", "product", input.id);
      return { id: input.id, sku: input.sku, name: input.name, unit: input.unit, categoryId: input.categoryId, barcodes: input.barcodes };
    }).catch((error: unknown) => { if ((error as { code?: string })?.code === "23505") throw new ConflictException("SKU or barcode is already registered"); throw error; });
  }

  async branchCatalog(p: IdentityContext, branchId: string, q = "") {
    this.global(p);
    return this.access.auth.store.transaction("catalog-read:" + p.organizationId, async (tx) => {
      await this.access.auth.validateBranch(tx, p.organizationId, branchId);
      const needle = `%${q.trim().toLowerCase().replace(/[!%_]/g, "!$&" )}%`;
      return tx.query(
        `SELECT p.id,p.sku,p.name,p.unit,p.active AS "productActive",
          COALESCE(bc.active,false) AS active,
          COALESCE(r.price::text,'') AS price,
          COALESCE(r.tax_bps,0)::int AS "taxBps",
          COALESCE(a.quantity,0)::text AS stock
         FROM retail.products p
         LEFT JOIN retail.branch_catalog bc ON bc.product_id=p.id AND bc.branch_id=$2 AND bc.organization_id=$1
         LEFT JOIN retail.prices r ON r.product_id=p.id AND r.branch_id=$2 AND r.organization_id=$1
         LEFT JOIN inventory.availability a ON a.product_id=p.id AND a.branch_id=$2 AND a.organization_id=$1
         WHERE p.organization_id=$1 AND (lower(p.sku) LIKE $3 ESCAPE '!' OR lower(p.name) LIKE $3 ESCAPE '!')
         ORDER BY p.sku LIMIT 200`, [p.organizationId, branchId, needle]);
    });
  }

  async setBranchCatalog(p: IdentityContext, branchId: string, productId: string, active: boolean, requestId: string) {
    this.global(p);
    return this.access.auth.store.transaction("catalog-write:" + p.organizationId, async (tx) => {
      await this.access.live(tx, p, "settings.manage");
      await this.access.auth.validateBranch(tx, p.organizationId, branchId);
      const [product] = await tx.query<{ id: string }>("SELECT id FROM retail.products WHERE id=$1 AND organization_id=$2", [productId, p.organizationId]);
      if (!product) throw new NotFoundException("Product not found");
      await tx.query(`INSERT INTO retail.branch_catalog(organization_id,branch_id,product_id,active,created_by,updated_by)
        VALUES($1,$2,$3,$4,$5,$5)
        ON CONFLICT(branch_id,product_id) DO UPDATE SET active=excluded.active,updated_by=excluded.updated_by,updated_at=now()`,
        [p.organizationId, branchId, productId, active, p.userId]);
      await this.access.auth.audit.append(tx, { ...contextOf(p, requestId), branchId }, active ? "catalog.branch_product.activated" : "catalog.branch_product.deactivated", "branch_catalog", productId);
      return { branchId, productId, active };
    });
  }

  async bulkBranchCatalog(p: IdentityContext, branchId: string, productIds: string[], active: boolean, requestId: string) {
    if (productIds.length > 200) throw new BadRequestException("Too many products");
    const results = [];
    for (const productId of productIds) results.push(await this.setBranchCatalog(p, branchId, productId, active, requestId));
    return { updated: results.length, items: results };
  }

  async branchCatalogAudit(p: IdentityContext, branchId: string, limit = 100) {
    return this.access.auth.store.transaction("catalog-audit:" + p.organizationId, async (tx) => {
      await this.access.auth.validateBranch(tx, p.organizationId, branchId);
      return tx.query(
      `SELECT sequence::text,actor_id AS "actorId",branch_id AS "branchId",action,target_id AS "targetId",occurred_at AS "occurredAt",request_id AS "requestId"
       FROM identity.audit_records
       WHERE organization_id=$1 AND branch_id=$2 AND target_type='branch_catalog'
       ORDER BY sequence DESC LIMIT $3`,
      [p.organizationId, branchId, Math.min(Math.max(limit, 1), 200)],
      );
    });
  }

  async productMasterSearch(p: IdentityContext, q = "") {
    this.global(p);
    const needle = `%${q.trim().toLowerCase().replace(/[!%_]/g, "!$&")}%`;
    return this.access.auth.store.query(`SELECT id,"canonical_sku" AS "canonicalSku",name,unit,"primary_barcode" AS "primaryBarcode",active FROM retail.product_master WHERE lower(name) LIKE $1 ESCAPE '!' OR lower("canonical_sku") LIKE $1 ESCAPE '!' OR lower(COALESCE("primary_barcode",'')) LIKE $1 ESCAPE '!' ORDER BY name,id LIMIT 200`, [needle]);
  }

  async productMasterCreate(p: IdentityContext, input: z.infer<typeof productMasterSchema>, requestId: string) {
    this.global(p);
    return this.access.auth.store.transaction("product-master", async (tx) => {
      await this.access.live(tx, p, "settings.manage");
      const id = randomUUID();
      await tx.query('INSERT INTO retail.product_master(id,canonical_sku,name,unit,primary_barcode) VALUES($1,$2,$3,$4,$5)', [id, input.canonicalSku, input.name, input.unit, input.primaryBarcode]);
      await this.access.auth.audit.append(tx, contextOf(p, requestId), "catalog.product_master.created", "product_master", id);
      return { id };
    }).catch((error: unknown) => { if ((error as { code?: string })?.code === "23505") throw new ConflictException("Global SKU or barcode already exists"); throw error; });
  }

  async importProductMaster(p: IdentityContext, input: z.infer<typeof productMasterImportSchema>, requestId: string) {
    this.global(p);
    return this.access.auth.store.transaction("product-master-import:" + p.organizationId, async (tx) => {
      await this.access.live(tx, p, "settings.manage");
      const [master] = await tx.query<{ id: string; canonical_sku: string; name: string; unit: "each" | "kg"; primary_barcode: string | null }>("SELECT id,canonical_sku,name,unit,primary_barcode FROM retail.product_master WHERE id=$1 AND active", [input.masterProductId]);
      if (!master) throw new NotFoundException("Global product master record not found");
      const existing = await tx.query<{ id: string }>("SELECT p.id FROM retail.products p WHERE p.organization_id=$1 AND (p.master_product_id=$2 OR ($3::text IS NOT NULL AND EXISTS (SELECT 1 FROM retail.barcodes b WHERE b.organization_id=$1 AND b.product_id=p.id AND b.code=$3))) LIMIT 1", [p.organizationId, master.id, master.primary_barcode]);
      if (existing[0]) return { id: existing[0].id, reused: true };
      const id = randomUUID();
      await tx.query("INSERT INTO retail.products(id,organization_id,sku,name,unit,master_product_id) VALUES($1,$2,$3,$4,$5,$6)", [id, p.organizationId, master.canonical_sku, master.name, master.unit, master.id]);
      if (master.primary_barcode) await tx.query("INSERT INTO retail.barcodes(id,organization_id,product_id,code) VALUES($1,$2,$3,$4)", [randomUUID(), p.organizationId, id, master.primary_barcode]);
      await tx.query("INSERT INTO retail.branch_catalog(organization_id,branch_id,product_id,active,created_by,updated_by) SELECT $1,id,$2,false,$3,$3 FROM public.\"Branch\" WHERE \"organizationId\"=$1 ON CONFLICT DO NOTHING", [p.organizationId, id, p.userId]);
      await this.access.auth.audit.append(tx, contextOf(p, requestId), "catalog.product_master.imported", "product", id, { masterProductId: master.id });
      return { id, masterProductId: master.id, reused: false };
    }).catch((error: unknown) => { if ((error as { code?: string })?.code === "23505") throw new ConflictException("Organization SKU or barcode already exists"); throw error; });
  }
  async productMasterRequests(p: IdentityContext) { return this.access.auth.store.query("SELECT id,name,proposed_sku AS \"proposedSku\",barcode,unit,description,status,reviewer_reason AS \"reviewerReason\",master_product_id AS \"masterProductId\",created_at AS \"createdAt\",updated_at AS \"updatedAt\" FROM retail.product_master_requests WHERE organization_id=$1 ORDER BY created_at DESC", [p.organizationId]); }
  async platformProductMasterRequests(p: IdentityContext, status = "PENDING") { if (!process.env.PLATFORM_REVIEWER_USER_IDS?.split(",").filter(Boolean).includes(p.userId)) throw new ForbiddenException("Platform reviewer permission required"); return this.access.auth.store.query("SELECT id,organization_id AS \"organizationId\",name,proposed_sku AS \"proposedSku\",barcode,unit,description,status,reviewer_reason AS \"reviewerReason\",created_at AS \"createdAt\" FROM retail.product_master_requests WHERE status=$1 ORDER BY created_at ASC LIMIT 500", [status]); }
  async productMasterRequest(p: IdentityContext, input: z.infer<typeof productMasterRequestSchema>, requestId: string) {
    return this.access.auth.store.transaction("product-master-request:" + p.organizationId, async (tx) => { await this.access.live(tx, p, "settings.manage"); const id = randomUUID(); await tx.query("INSERT INTO retail.product_master_requests(id,organization_id,requester_id,name,proposed_sku,barcode,unit,description) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [id,p.organizationId,p.userId,input.name,input.proposedSku,input.barcode,input.unit,input.description]); await this.access.auth.audit.append(tx, contextOf(p, requestId), "catalog.product_master.requested", "product_master_request", id); return { id, status: "PENDING" }; });
  }
  async decideProductMasterRequest(p: IdentityContext, requestIdTarget: string, input: z.infer<typeof productMasterRequestDecisionSchema>, requestId: string) {
    if (process.env.PLATFORM_REVIEWER_USER_IDS?.split(",").filter(Boolean).includes(p.userId) !== true) throw new ForbiddenException("Platform reviewer permission required");
    return this.access.auth.store.transaction("product-master-review:" + requestIdTarget, async (tx) => { await this.access.live(tx, p, "security.approvals.approve"); const [row] = await tx.query<{ organization_id: string; requester_id: string; name: string; proposed_sku: string; barcode: string|null; unit: "each"|"kg"; description: string; status: string }>("SELECT organization_id,requester_id,name,proposed_sku,barcode,unit,description,status FROM retail.product_master_requests WHERE id=$1 FOR UPDATE", [requestIdTarget]); if (!row) throw new NotFoundException("Product request not found"); if (row.requester_id === p.userId) throw new ForbiddenException("Self approval is not allowed"); if (!["PENDING","NEEDS_CHANGES"].includes(row.status)) throw new ConflictException("Product request is no longer actionable"); let masterId: string | null = null; if (input.status === "APPROVED") { const [existing] = await tx.query<{ id: string }>("SELECT id FROM retail.product_master WHERE canonical_sku=$1 OR ($2::text IS NOT NULL AND primary_barcode=$2) FOR UPDATE", [row.proposed_sku,row.barcode]); masterId = existing?.id ?? randomUUID(); if (!existing) await tx.query("INSERT INTO retail.product_master(id,canonical_sku,name,unit,primary_barcode) VALUES($1,$2,$3,$4,$5)",[masterId,row.proposed_sku,row.name,row.unit,row.barcode]); } await tx.query("UPDATE retail.product_master_requests SET status=$2,reviewer_id=$3,reviewer_reason=$4,master_product_id=$5,updated_at=now() WHERE id=$1", [requestIdTarget,input.status,p.userId,input.reason,masterId]); await tx.query("INSERT INTO retail.product_master_request_events(request_id,organization_id,actor_id,from_status,to_status,reason) VALUES($1,$2,$3,$4,$5,$6)", [requestIdTarget,row.organization_id,p.userId,row.status,input.status,input.reason]); await this.access.auth.audit.append(tx, { ...contextOf(p, requestId), organizationId: row.organization_id }, "catalog.product_master.request." + input.status.toLowerCase(), "product_master_request", requestIdTarget); return { id: requestIdTarget, status: input.status, masterProductId: masterId }; }).catch((error: unknown) => { if ((error as { code?: string })?.code === "23505") throw new ConflictException("Canonical SKU or barcode is already owned"); throw error; });
  }
  async resubmitProductMasterRequest(p: IdentityContext, id: string, input: z.infer<typeof productMasterRequestResubmitSchema>, requestId: string) { return this.access.auth.store.transaction("product-master-resubmit:" + id, async (tx) => { const [row] = await tx.query<{ requester_id: string; status: string }>("SELECT requester_id,status FROM retail.product_master_requests WHERE id=$1 AND organization_id=$2 FOR UPDATE", [id,p.organizationId]); if (!row) throw new NotFoundException("Product request not found"); if (row.requester_id !== p.userId) throw new ForbiddenException(); if (row.status !== "NEEDS_CHANGES") throw new ConflictException("Only NEEDS_CHANGES requests can be resubmitted"); await this.access.live(tx,p,"settings.manage"); await tx.query("UPDATE retail.product_master_requests SET name=$2,proposed_sku=$3,barcode=$4,unit=$5,description=$6,status='PENDING',reviewer_id=NULL,reviewer_reason=NULL,updated_at=now() WHERE id=$1",[id,input.name,input.proposedSku,input.barcode,input.unit,input.description]); await tx.query("INSERT INTO retail.product_master_request_events(request_id,organization_id,actor_id,from_status,to_status,reason) VALUES($1,$2,$3,$4,'PENDING',$5)",[id,p.organizationId,p.userId,row.status,"Requester resubmission"]); await this.access.auth.audit.append(tx,contextOf(p,requestId),"catalog.product_master.request.resubmitted","product_master_request",id); return { id, status: "PENDING" }; }); }
  async price(
    p: IdentityContext,
    input: z.infer<typeof priceSetupSchema>,
    requestId: string,
  ) {
    this.global(p);
    return this.access.auth.store.transaction(
      "catalog:" + p.organizationId,
      async (tx) => {
        await this.access.live(tx, p, "settings.manage");
        await this.access.auth.validateBranch(
          tx,
          p.organizationId,
          input.branchId,
        );
        const id = randomUUID();
        await tx.query(
          "INSERT INTO retail.prices(id,organization_id,branch_id,product_id,price,tax_bps,tax_inclusive) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(branch_id,product_id) DO UPDATE SET price=excluded.price,tax_bps=excluded.tax_bps,tax_inclusive=excluded.tax_inclusive,updated_at=now()",
          [
            id,
            p.organizationId,
            input.branchId,
            input.productId,
            input.price,
            input.taxBps,
            input.taxInclusive,
          ],
        );
        await this.access.auth.audit.append(
          tx,
          { ...contextOf(p, requestId), branchId: input.branchId },
          "pricing.price.updated",
          "product",
          input.productId,
        );
        return { updated: true };
      },
    );
  }
  async stock(
    p: IdentityContext,
    input: z.infer<typeof stockReceiptSchema>,
    requestId: string,
  ) {
    void p;
    void input;
    void requestId;
    throw new InventoryFault("INVENTORY_GRN_REQUIRED");
  }
  async customer(
    p: IdentityContext,
    input: z.infer<typeof customerSetupSchema>,
    requestId: string,
  ) {
    this.global(p);
    return this.access.auth.store.transaction(
      "catalog:" + p.organizationId,
      async (tx) => {
        await this.access.live(tx, p, "settings.manage");
        const id = randomUUID();
        await tx.query(
          "INSERT INTO retail.customers(id,organization_id,name,member_code,phone) VALUES($1,$2,$3,$4,$5)",
          [id, p.organizationId, input.name, input.memberCode, input.phone],
        );
        await this.access.auth.audit.append(
          tx,
          contextOf(p, requestId),
          "loyalty.customer.created",
          "customer",
          id,
        );
        return { id };
      },
    );
  }
  async coupon(
    p: IdentityContext,
    input: z.infer<typeof couponSetupSchema>,
    requestId: string,
  ) {
    this.global(p);
    if (
      Date.parse(input.endsAt) <= Date.parse(input.startsAt) ||
      fixed(input.value) <= 0n ||
      (input.kind === "percent" && fixed(input.value) > 1000000n)
    )
      throw new BadRequestException();
    return this.access.auth.store.transaction(
      "catalog:" + p.organizationId,
      async (tx) => {
        await this.access.live(tx, p, "settings.manage");
        const id = randomUUID();
        await tx.query(
          "INSERT INTO retail.coupons(id,organization_id,branch_id,code,kind,value,minimum,usage_limit,starts_at,ends_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [
            id,
            p.organizationId,
            input.branchId,
            input.code,
            input.kind,
            input.value,
            input.minimum,
            input.usageLimit,
            input.startsAt,
            input.endsAt,
          ],
        );
        await this.access.auth.audit.append(
          tx,
          { ...contextOf(p, requestId), branchId: input.branchId },
          "promotions.coupon.created",
          "coupon",
          id,
        );
        return { id };
      },
    );
  }
  async promotion(
    p: IdentityContext,
    input: z.infer<typeof promotionSetupSchema>,
    requestId: string,
  ) {
    this.global(p);
    if (Date.parse(input.endsAt) <= Date.parse(input.startsAt))
      throw new BadRequestException();
    return this.access.auth.store.transaction(
      "catalog:" + p.organizationId,
      async (tx) => {
        await this.access.live(tx, p, "settings.manage");
        const id = randomUUID();
        await tx.query(
          "INSERT INTO retail.promotions(id,organization_id,branch_id,product_id,name,discount_bps,starts_at,ends_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
          [
            id,
            p.organizationId,
            input.branchId,
            input.productId,
            input.name,
            input.discountBps,
            input.startsAt,
            input.endsAt,
          ],
        );
        await this.access.auth.audit.append(
          tx,
          { ...contextOf(p, requestId), branchId: input.branchId },
          "promotions.rule.created",
          "promotion",
          id,
        );
        return { id };
      },
    );
  }
}
