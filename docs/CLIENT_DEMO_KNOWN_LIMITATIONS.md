# Client Demo Known Limitations

- The demo is local-only and uses a dedicated synthetic PostgreSQL/Redis Docker
  project. It is not a hosted staging or production deployment.
- Admin, Cashier, Supervisor, and Warehouse users have generated passwords in a
  private file under `%LOCALAPPDATA%\RetailNex\ClientDemo`. Authenticator/TOTP
  is disabled for this local synthetic demo; privileged actions still prompt
  for the account password. Do not expose this password-only profile publicly.
- Two demo branches and terminals are seeded, but terminals are intentionally
  unpaired; demonstrate the supported terminal pairing flow if the interface
  requests it. The shift is opened in POS during the presentation, not pre-created.
- Opening stock is inserted as synthetic ledger opening movements. Procurement
  data is a sample supplier and a draft PO; it is not a completed GRN/payables
  settlement story.
- The seed marks example products active for the two demo branches so checkout
  can be shown immediately. This does not change the product-inactive-by-default
  rule for newly created products.
- Card and QR provider sandbox flows are unavailable without provider credentials.
  The demo uses cash only; it does not claim gateway authorization or settlement.
- Printer output is a receipt preview/browser print path. No physical printer or
  certified terminal integration was tested.
- Offline journal/synchronization is not exposed as a tested client-browser flow
  by this starter. Use its separate offline E2E report; do not claim a live
  disconnect demonstration unless separately run on this environment.
- `pnpm demo:stop` preserves the demo volumes. Demo reset/deletion is a separate
  deliberate action in Docker Desktop. Do not delete volumes by broad name filters.
- Browser acceptance exercised Admin sign-in/catalog, Warehouse sign-in/stock,
  and a cashier cash checkout with a PostgreSQL assertion. Refund, shift close,
  dedicated report validation, and a live offline disconnect/reconnect were not
  part of that browser run; do not present them as freshly verified here.
- The current local acceptance run left synthetic checkout sales and an open
  cashier shift in the isolated demo volume. This provides visible demo history;
  it is not production data. Continue with the existing shift or use a deliberate
  isolated-demo reset procedure before a pristine presentation.
