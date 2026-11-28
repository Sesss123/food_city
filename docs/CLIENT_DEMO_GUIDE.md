# RETAILNEX Local Client Demo Guide

This is a local, synthetic-data demo. It does not connect to production and does
not certify production readiness.

## Prerequisites

- Windows 10/11 with Node.js 24.11+, pnpm 11, Docker Desktop running, and Git.
- From PowerShell, open the repository folder `D:\food city`.
- Run `pnpm install --frozen-lockfile` once if dependencies are not installed.

## Start and stop

```powershell
cd "D:\food city"
pnpm demo:start
```

The command creates a dedicated Compose project (`retailnex-client-demo`) with
isolated PostgreSQL and Redis, applies migrations, idempotently provisions demo
records, starts the API and all three Vite frontends, and waits for readiness.
Ports are assigned locally at startup; copy the printed URLs. They are recorded
by `pnpm demo:status` and in the private runtime state file.

```powershell
pnpm demo:status
pnpm demo:stop
```

Stop ends only the recorded demo app processes and stops/removes only the named
client-demo Compose containers/network. The dedicated database volumes and
synthetic demo data are preserved for the next start. Docker Desktop and the
application logs/credential material stay under the current Windows account.
Logs and runtime state are under `%LOCALAPPDATA%\RetailNex\ClientDemo`.

## URLs and roles

`pnpm demo:start` prints the actual Admin, POS, Warehouse, and API readiness URLs.
Use those printed URLs because the runner allocates free local ports. Demo users
are generated once and saved in `%LOCALAPPDATA%\RetailNex\ClientDemo\demo-credentials.json`.
Keep that file private; it contains synthetic passwords only. The local demo does
not request Authenticator/TOTP codes. Privileged actions still require password
step-up. This password-only setting is for the synthetic local demo and is not a
production security recommendation.

The credentials file has four roles: organization admin, supervisor, cashier,
and warehouse user. The demo organization has two branches, three barcoded
grocery products, branch-specific prices and opening stock (Demo Rice has an
8% tax-inclusive price), two unpaired demo
terminals, a sample supplier, and a draft purchase order. Product prices are in
LKR. Payments and physical hardware bridges are disabled. No live card is charged.

## Suggested client presentation

1. Sign in to Admin as `admin`; open overview, branches, staff, catalog, pricing,
   inventory, procurement, reports, and audit.
2. In Admin, show the two demo branches and the distinct user/branch assignments.
3. In Catalog, find Demo Rice, Demo Milk, or Demo Sugar and show the barcode and
   branch pricing. The seed explicitly activates these products in both branches.
4. In Warehouse, select `DEMO02` and inspect on-hand stock and the draft PO.
5. In POS, use the cashier account, select `DEMO01` and `DEMO-POS-01`, complete
   the supported pairing prompt if shown, and open a shift with a demo cash float.
6. Search by the sample barcode printed in the credentials-independent sample
   catalog: `9550000001001`, `9550000001002`, or `9550000001003`. Add items, change
   quantities, review the server quote, tender cash, and show the receipt preview.
7. As supervisor, demonstrate the supported approval/refund flow and verify the
   resulting stock and sale/refund history.
8. Return to Warehouse/Reports and show the updated branch stock and transactions.

Do not promise that every ERP module is covered by this short presentation; use
the acceptance checklist and known limitations to qualify untested workflows.

## Troubleshooting

- Docker must be running before `pnpm demo:start`. Check `docker version`.
- If readiness fails, inspect `api.log`, `pos-web.log`, `admin-web.log`, and
  `warehouse-web.log` under `%LOCALAPPDATA%\RetailNex\ClientDemo`.
- Check health with `pnpm demo:status`; API readiness includes PostgreSQL/Redis.
- If Vite/API fails to start, close only the stale demo with `pnpm demo:stop`, then
  rerun `pnpm demo:start`. Do not stop unrelated Node or Docker processes.
- If a demo account password is lost, read the private local credentials file.
  There is no demo TOTP enrollment or recovery-code step.
- To diagnose migration failures, inspect the `runtime.env` database host/port
  and the API log. Do not paste the runtime env or credentials file into chat.

## Shutdown and data reset

Use `pnpm demo:stop`. It preserves demo data. Removing the dedicated demo volume
is intentionally not part of the normal shutdown command. To remove demo data,
first stop the demo, then manually remove only the `retailnex-client-demo` Docker
project volumes after verifying their exact names in Docker Desktop. Never remove
other project volumes.
