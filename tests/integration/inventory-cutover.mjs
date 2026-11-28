import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { inventoryRuntime } from "./inventory-runtime.mjs";
const org = randomUUID(),
  branch = randomUUID(),
  product = randomUUID();
const r = await inventoryRuntime(false, async (db) => {
  await db.query(
    'INSERT INTO public."Organization"(id,code,name,"updatedAt") VALUES($1,$2,$2,now())',
    [org, "CUTOVER-" + org.slice(0, 8)],
  );
  await db.query(
    'INSERT INTO public."Branch"(id,"organizationId",code,name,"updatedAt") VALUES($1,$2,$3,$3,now())',
    [branch, org, "CUTOVER"],
  );
  await db.query(
    "INSERT INTO retail.products(id,organization_id,sku,name,unit) VALUES($1,$2,'CUTOVER','Legacy fixture','kg')",
    [product, org],
  );
  await db.query(
    "INSERT INTO retail.stock(id,organization_id,branch_id,product_id,quantity) VALUES($1,$2,$3,$4,1.125)",
    [randomUUID(), org, branch, product],
  );
});
try {
  const [row] = await r.store.query(
    "SELECT quantity::text,unit_cost,expires_on,provenance FROM inventory.stock_detail WHERE product_id=$1",
    [product],
  );
  assert.equal(row.quantity, "1.125");
  assert.equal(row.unit_cost, null);
  assert.equal(row.expires_on, null);
  assert.equal(row.provenance, "legacy");
  assert.equal(
    (
      await r.store.query(
        "SELECT quantity::text FROM retail.stock WHERE product_id=$1",
        [product],
      )
    )[0].quantity,
    "1.125",
  );
  const [movement] = await r.store.query(
    "SELECT kind,quantity::text FROM inventory.movements WHERE product_id=$1",
    [product],
  );
  assert.equal(movement.kind, "opening");
  assert.equal(movement.quantity, "1.125");
  await assert.rejects(
    r.store.query("DELETE FROM inventory.movements WHERE product_id=$1", [
      product,
    ]),
  );
  console.log(
    "PASS: nonempty checkout cutover preserves weighted stock through immutable, explicitly unvalued legacy opening movement",
  );
} finally {
  await r.close();
}
