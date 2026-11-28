import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import { refreshBrowserStepUp } from "../../scripts/lib/playwright-auth-bridge.mjs";
import { totp } from "../../scripts/lib/e2e-totp.mjs";

test("real purchasing approvals, warehouse receipt and finance journals", async ({ page, browser }, info) => {
  test.skip(process.env.ERP_ACCEPTANCE !== "1");
  test.setTimeout(600000);
  page.setDefaultTimeout(30000);
  const api = process.env.AUTH_POS_API!, admin = new URL(process.env.AUTH_POS_URL!);
  admin.port = String(Number(admin.port) + 1);
  const identities = JSON.parse(readFileSync(process.env.AUTH_POS_FIXTURE_FILE!, "utf8"));
  const fresh = async (target: Page, identity = identities.requester) => {
    const me = await (await target.request.get(`${api}/api/v1/auth/me`)).json();
    // After three minutes the current counter is newer than the initial MFA counters.
    if (me.stepUpAt && Date.now() - Date.parse(me.stepUpAt) < 180000) return;
    await refreshBrowserStepUp(target.context(), api, admin.origin, identity, totp(identity.secret));
    console.log("ERP_REAL_STEP_UP_RENEWED");
  };
  await page.goto(admin.href);
  const post = async (path: string, data: unknown) => {
    const { csrfToken } = await (await page.request.get(`${api}/api/v1/auth/csrf`)).json();
    const response = await page.request.post(`${api}/api/v1/${path}`, { headers: { origin: admin.origin, "x-csrf-token": csrfToken }, data });
    expect(response.ok(), `${path}: ${response.status()}`).toBeTruthy(); return response.json();
  };
  const branch = await post("security/branches", { code: "ERP01", name: "ERP Acceptance Branch", timezone: "Asia/Colombo", active: true });
  const destination = await post("security/branches", { code: "ERP02", name: "ERP Destination Branch", timezone: "Asia/Colombo", active: true });
  const product = await post("pos/setup/products", { sku: "ERP-ITEM", name: "ERP Acceptance Item", unit: "each", plu: null, categoryId: null, barcodes: [`ERP-${randomUUID()}`] });
  const bin = await post("inventory/bins", { branchId: branch.id, sourceEvent: randomUUID(), code: "ERP-SHELF", name: "ERP sellable shelf", kind: "sellable" });
  const destinationBin = await post("inventory/bins", { branchId: destination.id, sourceEvent: randomUUID(), code: "ERP-DEST", name: "ERP destination shelf", kind: "sellable" });
  const mappings = [];
  for (const role of ["cash", "cash_clearing", "card", "qr", "revenue", "output_tax", "input_tax", "inventory", "cogs", "grni", "payable", "supplier_settlement", "variance", "transfer_clearing"]) {
    const category = role === "revenue" ? "revenue" : ["cogs", "variance"].includes(role) ? "expense" : ["output_tax", "grni", "payable"].includes(role) ? "liability" : "asset";
    const control = ["cash", "cash_clearing", "supplier_settlement"].includes(role) ? "cash" : role === "inventory" ? "inventory" : role === "payable" ? "payable" : ["output_tax", "input_tax"].includes(role) ? "tax" : "none";
    const account = await post("finance/commands/account", { branchId: branch.id, sourceEvent: randomUUID(), code: `ERP_${role}`, name: `ERP ${role}`, category, control }); mappings.push({ role, accountId: account.id });
  }
  const year = new Date().getUTCFullYear();
  await post("finance/commands/period", { branchId: branch.id, sourceEvent: randomUUID(), name: "ERP period", startsOn: `${year}-01-01`, endsOn: `${year}-12-31` });
  await post("finance/commands/profile", { branchId: branch.id, sourceEvent: randomUUID(), enabled: true, startsAt: new Date(Date.now()-86400000).toISOString(), mappings });
  await post("finance/commands/period", { branchId: destination.id, sourceEvent: randomUUID(), name: "ERP destination period", startsOn: `${year}-01-01`, endsOn: `${year}-12-31` });
  await post("finance/commands/profile", { branchId: destination.id, sourceEvent: randomUUID(), enabled: true, startsAt: new Date(Date.now()-86400000).toISOString(), mappings });
  const navigate = async (target: Page) => { await target.goto(new URL("/?module=procurement", admin).href); await target.getByRole("combobox", { name: "Branch", exact: true }).selectOption(branch.id); };
  const supervisor = await browser.newContext({ storageState: process.env.AUTH_POS_SUPERVISOR_STATE });
  const paymentSupervisor = await browser.newContext({ storageState: process.env.AUTH_POS_PAYMENT_STATE });
  try {
    const reviewer = await supervisor.newPage();
    const paymentReviewer = await paymentSupervisor.newPage();
    paymentReviewer.setDefaultTimeout(15000);
    reviewer.setDefaultTimeout(15000);
    await navigate(page);
    await page.getByLabel("Supplier code", { exact: true }).fill("ERP-SUP");
    await page.getByLabel("Supplier name", { exact: true }).fill("ERP Browser Supplier");
    await page.getByLabel("Address", { exact: true }).fill("Sandbox address");
    await page.getByLabel("Tax reference", { exact: true }).fill("ERP-TAX");
    await page.getByLabel("Payment terms in days").fill("30");
    const supplierResponse = page.waitForResponse(r=>r.url().endsWith("/procurement/commands/supplier") && r.request().method()==="POST");
    await page.getByRole("button", { name: "Create supplier", exact: true }).click();
    expect((await supplierResponse).ok()).toBeTruthy();
    await page.getByRole("button", { name: "Setup", exact: true }).click();
    await page.getByLabel("Approved quantity tolerance basis points").fill("0");
    await page.getByLabel("Additional approval threshold · LKR").fill("1000");
    const policyResponse = page.waitForResponse(r=>r.url().endsWith("/procurement/commands/policy") && r.request().method()==="POST");
    await page.getByRole("button", { name: "Set explicit two-level policy" }).click();
    expect((await policyResponse).ok()).toBeTruthy();
    const open = async (target: Page, reference: string, kind: string) => {
      await navigate(target); await target.getByRole("button", { name: "Documents", exact: true }).click();
      await target.getByLabel("Document kind").selectOption(kind);
      await target.getByLabel("Procurement search").fill(reference);
      const row = target.getByRole("row").filter({ hasText: reference });
      await expect(row).toHaveCount(1);
      const openButton = row.getByRole("button", { name: "Open", exact: true });
      await expect(openButton).toBeVisible();
      await expect(openButton).toBeEnabled();
      // The responsive data table can place the action at the viewport's lower
      // edge. Center it before clicking so browser hit testing is deterministic.
      await openButton.evaluate((element) => element.scrollIntoView({ block: "center", inline: "center" }));
      const opened = target.waitForResponse((response) =>
        response.url().includes("/procurement/documents/") && response.request().method() === "GET",
      );
      await openButton.click({ timeout: 30000 });
      expect((await opened).ok(), `open ${reference} returned an error`).toBeTruthy();
      await expect(target.getByRole("dialog")).toBeVisible();
      return target.getByRole("dialog");
    };
    const create = async (kind: string, reference: string, parent?: string, parentQuantity?: string, returnPositionId?: string, paymentAmount="100") => {
      await fresh(page);
      await navigate(page); await page.getByRole("button", { name: "Create", exact: true }).click();
      await page.getByRole("combobox", { name: "Document type", exact: true }).selectOption(kind);
      await page.getByRole("combobox", { name: "Supplier", exact: true }).selectOption({ label: "ERP Browser Supplier" });
      await page.getByLabel("Document / supplier reference", { exact: true }).fill(reference);
      await page.getByLabel("Reason / negotiated terms").fill("Real browser acceptance");
      if(parent){
        await page.getByLabel("Parent document ID", { exact: true }).fill(parent);
        const loaded = page.waitForResponse(r => r.url().includes(`/procurement/documents/${parent}`) && r.request().method() === "GET");
        await page.getByRole("button", { name: "Load parent quantities and prices" }).click();
        await loaded;
        // Parent loading is asynchronous; wait until its state has populated the line before overriding it.
        if (kind !== "payment") {
          await expect(page.getByRole("combobox", { name: "Product", exact: true })).toBeDisabled();
          await expect(page.getByLabel("Base quantity", { exact: true })).toHaveValue("6.000");
        }
        if(parentQuantity) await page.getByLabel("Base quantity", { exact: true }).fill(parentQuantity);
        if(kind === "return" && returnPositionId) await page.getByLabel("Stock position ID", { exact: true }).fill(returnPositionId);
      }
    else { await page.getByRole("combobox", { name: "Product", exact: true }).selectOption(product.id); await page.getByLabel("Base quantity", { exact: true }).fill(["requisition","order"].includes(kind) ? "6" : "4"); await page.getByLabel("Cost / base unit").fill("50"); }
      if(kind==="invoice") await page.getByLabel("Invoice due date").fill(`${year}-12-31`);
      if(kind==="payment") await page.getByLabel("Payment amount · LKR").fill(paymentAmount);
      const response = page.waitForResponse(r=>r.url().endsWith("/procurement/commands/create") && r.request().method()==="POST");
      await page.getByRole("button", { name: "Create immutable draft" }).click();
      const saved=await response; expect(saved.ok()).toBeTruthy();
      const document=await saved.json();
      await expect(page.getByRole("button", { name: "Create immutable draft", exact: true })).toBeEnabled();
      return document;
    };
    const approve = async (reference: string, kind: string, actor = reviewer) => {
      await fresh(page);
      await fresh(actor, actor === reviewer ? identities.approver : identities.reviewer2);
      let dialog=await open(page,reference,kind);
      await expect(dialog.getByRole("button", { name: "Submit for approval" })).toBeEnabled();
      const submitted=page.waitForResponse(r=>r.url().endsWith("/submit")&&r.request().method()==="POST");
      await dialog.getByRole("button", { name: "Submit for approval" }).click();
      const submittedResponse=await submitted; expect(submittedResponse.ok(), `submit ${kind}: ${submittedResponse.status()}`).toBeTruthy();
      expect((await submittedResponse.json()).state).toBe("pending");
      await expect(dialog).toContainText("pending");
      dialog=await open(actor,reference,kind);
      await dialog.getByRole("combobox", { name: "Decision", exact: true }).selectOption("true");
      await dialog.getByLabel("Review evidence / reason").fill("Independent evidence review");
      const response=actor.waitForResponse(r=>r.url().endsWith("/decide") && r.request().method()==="POST");
      await dialog.getByRole("button", { name: "Record independent decision" }).click(); expect((await response).ok()).toBeTruthy();
      await expect(dialog).toContainText("approved");
    };
    const requisition=await create("requisition","ERP-REQ"); await approve("ERP-REQ","requisition");
    const order=await create("order","ERP-PO",requisition.id); await approve("ERP-PO","order");
    const orderDialog=await open(page,"ERP-PO","order");
    await orderDialog.getByLabel("Supplier delivery reference").fill("ERP-DELIVERY");
    await orderDialog.getByRole("combobox", { name: "PO line", exact: true }).selectOption({ index: 1 });
    await orderDialog.getByLabel("Actual planned base quantity").fill("6");
    const deliveryResponse=page.waitForResponse(r=>r.url().endsWith("/delivery") && r.request().method()==="POST");
    await orderDialog.getByRole("button", { name: "Create linked approved GRN" }).click(); const deliveryResult=await deliveryResponse;expect(deliveryResult.ok()).toBeTruthy();const linkedGrn=await deliveryResult.json();
    await orderDialog.getByRole("combobox", { name: "Approved GRN line", exact: true }).selectOption({ index: 1 });
    await orderDialog.getByLabel("Received base quantity", { exact: true }).fill("3");
    await orderDialog.getByLabel("Observed supplier lot", { exact: true }).fill("ERP-LOT-A");
    await orderDialog.getByRole("combobox", { name: "Receiving location", exact: true }).selectOption(bin.id);
    const receiveResponse=page.waitForResponse(r=>r.url().endsWith("/receive") && r.request().method()==="POST");
    await orderDialog.getByRole("button", { name: "Post to inventory ledger" }).click(); expect((await receiveResponse).ok()).toBeTruthy();
    expect((await (await page.request.get(`${api}/api/v1/inventory/grns/${linkedGrn.grnId}`)).json()).state).toBe("receiving");
    await orderDialog.getByLabel("Received base quantity", { exact: true }).fill("3");
    await orderDialog.getByLabel("Observed supplier lot", { exact: true }).fill("ERP-LOT-B");
    const secondReceipt=page.waitForResponse(r=>r.url().endsWith("/receive") && r.request().method()==="POST");
    await orderDialog.getByRole("button", { name: "Post to inventory ledger" }).click(); expect((await secondReceipt).ok()).toBeTruthy();
    expect((await (await page.request.get(`${api}/api/v1/inventory/grns/${linkedGrn.grnId}`)).json()).state).toBe("received");
    await orderDialog.getByRole("button", { name: "Close inventory dialog" }).click();
    const invoice=await create("invoice","ERP-INV",order.id);
    const invoiceDialog=await open(reviewer,"ERP-INV","invoice");
    await invoiceDialog.getByRole("button", { name: "Run three-way matching" }).click(); await expect(invoiceDialog).toContainText("matched");
    const posted=reviewer.waitForResponse(r=>r.url().endsWith("/post") && r.request().method()==="POST");
    await invoiceDialog.getByRole("button", { name: "Post verified document" }).click(); expect((await posted).ok()).toBeTruthy();
    await reviewer.screenshot({ path: info.outputPath("posted-invoice.png"), fullPage: true });
    await invoiceDialog.getByRole("button", { name: "Close inventory dialog" }).click();
    const {Client}=createRequire(new URL("../../apps/api/package.json",import.meta.url))("pg");
    const positionDb=new Client({connectionString:process.env.AUTH_POS_DATABASE_URL});await positionDb.connect();
    let returnPositionId:string;
    try { returnPositionId=(await positionDb.query("SELECT p.id FROM inventory.positions p JOIN inventory.lots l ON l.id=p.lot_id WHERE p.branch_id=$1 AND p.product_id=$2 AND l.code='ERP-LOT-A' AND p.quantity>0",[branch.id,product.id])).rows[0]?.id; }
    finally { await positionDb.end(); }
    expect(returnPositionId!).toBeTruthy();
    const returnDoc=await create("return","ERP-RETURN",order.id,"1",returnPositionId!);
    await approve("ERP-RETURN","return");
    const returnDialog=await open(reviewer,"ERP-RETURN","return");
    const returnPosted=reviewer.waitForResponse(r=>r.url().endsWith("/post")&&r.request().method()==="POST");
    await returnDialog.getByRole("button",{name:"Post verified document"}).click(); expect((await returnPosted).ok()).toBeTruthy();
    await returnDialog.getByRole("button",{name:"Close inventory dialog"}).click();
    const credit=await create("credit","ERP-CREDIT",invoice.id,"1");
    await approve("ERP-CREDIT","credit");
    const creditDialog=await open(reviewer,"ERP-CREDIT","credit");
    const creditPosted=reviewer.waitForResponse(r=>r.url().endsWith("/post")&&r.request().method()==="POST");
    await creditDialog.getByRole("button",{name:"Post verified document"}).click(); expect((await creditPosted).ok()).toBeTruthy();
    await creditDialog.getByRole("button",{name:"Close inventory dialog"}).click();
    for (const [reference,amount] of [["ERP-PAY-1","100"],["ERP-PAY-2","150"]]) {
      await create("payment", reference, invoice.id, undefined, undefined, amount);
      await approve(reference, "payment", paymentReviewer);
      const dialog = await open(page, reference, "payment");
      const uploaded = page.waitForResponse(r => r.url().endsWith("/upload") && r.request().method() === "POST");
      await dialog.getByLabel("Attach PDF / text evidence (maximum 2 MB)").setInputFiles({ name: "sandbox-settlement.txt", mimeType: "text/plain", buffer: Buffer.from("Disposable test evidence; no real bank transfer") });
      const attachment = await uploaded; expect(attachment.ok()).toBeTruthy();
      const document = await attachment.json();
      await dialog.getByLabel("Bank / cash settlement reference").fill(reference);
      await dialog.getByLabel("Attached evidence document ID").fill(document.id);
      await dialog.getByLabel("Actual settlement date").fill(new Date().toISOString().slice(0,10));
      const settled = page.waitForResponse(r => r.url().endsWith("/settle") && r.request().method() === "POST");
      await dialog.getByRole("button", { name: "Record settlement evidence" }).click();
      const settlement = await settled; expect(settlement.ok()).toBeTruthy();
      expect((await settlement.json()).outstanding).toBe(reference === "ERP-PAY-1" ? "150.0000" : "0.0000");
      await expect(dialog).toContainText("settled");
      await dialog.getByRole("button", { name: "Close inventory dialog" }).click();
      await page.getByRole("button", { name: "Payables", exact: true }).click();
      await page.getByLabel("Procurement search").fill("ERP-INV");
      const payable = page.getByRole("row").filter({ hasText: "ERP-INV" });
      await expect(payable).toContainText(reference === "ERP-PAY-1" ? "150.0000" : "0.0000");
    }
    const warehouse = new URL(admin); warehouse.port = String(Number(admin.port) + 1);
    await page.goto(warehouse.href);
    await page.getByRole("combobox", { name: "Inventory branch", exact: true }).selectOption(branch.id);
    await page.getByRole("button", { name: "Stock", exact: true }).click();
    const stockRows = page.getByRole("row").filter({ hasText: "ERP Acceptance Item" });
    await expect(stockRows).toHaveCount(2, { timeout: 30000 });
    await expect(stockRows.filter({ hasText: "ERP-LOT-A" })).toContainText("2.000");
    await expect(stockRows.filter({ hasText: "ERP-LOT-B" })).toContainText("3.000");
    await stockRows.filter({ hasText: "ERP-LOT-A" }).getByRole("button", { name: "Open", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("ERP-LOT");
    await page.getByRole("button", { name: "Close inventory dialog" }).click();
    await page.getByRole("button", { name: "Reports", exact: true }).click();
    await page.getByRole("combobox", { name: "Inventory report type" }).selectOption("valuation");
    // Before transfers/count adjustments, six received units less one supplier
    // return remain in stock at LKR 50 each.
    await expect(page.getByRole("row").filter({ hasText: "ERP-ITEM" })).toContainText("250.0000");
    await page.screenshot({ path: info.outputPath("warehouse-valuation.png"), fullPage: true });
    const warehouseOpen = async (target: Page, selectedBranch: string, id: string) => {
      await fresh(target, target === reviewer ? identities.approver : identities.requester);
      await target.goto(warehouse.href);
      await target.getByRole("combobox", { name: "Inventory branch", exact: true }).selectOption(selectedBranch);
      await target.getByRole("button", { name: "Transfers", exact: true }).click();
      await target.getByRole("row").filter({ has: target.getByTitle(id, { exact: true }) }).getByRole("button", { name: "Open", exact: true }).click();
      return target.getByRole("dialog");
    };
    const createTransfer = async (quantity: string, reason: string) => {
      await page.getByRole("button", { name: "Transfers", exact: true }).click();
      await page.getByRole("combobox", { name: "Source warehouse / branch", exact: true }).selectOption(branch.id);
      await page.getByRole("combobox", { name: "Destination branch", exact: true }).selectOption(destination.id);
      await page.getByRole("combobox", { name: "Product", exact: true }).selectOption(product.id);
      await page.getByLabel("Requested quantity", { exact: true }).fill(quantity);
      await page.locator("form").filter({ hasText: "Request stock distribution" }).getByLabel("Reason / evidence", { exact: true }).fill(reason);
      const response = page.waitForResponse(r => r.url().endsWith("/inventory/transfers") && r.request().method() === "POST");
      await page.getByRole("button", { name: "Request transfer", exact: true }).click();
      const created = await response; expect(created.status()).toBe(201); return created.json();
    };
    const canceledTransfer=await createTransfer("1","Cancel before approval");
    const canceledDialog=await warehouseOpen(page,branch.id,canceledTransfer.id);
    page.once("dialog",dialog=>dialog.accept());
    const canceledResponse=page.waitForResponse(r=>r.url().endsWith(`/inventory/transfers/${canceledTransfer.id}/cancel`)&&r.request().method()==="POST");
    await canceledDialog.getByRole("button",{name:"Cancel transfer request",exact:true}).click();
    expect((await canceledResponse).status()).toBe(201);await expect(canceledDialog).toContainText("canceled");
    await canceledDialog.getByRole("button",{name:"Close inventory dialog"}).click();
    const repeatCancelCsrf=(await(await page.request.get(`${api}/api/v1/auth/csrf`)).json()).csrfToken;
    expect((await page.request.post(`${api}/api/v1/inventory/transfers/${canceledTransfer.id}/cancel`,{headers:{origin:admin.origin,"x-csrf-token":repeatCancelCsrf},data:{sourceEvent:randomUUID()}})).status()).toBe(409);
    const transfer=await createTransfer("3","Partial receipt with one unit shortage");
    let transferDialog = await warehouseOpen(reviewer, branch.id, transfer.id);
    await transferDialog.getByRole("button", { name: "Approve source dispatch", exact: true }).click();
    await expect(transferDialog).toContainText("approved");
    transferDialog = await warehouseOpen(page, branch.id, transfer.id);
    await transferDialog.getByLabel("Pick ERP-ITEM", { exact: true }).fill("3");
    await transferDialog.getByRole("button", { name: "Reserve the actual picked quantities", exact: true }).click();
    await expect(transferDialog).toContainText("picked");
    const dispatchButton=transferDialog.getByRole("button", { name: "Dispatch picked stock into transit", exact: true });
    await expect(dispatchButton).toBeVisible();
    await expect(dispatchButton).toBeEnabled();
    const dispatchResponse=page.waitForResponse(r=>r.url().endsWith(`/inventory/transfers/${transfer.id}/dispatch`)&&r.request().method()==="POST");
    await dispatchButton.click();
    const dispatched=await dispatchResponse;
    expect(dispatched.status(),`dispatch HTTP ${dispatched.status()}: ${await dispatched.text()}`).toBe(201);
    await expect(transferDialog).toContainText("in_transit");
    transferDialog = await warehouseOpen(page, destination.id, transfer.id);
    await transferDialog.getByRole("combobox", { name: "Sellable destination", exact: true }).selectOption(destinationBin.id);
    // Allocation IDs are generated independently and their display order is
    // not a stable FIFO contract. Read the actual picked allocation capacities
    // and receive two units across those rows rather than assuming row zero
    // can hold two units.
    const pickedTransferResponse=await page.request.get(`${api}/api/v1/inventory/transfers/${transfer.id}`);
    expect(pickedTransferResponse.status()).toBe(200);
    const pickedTransfer=await pickedTransferResponse.json() as {allocations:{id:string;quantity:string;good:string;held:string;lost:string}[]};
    let receiptRemaining=1000, quarantineRemaining=1000;
    for(const allocation of pickedTransfer.allocations){
      const available=Math.round(Number(allocation.quantity)*1000)-Math.round(Number(allocation.good)*1000)-Math.round(Number(allocation.held)*1000)-Math.round(Number(allocation.lost)*1000);
      const received=Math.min(Math.max(available,0),receiptRemaining);
      const held=Math.min(Math.max(available-received,0),quarantineRemaining);
      const amount=(received/1000).toFixed(3).replace(/\.?0+$/g,"");
      const holdAmount=(held/1000).toFixed(3).replace(/\.?0+$/g,"");
      await transferDialog.getByRole("textbox",{name:`Good quantity ${allocation.id}`}).fill(amount||"0");
      await transferDialog.getByRole("textbox",{name:`Quarantine quantity ${allocation.id}`}).fill(holdAmount||"0");
      receiptRemaining-=received;quarantineRemaining-=held;
    }
    expect(receiptRemaining,"picked allocations must cover the one sellable receipt").toBe(0);
    expect(quarantineRemaining,"picked allocations must cover the one quarantined receipt").toBe(0);
    await transferDialog.getByLabel("Receipt evidence / discrepancy note").fill("One unit verified sellable; one isolated in quarantine pending inspection");
    const partialReceiptResponse=page.waitForResponse(r=>r.url().endsWith(`/inventory/transfers/${transfer.id}/receive`)&&r.request().method()==="POST");
    await transferDialog.getByRole("button", { name: "Record receipt; retain any shortage in transit", exact: true }).click();
    const partialReceiptResult=await partialReceiptResponse;
    const partialReceiptRequest = partialReceiptResult.request().postDataJSON() as Record<string, unknown>;
    expect(partialReceiptResult.ok(),`partial receipt ${partialReceiptResult.status()}: ${await partialReceiptResult.text()}; payload=${JSON.stringify(partialReceiptRequest)}`).toBeTruthy();
    await expect(transferDialog).toContainText("discrepancy");
    await page.screenshot({ path: info.outputPath("warehouse-transfer.png"), fullPage: true });
    await transferDialog.getByRole("button", { name: "Close inventory dialog" }).click();
    // Count a real shortage and restore it through a separately reviewed adjustment.
    await page.getByRole("button", { name: "Counts", exact: true }).click();
    await page.getByRole("combobox", { name: "Count location", exact: true }).selectOption(destinationBin.id);
    await page.getByRole("combobox", { name: "Count type", exact: true }).selectOption("physical");
    await page.getByRole("combobox", { name: "Optional product scope", exact: true }).selectOption(product.id);
    await page.locator("form").filter({ hasText: "Start a physical or cycle count" }).getByLabel("Reason / evidence", { exact: true }).fill("Disposable physical count: destination shelf is short by one unit");
    const counted = page.waitForResponse(r => r.url().endsWith("/inventory/counts") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Capture quantity / revision snapshot", exact: true }).click();
    const countResponse = await counted; expect(countResponse.ok()).toBeTruthy(); const count = await countResponse.json();
    const countDetailsResponse=await page.request.get(`${api}/api/v1/inventory/counts/${count.id}`);
    expect(countDetailsResponse.status()).toBe(200);
    const countDetails=await countDetailsResponse.json() as {lines:{id:string}[]};
    expect(countDetails.lines.length,"the physical count snapshot must include destination positions").toBeGreaterThan(0);
    await page.getByRole("row").filter({ has: page.getByTitle(count.id, { exact: true }) }).getByRole("button", { name: "Open", exact: true }).click();
    let controlDialog = page.getByRole("dialog");
    for(let index=0;index<countDetails.lines.length;index++)
      await controlDialog.getByRole("textbox",{name:`Count ${countDetails.lines[index].id}`}).fill("0");
    const captured = page.waitForResponse(r => r.url().endsWith(`/counts/${count.id}/capture`) && r.request().method() === "POST");
    await controlDialog.getByRole("button", { name: "Save actual counts", exact: true }).click(); expect((await captured).ok()).toBeTruthy();
    await controlDialog.getByRole("button", { name: "Submit captured count for approval", exact: true }).click();
    await expect(controlDialog).toContainText("submitted");
    const reviewInventory = async () => {
      await fresh(page);
      await fresh(reviewer, identities.approver);
      await controlDialog.getByRole("button", { name: "Request inventory approval", exact: true }).click();
      await expect(controlDialog.getByLabel("Approval ID", { exact: true })).not.toHaveValue("");
      const approvalId = await controlDialog.getByLabel("Approval ID", { exact: true }).inputValue();
      await reviewer.goto(new URL("/approvals",admin).href);
      const approval = reviewer.getByRole("listitem").filter({ hasText: approvalId });
      const approved = reviewer.waitForResponse(r => r.url().endsWith(`/${approvalId}/decision`) && r.request().method() === "POST");
      await approval.getByRole("button", { name: "Approve", exact: true }).click(); expect((await approved).ok()).toBeTruthy();
      const posting = page.waitForResponse(r => /\/api\/v1\/inventory\/(?:counts|adjustments)\/[^/]+\/post$/.test(new URL(r.url()).pathname) && r.request().method() === "POST");
      await controlDialog.getByRole("button", { name: "Post reviewed inventory movements", exact: true }).click();
      const postingResponse = await posting;
      expect(postingResponse.ok(), `inventory post ${postingResponse.status()}: ${await postingResponse.text()}`).toBeTruthy();
      await expect(controlDialog).toContainText("posted");
      await controlDialog.getByRole("button", { name: "Close inventory dialog" }).click();
    };
    await reviewInventory();
    // A received shortage remains in transit until an independently reviewed
    // transfer-loss adjustment posts the exact outstanding unit.
    transferDialog=await warehouseOpen(page,destination.id,transfer.id);
    const lossForm=transferDialog.locator("form").filter({hasText:"Request outstanding transit loss write-off"});
    await lossForm.getByLabel("Loss investigation / evidence",{exact:true}).fill("Carrier shortage investigated; one unit confirmed lost");
    const lossResponse=page.waitForResponse(r=>r.url().endsWith(`/inventory/transfers/${transfer.id}/loss`)&&r.request().method()==="POST");
    await lossForm.getByRole("button",{name:"Create approved-loss adjustment request",exact:true}).click();
    const loss=await lossResponse;expect(loss.status()).toBe(201);const lossAdjustment=await loss.json();
    await transferDialog.getByRole("button",{name:"Close inventory dialog"}).click();
    await page.getByRole("combobox",{name:"Inventory branch",exact:true}).selectOption(branch.id);
    await page.getByRole("button",{name:"Adjustments",exact:true}).click();
    await page.getByRole("row").filter({has:page.getByTitle(lossAdjustment.id,{exact:true})}).getByRole("button",{name:"Open",exact:true}).click();
    controlDialog=page.getByRole("dialog");await reviewInventory();
    transferDialog=await warehouseOpen(page,branch.id,transfer.id);
    await expect(transferDialog).toContainText("completed_with_loss");
    await transferDialog.getByRole("button",{name:"Close inventory dialog"}).click();
    await page.getByRole("button", { name: "Stock", exact: true }).click();
    await page.getByRole("row").filter({ hasText: "ERP Acceptance Item" }).getByRole("button", { name: "Open", exact: true }).click();
    const adjustmentForm = page.getByRole("dialog").locator("form").filter({ hasText: "Request approved stock adjustment" });
    await adjustmentForm.getByRole("combobox", { name: "Adjustment type", exact: true }).selectOption("adjustment");
    await adjustmentForm.getByRole("textbox", { name: /^Signed base delta \/ release quantity/ }).fill("1");
    await adjustmentForm.getByLabel("Reason / evidence", { exact: true }).fill("Disposable recount: verified missing unit found on same lot");
    const adjusted = page.waitForResponse(r => r.url().endsWith("/inventory/adjustments") && r.request().method() === "POST");
    await adjustmentForm.getByRole("button", { name: "Create adjustment evidence", exact: true }).click();
    const adjustmentResponse = await adjusted; expect(adjustmentResponse.ok()).toBeTruthy(); const adjustment = await adjustmentResponse.json();
    await page.getByRole("button", { name: "Close inventory dialog" }).click();
    await page.getByRole("button", { name: "Adjustments", exact: true }).click();
    await page.getByRole("row").filter({ has: page.getByTitle(adjustment.id, { exact: true }) }).getByRole("button", { name: "Open", exact: true }).click();
    controlDialog = page.getByRole("dialog");
    await reviewInventory();
    await page.goto(new URL("/?module=finance", admin).href);
    await page.getByRole("combobox", { name: "Branch", exact: true }).selectOption(branch.id);
    await page.getByRole("row").filter({ hasText: invoice.id }).getByRole("button", { name: "Open", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("ERP_payable");
    await page.getByRole("button", { name: "Close inventory dialog" }).click();
    await page.getByRole("button", { name: "reports", exact: true }).click();
    await page.getByLabel("From", { exact: true }).fill(`${year}-01-01`);
    await page.getByLabel("As of / to", { exact: true }).fill(`${year}-12-31`);
    await expect(page.getByRole("row").filter({ hasText: "ERP_inventory" })).toContainText("150.0000");
    await expect(page.getByRole("row").filter({ hasText: "ERP_payable" })).toContainText("0.0000");
    await page.screenshot({ path: info.outputPath("finance-trial-balance.png"), fullPage: true });
    const db=new Client({connectionString:process.env.AUTH_POS_DATABASE_URL}); await db.connect();
    try {
      const row=(await db.query(`SELECT
        (SELECT quantity::text FROM retail.stock WHERE branch_id=$1 AND product_id=$2) AS source_stock,
        (SELECT quantity::text FROM retail.stock WHERE branch_id=$4 AND product_id=$2) AS destination_stock,
        (SELECT total::text FROM procurement.documents WHERE id=$3) AS invoice,
        (SELECT sum(e.amount)::text FROM procurement.ap_entries e JOIN procurement.payables p ON p.id=e.payable_id WHERE p.invoice_id=$3) AS outstanding,
        (SELECT count(*)::int FROM procurement.settlements s JOIN procurement.payables p ON p.id=s.payable_id WHERE p.invoice_id=$3) AS settlements,
        (SELECT state FROM inventory.transfers WHERE id=$5) AS transfer_state,
        (SELECT count(*)::int FROM inventory.transfer_receipts WHERE transfer_id=$5) AS receipts,
        (SELECT count(*)::int FROM procurement.events WHERE document_id=$3 AND action='document.posted') AS invoice_events,
        (SELECT count(*)::int FROM procurement.events e JOIN procurement.documents d ON d.id=e.document_id WHERE d.parent_id=$3 AND e.action='payment.evidenced') AS settlement_events,
        (SELECT count(*)::int FROM identity.audit_records WHERE target_id=$5::text AND action IN ('inventory.transfer.approved','inventory.transfer.picked','inventory.transfer.dispatched','inventory.transfer.received')) AS transfer_events,
        (SELECT count(*)::int FROM (SELECT j.id FROM finance.journals j JOIN finance.lines l ON l.journal_id=j.id WHERE j.branch_id IN ($1,$4) GROUP BY j.id HAVING sum(l.debit)<>sum(l.credit)) bad) AS unbalanced
      `,[branch.id,product.id,invoice.id,destination.id,transfer.id])).rows[0];
      // One good unit and one held unit are received, with one unit lost in
      // transit. The held unit remains in stock but is excluded from saleable
      // quantity; the controlled recount adds one verified unit at source.
      // retail.stock is the sellable balance; the held unit lives only in the
      // quarantine position and is asserted separately below.
       expect(row).toEqual({source_stock:"3.000",destination_stock:"0.000",invoice:"300.0000",outstanding:"0.0000",settlements:2,transfer_state:"completed_with_loss",receipts:1,invoice_events:1,settlement_events:2,transfer_events:4,unbalanced:0});
      expect((await db.query("SELECT count(*)::int AS n,sum(quantity)::text AS q FROM procurement.documents d JOIN procurement.lines l ON l.document_id=d.id WHERE d.id=$1 AND d.state='posted'",[returnDoc.id])).rows[0]).toEqual({n:1,q:"1.000"});
      expect((await db.query("SELECT count(*)::int AS n,sum(e.amount)::text AS amount FROM procurement.ap_entries e WHERE e.document_id=$1 AND e.kind='credit'",[credit.id])).rows[0]).toEqual({n:1,amount:"-50.0000"});
      expect((await db.query("SELECT count(*)::int AS n,sum((details->0->>'quantity')::numeric)::numeric(12,3)::text AS quantity FROM inventory.receipts WHERE grn_id=$1",[linkedGrn.grnId])).rows[0]).toEqual({n:2,quantity:"6.000"});
      expect((await db.query("SELECT count(*)::int AS n FROM inventory.transfers WHERE id=$1 AND state='canceled'",[canceledTransfer.id])).rows[0].n).toBe(1);
      expect((await db.query("SELECT count(*)::int AS n FROM inventory.movements WHERE reference_id=$1",[canceledTransfer.id])).rows[0].n).toBe(0);
      expect((await db.query("SELECT count(*)::int AS n FROM identity.audit_records WHERE target_id=$1 AND action='inventory.transfer.canceled'",[canceledTransfer.id])).rows[0].n).toBe(1);
      const balances = (await db.query(`SELECT a.code, sum(l.debit-l.credit)::text AS balance
        FROM finance.lines l JOIN finance.journals j ON j.id=l.journal_id JOIN finance.accounts a ON a.id=l.account_id
        WHERE j.branch_id IN ($1,$2) AND j.state='posted' GROUP BY a.code ORDER BY a.code`, [branch.id,destination.id])).rows;
      const ledger = Object.fromEntries(balances.map((entry: {code:string;balance:string}) => [entry.code,entry.balance]));
       expect(ledger).toMatchObject({ ERP_inventory:"200.0000", ERP_grni:"0.0000", ERP_payable:"0.0000", ERP_supplier_settlement:"-250.0000", ERP_transfer_clearing:"0.0000" });
      expect((await db.query("SELECT count(*)::int AS held_positions,sum(quantity)::text AS quantity FROM inventory.positions p JOIN inventory.bins b ON b.id=p.bin_id WHERE p.branch_id=$1 AND p.product_id=$2 AND b.kind='quarantine'",[destination.id,product.id])).rows[0]).toEqual({held_positions:1,quantity:"1.000"});
      expect((await db.query("SELECT state FROM inventory.counts WHERE id=$1",[count.id])).rows).toEqual([{state:"posted"}]);
      expect((await db.query("SELECT state FROM inventory.adjustments WHERE id=$1",[adjustment.id])).rows).toEqual([{state:"posted"}]);
      const controlMovements = (await db.query(`SELECT kind,count(*)::int AS postings,sum(quantity)::text AS quantity
        FROM inventory.movements WHERE reference_id IN ($1,$2) GROUP BY kind ORDER BY kind`,[count.id,adjustment.id])).rows;
      expect(controlMovements).toEqual([{kind:"adjustment",postings:1,quantity:"1.000"},{kind:"stocktake",postings:1,quantity:"-1.000"}]);
      console.log("ERP_POSTGRES_RECONCILIATION_PASS",JSON.stringify(row));
      console.log("ERP_PARTIAL_GRN_RETURN_CREDIT_PASS",JSON.stringify({received:6,receipts:2,returned:1,credited:100,returnId:returnDoc.id,creditId:credit.id}));
      console.log("ERP_POSTGRES_LEDGER_PASS",JSON.stringify(ledger));
    } finally {await db.end();}
    const restricted = await browser.newContext({ storageState: process.env.AUTH_POS_RESTRICTED_STATE });
    try {
      const denied = await restricted.newPage();
      for (const path of [`procurement/list/payables?branchId=${branch.id}`, `inventory/stock?branchId=${branch.id}`, `finance/list/journals?branchId=${branch.id}`]) {
        const response = await denied.request.get(`${api}/api/v1/${path}`);
        expect(response.status(), path).toBe(403);
      }
      await denied.goto(new URL("/?module=procurement",admin).href);
      await expect(denied.getByRole("button",{name:"Create supplier",exact:true})).toHaveCount(0);
      const deniedCancelCsrf=(await(await denied.request.get(`${api}/api/v1/auth/csrf`)).json()).csrfToken;
      expect((await denied.request.post(`${api}/api/v1/inventory/transfers/${canceledTransfer.id}/cancel`,{headers:{origin:admin.origin,"x-csrf-token":deniedCancelCsrf},data:{sourceEvent:randomUUID()}})).status()).toBe(403);
      const csrfDenied = await page.request.post(`${api}/api/v1/finance/commands/account`, { headers: {origin:admin.origin,"x-csrf-token":"invalid-disposable-token"}, data:{branchId:branch.id,sourceEvent:randomUUID(),code:"DENIED",name:"Denied",category:"asset",control:"none"} });
      expect(csrfDenied.status()).toBe(403);
      console.log("ERP_SECURITY_PASS permissions=403,403,403 csrf=403");
    } finally { await restricted.close(); }
  } finally { await supervisor.close(); await paymentSupervisor.close(); }
});
