import { randomUUID } from "node:crypto";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { IdentityStore } from "../apps/api/src/identity/store.js";
import { Passwords } from "../apps/api/src/identity/passwords.js";
import { seedIdentity } from "../apps/api/src/identity/bootstrap.js";

type DemoRole = "admin" | "supervisor" | "cashier" | "warehouse";
type Credentials = { organization: string; users: Record<DemoRole, { email: string; password: string; secret?: string }> };

const allowedDatabase = /(?:\/|=)retail_demo(?:\?|$)/.test(process.env.DATABASE_URL ?? "");
const hostedDemo = process.argv.includes("--existing-hosted-demo");
if (!hostedDemo && (process.env.DEMO_MODE !== "true" || process.env.NODE_ENV !== "development" || !allowedDatabase))
  throw new Error("Demo provisioning is restricted to NODE_ENV=development, DEMO_MODE=true and the isolated retail_demo database");
if (hostedDemo && (process.env.DEMO_MODE !== "true" || process.env.BOOTSTRAP_ORG_CODE !== "RETAIL-DEMO" || process.env.BOOTSTRAP_OWNER_EMAIL !== "demo-admin@retailnex.local"))
  throw new Error("Hosted demo fixtures require the explicit RETAIL-DEMO organization and demo owner");
const credentialPath = process.env.DEMO_CREDENTIALS_FILE;
if (!hostedDemo && !credentialPath) throw new Error("Missing DEMO_CREDENTIALS_FILE");
if (!hostedDemo && credentialPath && !existsSync(credentialPath)) {
  const makeUser = (email: string) => ({ email, password: `Demo-${randomBytes(24).toString("base64url")}` });
  const first = {
    organization: "RETAIL-DEMO",
    users: {
      admin: makeUser("demo-admin@retailnex.local"),
      supervisor: makeUser("demo-supervisor@retailnex.local"),
      cashier: makeUser("demo-cashier@retailnex.local"),
      warehouse: makeUser("demo-warehouse@retailnex.local"),
    },
  } satisfies Credentials;
  writeFileSync(credentialPath, JSON.stringify(first, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try { chmodSync(credentialPath, 0o600); } catch { /* Windows inherits the user's LocalAppData ACL. */ }
}
const credentials = !hostedDemo && credentialPath ? JSON.parse(readFileSync(credentialPath, "utf8")) as Credentials : undefined;
let removedDemoTotpSecrets = false;
for (const user of Object.values(credentials?.users ?? {})) {
  if (user.secret) {
    delete user.secret;
    removedDemoTotpSecrets = true;
  }
}
if (removedDemoTotpSecrets && credentialPath)
  writeFileSync(credentialPath, JSON.stringify(credentials, null, 2) + "\n", { mode: 0o600 });
let orgId = "de000000-0000-4000-8000-000000000001";
const branchA = "de000000-0000-4000-8000-000000000011";
const branchB = "de000000-0000-4000-8000-000000000012";
const userIds: Record<DemoRole, string> = {
  admin: "de000000-0000-4000-8000-000000000021",
  supervisor: "de000000-0000-4000-8000-000000000022",
  cashier: "de000000-0000-4000-8000-000000000023",
  warehouse: "de000000-0000-4000-8000-000000000024",
};
const branchDefs = [
  { id: branchA, code: "DEMO01", name: "Demo Main Shop" },
  { id: branchB, code: "DEMO02", name: "Demo Riverside Shop" },
] as const;
const products = [
  { id: "de000000-0000-4000-8000-000000000101", sku: "DEMO-RICE-1K", name: "Demo Rice 1 kg", barcode: "9550000001001", price: "320.00", tax: 800 },
  { id: "de000000-0000-4000-8000-000000000102", sku: "DEMO-MILK-400", name: "Demo Milk 400 ml", barcode: "9550000001002", price: "450.00", tax: 0 },
  { id: "de000000-0000-4000-8000-000000000103", sku: "DEMO-SUGAR-1K", name: "Demo Sugar 1 kg", barcode: "9550000001003", price: "260.00", tax: 0 },
] as const;

const db = new IdentityStore();
const passwords = new Passwords();
try {
  await db.transaction("client-demo-seed", async (tx) => {
    if (credentials) {
      const [existingOrg] = await tx.query<{ id: string }>('SELECT id FROM public."Organization" WHERE id=$1 OR code=$2', [orgId, credentials.organization]);
      if (existingOrg && existingOrg.id !== orgId) throw new Error("Demo organization code is already used by another record in this isolated database");
      await tx.query('INSERT INTO public."Organization"(id,code,name,currency,"updatedAt") VALUES($1,$2,$3,\'LKR\',now()) ON CONFLICT(id) DO UPDATE SET name=excluded.name,"updatedAt"=now()', [orgId, credentials.organization, "RETAILNEX Client Demo"]);
      await seedIdentity(tx, orgId);
    } else {
      const [owner] = await tx.query<{ organization_id: string; user_id: string }>(
        `SELECT o.id AS organization_id, u.id AS user_id
         FROM public."Organization" o JOIN public."User" u ON u."organizationId"=o.id
         JOIN identity.user_role_assignments a ON a.user_id=u.id AND a.organization_id=o.id
         JOIN public."Role" r ON r.id=a.role_id AND r.code='system-owner'
         WHERE o.code=$1 AND u.email=$2 AND u.active AND a.revoked_at IS NULL`,
        [process.env.BOOTSTRAP_ORG_CODE, process.env.BOOTSTRAP_OWNER_EMAIL],
      );
      if (!owner) throw new Error("Hosted demo owner missing");
      orgId = owner.organization_id;
      userIds.admin = owner.user_id;
      userIds.warehouse = owner.user_id;
    }

    for (const branch of branchDefs) {
      await tx.query('INSERT INTO public."Branch"(id,"organizationId",code,name,timezone,active,"updatedAt") VALUES($1,$2,$3,$4,\'Asia/Colombo\',true,now()) ON CONFLICT(id) DO UPDATE SET name=excluded.name,active=true,"updatedAt"=now()', [branch.id, orgId, branch.code, branch.name]);
      await tx.query("INSERT INTO inventory.sites(branch_id,organization_id,is_warehouse) VALUES($1,$2,$3) ON CONFLICT(branch_id) DO UPDATE SET is_warehouse=excluded.is_warehouse", [branch.id, orgId, branch.id === branchB]);
      for (const bin of [["SALES", "Sellable stock", "sellable"], ["PICKED", "Reserved stock", "reserved"], ["IN_TRANSIT", "Stock in transit", "transit"], ["QUARANTINE", "Quarantine", "quarantine"], ["DAMAGED", "Damaged stock", "damaged"]] as const)
        await tx.query("INSERT INTO inventory.bins(organization_id,branch_id,code,name,kind,system_bin) VALUES($1,$2,$3,$4,$5,true) ON CONFLICT(branch_id,code) DO NOTHING", [orgId, branch.id, ...bin]);
      await tx.query('INSERT INTO public."Terminal"(id,"organizationId","branchId",code,active,"updatedAt") VALUES($1,$2,$3,$4,true,now()) ON CONFLICT(id) DO UPDATE SET active=true,"updatedAt"=now()', [branch.id === branchA ? "de000000-0000-4000-8000-000000000031" : "de000000-0000-4000-8000-000000000032", orgId, branch.id, branch.id === branchA ? "DEMO-POS-01" : "DEMO-POS-02"]);
    }

    const roleFor: Record<DemoRole, string> = { admin: "system-owner", supervisor: "supervisor", cashier: "cashier", warehouse: "warehouse-manager" };
    for (const [role, user] of Object.entries(credentials?.users ?? {}) as [DemoRole, Credentials["users"][DemoRole]][]) {
      const userId = userIds[role];
      await tx.query("UPDATE identity.user_sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE user_id=$1 AND organization_id=$2", [userId, orgId]);
      await tx.query('INSERT INTO public."User"(id,"organizationId",email,"displayName",active,"updatedAt") VALUES($1,$2,$3,$4,true,now()) ON CONFLICT(id) DO UPDATE SET email=excluded.email,"displayName"=excluded."displayName",active=true,"updatedAt"=now()', [userId, orgId, user.email.toLowerCase(), `Demo ${role[0]!.toUpperCase()}${role.slice(1)}`]);
      await tx.query("INSERT INTO identity.user_credentials(user_id,organization_id,password_hash) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET password_hash=excluded.password_hash,password_changed_at=now(),failed_attempts=0,locked_until=NULL", [userId, orgId, await passwords.hash(user.password)]);
      const [roleRow] = await tx.query<{ id: string }>('SELECT id FROM public."Role" WHERE "organizationId"=$1 AND code=$2', [orgId, roleFor[role]]);
      if (!roleRow) throw new Error(`Missing demo role ${roleFor[role]}`);
      const assignedBranches = role === "admin" ? [null] : role === "supervisor" ? [branchA, branchB] : [role === "warehouse" ? branchB : branchA];
      for (const assignedBranch of assignedBranches)
        await tx.query("INSERT INTO identity.user_role_assignments(id,organization_id,user_id,role_id,branch_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id,role_id,branch_id) DO UPDATE SET revoked_at=NULL,expires_at=NULL", [randomUUID(), orgId, userId, roleRow.id, assignedBranch]);
      await tx.query("DELETE FROM identity.login_challenges WHERE user_id=$1", [userId]);
      await tx.query("DELETE FROM identity.recovery_codes WHERE user_id=$1", [userId]);
      await tx.query("DELETE FROM identity.mfa_credentials WHERE user_id=$1", [userId]);
    }

    const categoryId = "de000000-0000-4000-8000-000000000041";
    await tx.query("INSERT INTO retail.categories(id,organization_id,code,name) VALUES($1,$2,'DEMO-GROCERY','Demo Grocery') ON CONFLICT(id) DO UPDATE SET name=excluded.name", [categoryId, orgId]);
    for (const product of products) {
      await tx.query("INSERT INTO retail.products(id,organization_id,sku,name,unit,active,category_id) VALUES($1,$2,$3,$4,'each',true,$5) ON CONFLICT(id) DO UPDATE SET name=excluded.name,active=true,category_id=excluded.category_id", [product.id, orgId, product.sku, product.name, categoryId]);
      await tx.query("INSERT INTO retail.barcodes(id,organization_id,product_id,code) VALUES($1,$2,$3,$4) ON CONFLICT(organization_id,code) DO NOTHING", [randomUUID(), orgId, product.id, product.barcode]);
      await tx.query("INSERT INTO inventory.product_policies(product_id,organization_id,expiry_required) VALUES($1,$2,false) ON CONFLICT(product_id) DO NOTHING", [product.id, orgId]);
      for (const branch of branchDefs) {
        await tx.query("INSERT INTO retail.branch_catalog(organization_id,branch_id,product_id,active,created_by,updated_by) VALUES($1,$2,$3,true,$4,$4) ON CONFLICT(branch_id,product_id) DO UPDATE SET active=true,updated_by=excluded.updated_by,updated_at=now()", [orgId, branch.id, product.id, userIds.admin]);
        await tx.query("INSERT INTO retail.prices(id,organization_id,branch_id,product_id,price,tax_bps,tax_inclusive) VALUES($1,$2,$3,$4,$5,$6,true) ON CONFLICT(branch_id,product_id) DO UPDATE SET price=excluded.price,tax_bps=excluded.tax_bps,tax_inclusive=true,updated_at=now()", [randomUUID(), orgId, branch.id, product.id, product.price, product.tax]);
        const lotId = `de000000-0000-4000-8000-${(parseInt(product.id.slice(-3), 16) + (branch.id === branchA ? 100 : 200)).toString(16).padStart(12, "0")}`;
        const sourceEvent = `de000000-0000-4000-8000-${(parseInt(product.id.slice(-3), 16) + (branch.id === branchA ? 300 : 400)).toString(16).padStart(12, "0")}`;
        const [bin] = await tx.query<{ id: string }>("SELECT id FROM inventory.bins WHERE branch_id=$1 AND code='SALES'", [branch.id]);
        await tx.query("INSERT INTO inventory.lots(id,organization_id,product_id,code,unit_cost,provenance,source_event) VALUES($1,$2,$3,$4,200,'found',$5) ON CONFLICT(id) DO NOTHING", [lotId, orgId, product.id, `DEMO-${branch.code}-${product.sku}`, sourceEvent]);
        await tx.query("INSERT INTO inventory.movements(id,organization_id,branch_id,product_id,bin_id,lot_id,quantity,unit_cost,kind,source_event,reference_id,leg_key,actor_id,request_id,reason) VALUES($1,$2,$3,$4,$5,$6,20,200,'opening',$7,$7,'demo-opening',$8,'client-demo-seed','Synthetic opening demo stock') ON CONFLICT(organization_id,kind,source_event,leg_key) DO NOTHING", [randomUUID(), orgId, branch.id, product.id, bin!.id, lotId, sourceEvent, userIds.admin]);
      }
    }

    const [supplier] = await tx.query<{ id: string }>("INSERT INTO procurement.suppliers(organization_id,code,name,address,tax_reference,payment_days) VALUES($1,'DEMO-SUP-01','Demo Foods Supplier','Synthetic demo supplier','DEMO-TAX-01',30) ON CONFLICT(organization_id,code) DO UPDATE SET name=excluded.name RETURNING id", [orgId]);
    const existingPo = await tx.query<{ id: string }>("SELECT id FROM procurement.documents WHERE organization_id=$1 AND branch_id=$2 AND kind='order' AND reference='DEMO-PO-001'", [orgId, branchB]);
    if (!existingPo[0]) {
      const poId = randomUUID();
      await tx.query("INSERT INTO procurement.documents(id,organization_id,branch_id,supplier_id,kind,state,reference,reason,created_by,supplier_snapshot,total,currency,terms_days,approval_steps,tolerance_bps) VALUES($1,$2,$3,$4,'order','draft','DEMO-PO-001','Sample draft purchase order for client demo',$5,$6,6400,'LKR',30,'[]',0)", [poId, orgId, branchB, supplier!.id, userIds.warehouse, JSON.stringify({ code: "DEMO-SUP-01", name: "Demo Foods Supplier" })]);
      await tx.query("INSERT INTO procurement.lines(organization_id,document_id,product_id,sku,name,unit,quantity,unit_cost,tax_bps,total) VALUES($1,$2,$3,'DEMO-RICE-1K','Demo Rice 1 kg','each',20,320,0,6400)", [orgId, poId, products[0].id]);
    }
  });
  const [assertions] = await db.query<{ branches: number; users: number; terminals: number; products: number; catalog_rows: number; opening_units: string; stocked_units: string; negative_stock_rows: number; suppliers: number; draft_orders: number }>(
    `SELECT
      (SELECT count(*)::int FROM public."Branch" WHERE "organizationId"=$1) AS branches,
      (SELECT count(*)::int FROM public."User" WHERE "organizationId"=$1) AS users,
      (SELECT count(*)::int FROM public."Terminal" WHERE "organizationId"=$1) AS terminals,
      (SELECT count(*)::int FROM retail.products WHERE organization_id=$1) AS products,
      (SELECT count(*)::int FROM retail.branch_catalog WHERE organization_id=$1 AND active) AS catalog_rows,
      (SELECT COALESCE(sum(quantity),0)::text FROM inventory.movements WHERE organization_id=$1 AND kind='opening' AND request_id='client-demo-seed') AS opening_units,
      (SELECT COALESCE(sum(quantity),0)::text FROM retail.stock WHERE organization_id=$1) AS stocked_units,
      (SELECT count(*)::int FROM retail.stock WHERE organization_id=$1 AND quantity<0) AS negative_stock_rows,
      (SELECT count(*)::int FROM procurement.suppliers WHERE organization_id=$1) AS suppliers,
      (SELECT count(*)::int FROM procurement.documents WHERE organization_id=$1 AND kind='order' AND state='draft') AS draft_orders`,
    [orgId],
  );
  const expected = { branches: 2, terminals: 2, products: 3, catalog_rows: 6, suppliers: 1, draft_orders: 1 } as const;
  if (!assertions || Number(assertions.opening_units) !== 120 || assertions.negative_stock_rows !== 0 ||
      (!hostedDemo && assertions.users !== 4) ||
      Object.entries(expected).some(([key, count]) => {
        const actual = assertions[key as keyof typeof expected];
        return hostedDemo ? actual < count : actual !== count;
      }))
    throw new Error(`Demo seed database assertion failed: ${JSON.stringify(assertions)}`);
  console.log("Demo seed is ready: branches, terminals, products, branch prices and stock, a supplier, and a draft purchase order.");
  console.log("DEMO_SEED_ASSERTIONS_PASS", JSON.stringify(assertions));
} finally {
  await db.onModuleDestroy();
}
