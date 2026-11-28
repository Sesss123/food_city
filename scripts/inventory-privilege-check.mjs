// Embedded diagnostic of the committed deployment grants. Native acceptance is a separate gate.
import { inventoryRuntime } from "../tests/integration/inventory-runtime.mjs";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
const r = await inventoryRuntime();
try {
  const product = await r.product();
  await r.receive(product, "2");
  await r.database.exec("CREATE ROLE inventory_runtime_check NOLOGIN");
  for (const name of ["identity", "retail", "inventory"]) {
    const sql = readFileSync(
      "infrastructure/" + name + "-runtime-grants.sql",
      "utf8",
    )
      .split("\n")
      .filter((line) => !line.trim().startsWith("\\"))
      .join("\n")
      .replaceAll(':"runtime_role"', "inventory_runtime_check");
    await r.database.exec(sql);
  }
  await r.database.exec("SET ROLE inventory_runtime_check");
  await assert.rejects(
    r.store.query(
      "UPDATE inventory.positions SET quantity=1 WHERE product_id=$1",
      [product],
    ),
  );
  await assert.rejects(
    r.store.query("UPDATE retail.stock SET quantity=1 WHERE product_id=$1", [
      product,
    ]),
  );
  await r.store.transaction("runtime-sale", (tx) =>
    r.ledger.issue(
      tx,
      r.owner,
      r.branch,
      [{ productId: product, quantity: "1" }],
      randomUUID(),
      randomUUID(),
    ),
  );
  await r.receiving.configureSite(
    r.owner,
    {
      branchId: r.branch,
      isWarehouse: true,
      pickingPolicy: "FIFO",
      sourceEvent: randomUUID(),
    },
    randomUUID(),
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).available,
    "1.000",
  );
  console.log(
    "PASS: non-owner runtime grants allow ledger projection/audited commands and reject direct balance writes",
  );
} finally {
  await r.database.exec("RESET ROLE");
  await r.close();
}
