# RETAILNEX Client Demo Script

Target: 15–20 minutes, local synthetic environment. Start with `pnpm demo:start`
and use the actual URLs printed by the command.

## Opening

“This is a locally isolated RETAILNEX demo using synthetic supermarket data. It
shows branch-aware administration, checkout, inventory, and ERP workflows. Live
payments and production systems are not connected.”

## Admin (4 minutes)

1. Sign in as the demo Admin and complete MFA.
2. Show `Demo Main Shop` and `Demo Riverside Shop`.
3. Open the staff/roles view and explain Admin, Supervisor, Cashier, and Warehouse
   access are separate identities.
4. Open Catalog and find the three demo products and barcodes. Show that the
   branch prices/catalog state is distinct from global product identity.
5. Open audit or reports and describe which records are live demo data.

## Warehouse and procurement (3 minutes)

1. Sign in as Warehouse and select `Demo Riverside Shop`.
2. Show seeded opening stock and the sample supplier.
3. Open the sample `DEMO-PO-001` draft; explain it is a draft that still requires
   the normal approval/receiving workflow.

## POS sale (5 minutes)

1. Sign in as Cashier and complete MFA.
2. Select `Demo Main Shop` and `DEMO-POS-01`; pair the terminal if prompted.
3. Open a shift with an illustrative float such as LKR 5,000.
4. Search barcode `9550000001001`, add two units, then add milk using
   `9550000001002`.
5. Review the server-returned price, tax, and total. State that the sample prices
   are illustrative and no payment provider is connected.
6. Tender cash above the due total and show calculated change and receipt preview.
7. Refresh or open the sale history to demonstrate persistence.

## Supervisor / stock / reports (3–5 minutes)

1. Use Supervisor for a protected refund/approval scenario if the demo account
   and current branch policy permit it.
2. Show the refund decision and audit event, then confirm the stock result in
   Warehouse.
3. Show updated sales/inventory reporting and branch scope.
4. Close the shift with a counted amount and show the expected cash/variance.

## Close

“This demo proves the shown workflows in the current local setup only. Offline
sync, card/QR, physical printer, and production infrastructure have separate
acceptance requirements.” Stop services with `pnpm demo:stop`.
