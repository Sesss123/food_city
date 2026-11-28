# RETAILNEX Remote Demo — Local Serving Profile

**Status: local remote-serving profile is prepared and verified. No public tunnel is running.**

This profile builds production frontend assets and serves Admin, POS, Warehouse,
and the API through one loopback-only reverse proxy. It is for local acceptance
and later Cloudflare configuration; it does not itself grant remote access.

## Prerequisites

- Windows PowerShell, Node.js, pnpm, Docker Desktop, and the repository's locked
  dependencies.
- The isolated demo database has been initialized once. If this is a fresh
  checkout, run `pnpm demo:start` and then stop the development services with
  `pnpm demo:stop`. The demo database volume is preserved.
- Synthetic credentials and secrets are stored under
  `%LOCALAPPDATA%\RetailNex\ClientDemo`; do not copy them into this guide or Git.

## Start and use the local profile

```powershell
cd "D:\food city"
pnpm demo:remote start
pnpm demo:remote status
pnpm test:demo:remote:browser
```

The start command applies current migrations, checks/seeds the isolated demo
records idempotently, builds the API and three production frontends, then starts
the API and reverse proxy. It does not start `cloudflared`.

Current verified local URL (the port may change on the next start):

- Proxy home: `http://localhost:61102/`
- Admin: `http://localhost:61102/admin/`
- POS: `http://localhost:61102/pos/`
- Warehouse: `http://localhost:61102/warehouse/`
- API readiness: `http://localhost:61102/api/v1/health/ready`

The proxy listens only on `127.0.0.1`. PostgreSQL and Redis remain in their
isolated Compose project with loopback-only published ports. Remote-profile
Admin, Supervisor, Cashier, and Warehouse roles require MFA. On first sign-in,
use the application authenticator-enrollment screen, add its one-time secret
to an authenticator app, confirm a current code, and store the displayed
recovery codes securely. Existing enrollment is preserved when the demo is
restarted. Demo passwords remain in the protected local credential file.

For Tailscale access, first obtain this device's MagicDNS name and set the exact
HTTPS origin before starting the profile. For example:

```powershell
$env:REMOTE_PUBLIC_ORIGIN = "https://retailnex-demo.<your-tailnet>.ts.net"
pnpm demo:remote start
pnpm demo:remote status
$proxyPort = 51498 # replace with the port printed by demo:remote start
& "C:\Program Files\Tailscale\tailscale.exe" serve --bg --https=443 "http://127.0.0.1:$proxyPort"
& "C:\Program Files\Tailscale\tailscale.exe" serve status
```

Replace the example origin with the exact MagicDNS HTTPS origin and `$proxyPort`
with the port printed by the start command. Keep the Tailscale policy limited to
the intended owner/client identities, this device, and TCP 443. Do not use
Tailscale Funnel or a public tunnel for this private demo.

## Stop

```powershell
pnpm demo:remote stop
pnpm demo:stop
```

The first command stops only the recorded remote API and proxy processes. The
second stops the isolated database containers without deleting their volumes.
To return to the development profile, use `pnpm demo:start` after stopping the
remote profile.

## Cloudflare steps required before any public access

1. Confirm the installed `cloudflared` binary is available in the same shell
   that will run the tunnel.
2. Decide whether to use a temporary Quick Tunnel or a named tunnel. A named
   tunnel needs a Cloudflare account and managed domain.
3. Configure Cloudflare Access/email allowlisting for the specific client
   identity. Never use a bare random tunnel URL as the only access control.
4. Obtain explicit approval before starting any public tunnel.
5. Configure the exact HTTPS origin before starting the remote profile, for
   example:

   ```powershell
   $env:REMOTE_PUBLIC_ORIGIN = "https://demo.example.com"
   pnpm demo:remote start
   ```

   `REMOTE_PUBLIC_ORIGIN` must be one exact HTTPS origin. The profile adds only
   that origin to API CORS and proxy Host allowlists and sets the API public URL.
   It does not create Cloudflare configuration or an Access policy.

6. Only after explicit approval and Access-policy verification, direct the
   tunnel to the printed local proxy port (currently `http://127.0.0.1:61102`).
   Do not tunnel directly to API, PostgreSQL, Redis, or a Vite dev server.
7. Test using an independent client browser, then revoke the client Access
   rule, stop the owned tunnel, and verify the public URL is unreachable.

Cloudflare documents [Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/),
[Tunnel setup](https://developers.cloudflare.com/tunnel/get-started/), and
[self-hosted Access applications](https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-apps/).

## Troubleshooting

- `pnpm demo:remote status` shows each local route's HTTP status.
- If a port is unavailable or the profile is stale, run `pnpm demo:remote stop`
  and then `pnpm demo:remote start`; the database volume is preserved.
- API and proxy logs are stored under `%LOCALAPPDATA%\RetailNex\ClientDemo`.
  Do not send the full environment files or credential file; redact secrets.
- Swagger is intentionally unavailable in the production profile.
- If an authenticated browser check fails, inspect its Playwright screenshot and
  trace under `%LOCALAPPDATA%\RetailNex\ClientDemo\remote-playwright-results`.

## Scope boundary

The local profile is not a production deployment and has not been exposed to a
public network. Cloudflare HTTPS, Access, independent-client login, remote
revocation, and public shutdown checks remain untested and require the explicit
approval and Cloudflare configuration above.
