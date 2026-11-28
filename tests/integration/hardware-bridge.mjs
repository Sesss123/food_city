// A TCP sink is a test fixture, never a claim of real printer/drawer support.
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const chunks = [];
const printer = net.createServer((socket) => {
  socket.on("data", (data) => chunks.push(data));
});
await new Promise((resolve) => printer.listen(0, "127.0.0.1", resolve));
const listener = net.createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const directory = await mkdtemp(resolve(tmpdir(), "retailcore-bridge-test-")),
  token = randomBytes(32).toString("hex"),
  origin = "http://localhost:5173";
const child = spawn(
  process.execPath,
  ["infrastructure/hardware-bridge/server.mjs"],
  {
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      BRIDGE_PORT: String(port),
      BRIDGE_TOKEN: token,
      BRIDGE_ALLOWED_ORIGIN: origin,
      BRIDGE_JOURNAL_DIR: directory,
      ESCPOS_HOST: "127.0.0.1",
      ESCPOS_PORT: String(printer.address().port),
      ENABLE_CASH_DRAWER: "false",
    },
  },
);
const base = "http://127.0.0.1:" + port,
  headers = {
    origin,
    authorization: "Bearer " + token,
    "content-type": "application/json",
  };
try {
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(base + "/status", { headers });
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(100);
  }
  assert.ok(ready, "bridge listening");
  assert.equal(
    (
      await fetch(base + "/status", {
        headers: { ...headers, origin: "https://foreign.example" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(base + "/status", {
        headers: { ...headers, authorization: "Bearer incorrect" },
      })
    ).status,
    401,
  );
  const status = await (await fetch(base + "/status", { headers })).json();
  assert.equal(status.scale.available, false);
  assert.equal(status.printer.physicalConfirmation, false);
  const body = {
    jobId: randomUUID(),
    lines: [
      "Receipt fixture",
      "ESC injection must be removed: \u001b@",
      "TOTAL LKR 10.00",
    ],
  };
  const first = await fetch(base + "/receipt", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).status, "submitted");
  await delay(100);
  const count = chunks.length;
  assert.equal(
    (
      await (
        await fetch(base + "/receipt", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        })
      ).json()
    ).status,
    "submitted",
  );
  assert.equal(
    chunks.length,
    count,
    "same journalled job is not submitted twice",
  );
  assert.equal(
    (
      await fetch(base + "/drawer", {
        method: "POST",
        headers,
        body: JSON.stringify({ jobId: randomUUID() }),
      })
    ).status,
    503,
    "drawer disabled by default",
  );
  const bytes = Buffer.concat(chunks);
  assert.ok(bytes.includes(Buffer.from("TOTAL LKR 10.00")));
  assert.equal(
    [...bytes].filter((n) => n === 0x1b).length,
    1,
    "only the bridge initialization ESC is allowed",
  );
  console.log(
    "PASS: loopback bridge origin/token enforcement, unavailable drivers, disabled drawer, validated ESC/POS submission and durable job deduplication (TCP fixture, no physical device certification)",
  );
} finally {
  child.kill();
  await new Promise((resolve) => printer.close(resolve));
  const target = resolve(directory),
    root = resolve(tmpdir());
  const { relative, isAbsolute } = await import("node:path");
  const nested = relative(root, target);
  if (
    !nested.startsWith("..") &&
    !isAbsolute(nested) &&
    basename(target).startsWith("retailcore-bridge-test-")
  )
    await rm(target, { recursive: true, force: true });
}
