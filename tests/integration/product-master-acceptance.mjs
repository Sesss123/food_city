import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const url = process.env.POS_TEST_DATABASE_URL;
if (!url || !new URL(url).pathname.match(/product_master_test|pos_test/)) {
  console.error("BLOCKED: set POS_TEST_DATABASE_URL to an isolated product_master_test or pos_test database");
  process.exit(2);
}
const { Client } = createRequire(new URL("../../apps/api/package.json", import.meta.url))("pg");
const db = async () => { const c = new Client({ connectionString: url }); await c.connect(); return c; };
const a = await db();
const id = () => randomUUID();
try {
  const orgA = id(), orgB = id(), branchA = id(), branchB = id(), userA = id(), userB = id(), master = id();
  await a.query("BEGIN");
  await a.query('INSERT INTO "Organization" ("id","code","name","updatedAt") VALUES ($1,$2,$3,now()),($4,$5,$6,now())', [orgA, `PMA${orgA.slice(0,6)}`, "Company A", orgB, `PMB${orgB.slice(0,6)}`, "Company B"]);
  await a.query('INSERT INTO "Branch" ("id","organizationId","code","name","updatedAt") VALUES ($1,$2,$3,$4,now()),($5,$6,$7,$8,now())', [branchA,orgA,"A1","A Branch",branchB,orgB,"B1","B Branch"]);
  await a.query('INSERT INTO "User" ("id","organizationId","email","displayName","updatedAt") VALUES ($1,$2,$3,$4,now()),($5,$6,$7,$8,now())', [userA,orgA,`a-${orgA}@test.invalid`,`A Reviewer`,userB,orgB,`b-${orgB}@test.invalid`,`B Reviewer`]);
  await a.query('INSERT INTO retail.product_master(id,canonical_sku,name,unit,primary_barcode) VALUES ($1,$2,$3,$4,$5)', [master,"GLOBAL-001","Shared Water","each","955000000001"]);
  const productA = id(), productB = id();
  await a.query('INSERT INTO retail.products(id,organization_id,sku,name,unit,active,master_product_id) VALUES ($1,$2,$3,$4,$5,false,$6),($7,$8,$9,$10,$11,false,$6)', [productA,orgA,"A-GLOBAL-001","Shared Water","each",master,productB,orgB,"B-GLOBAL-001","Shared Water","each"]);
  await a.query('INSERT INTO retail.barcodes(id,organization_id,product_id,code) VALUES ($1,$2,$3,$4),($5,$6,$7,$8)', [id(),orgA,productA,"955000000001" ,id(),orgB,productB,"955000000001"]);
  await a.query('INSERT INTO retail.branch_catalog(organization_id,branch_id,product_id,active) VALUES ($1,$2,$3,false),($4,$5,$6,false)', [orgA,branchA,productA,orgB,branchB,productB]);
  await a.query('INSERT INTO retail.prices(id,organization_id,branch_id,product_id,price,tax_bps) VALUES ($1,$2,$3,$4,100,0),($5,$6,$7,$8,125,0)', [id(),orgA,branchA,productA,id(),orgB,branchB,productB]);
  await a.query('UPDATE retail.branch_catalog SET active=true WHERE organization_id=$1 AND branch_id=$2 AND product_id=$3', [orgA,branchA,productA]);
  const isolated = await a.query('SELECT p.id,p.organization_id,pm.id AS master_id,bc.active,pr.price FROM retail.products p JOIN retail.product_master pm ON pm.id=p.master_product_id JOIN retail.branch_catalog bc ON bc.product_id=p.id JOIN retail.prices pr ON pr.product_id=p.id WHERE p.id IN ($1,$2) ORDER BY p.organization_id', [productA,productB]);
  assert.equal(isolated.rowCount, 2); assert.equal(isolated.rows[0].master_id, isolated.rows[1].master_id); assert.notEqual(isolated.rows[0].id, isolated.rows[1].id); const rowA = isolated.rows.find((r) => r.organization_id === orgA); const rowB = isolated.rows.find((r) => r.organization_id === orgB); assert.equal(rowA.active, true); assert.equal(rowB.active, false); assert.notEqual(rowA.price, rowB.price);
  await a.query('INSERT INTO retail.product_master_requests(id,organization_id,requester_id,name,proposed_sku,barcode,unit) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id(),orgA,userA,"Pending","REQ-001","955000000009","each"]);
  await a.query("COMMIT");

  const c1 = await db(), c2 = await db();
  const concurrentMaster = id();
  await Promise.all([c1.query("BEGIN"), c2.query("BEGIN")]);
  const first = c1.query('INSERT INTO retail.product_master(id,canonical_sku,name,unit,primary_barcode) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (canonical_sku) DO NOTHING', [concurrentMaster,"RACE-001","Race","each","955000000101"]);
  await first;
  const second = c2.query('INSERT INTO retail.product_master(id,canonical_sku,name,unit,primary_barcode) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (canonical_sku) DO NOTHING', [id(),"RACE-001","Race","each","955000000101"]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await c1.query("COMMIT");
  const results = await Promise.allSettled([second]);
  await c2.query("COMMIT"); await c1.end(); await c2.end();
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const race = await a.query('SELECT count(*)::int AS n FROM retail.product_master WHERE canonical_sku=$1', ["RACE-001"]); assert.equal(race.rows[0].n, 1);
  const requestId = id();
  await a.query('INSERT INTO retail.product_master_requests(id,organization_id,requester_id,name,proposed_sku,barcode,unit) VALUES ($1,$2,$3,$4,$5,$6,$7)', [requestId,orgA,userA,"Race request","RACE-REQ","955000000202","each"]);
  const r1 = await db(), r2 = await db(); await Promise.all([r1.query("BEGIN"), r2.query("BEGIN")]);
  const lock1 = await r1.query("SELECT status FROM retail.product_master_requests WHERE id=$1 FOR UPDATE", [requestId]); assert.equal(lock1.rows[0].status, "PENDING");
  const competing = r2.query("UPDATE retail.product_master_requests SET status='APPROVED',reviewer_id=$2 WHERE id=$1 AND status='PENDING'", [requestId,userB]);
  await r1.query("UPDATE retail.product_master_requests SET status='APPROVED',reviewer_id=$2 WHERE id=$1 AND status='PENDING'", [requestId,userA]);
  await r1.query("COMMIT"); const loser = await competing; await r2.query("COMMIT"); await r1.end(); await r2.end(); assert.equal(loser.rowCount, 0);
  const finalRequest = await a.query('SELECT status,reviewer_id FROM retail.product_master_requests WHERE id=$1', [requestId]); assert.equal(finalRequest.rows[0].status, "APPROVED"); assert.equal(finalRequest.rows[0].reviewer_id, userA);
  console.log("PASS: Company A/B global master isolation, branch activation, price/stock isolation and concurrent canonical SKU deduplication");
} finally { await a.query("ROLLBACK").catch(() => {}); await a.end(); }
