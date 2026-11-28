// Optional local agent. It submits validated jobs to a configured ESC/POS raw TCP printer.
// Submission is not confirmation of physical printing. There is no arbitrary byte/URL endpoint.
import http from "node:http";
import process from "node:process";
import { Buffer } from "node:buffer";
import console from "node:console";
import { URL } from "node:url";
import net from "node:net";
import { timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
const token = process.env.BRIDGE_TOKEN,
  origin = process.env.BRIDGE_ALLOWED_ORIGIN;
if (
  !token ||
  !/^[a-f0-9]{64}$/i.test(token) ||
  !origin ||
  new URL(origin).origin !== origin
)
  throw new Error(
    "Configure a 256-bit BRIDGE_TOKEN and one exact BRIDGE_ALLOWED_ORIGIN",
  );
const host = process.env.ESCPOS_HOST,
  printerPort = Number(process.env.ESCPOS_PORT ?? 9100),
  port = Number(process.env.BRIDGE_PORT ?? 4319);
if (host && !net.isIP(host))
  throw new Error(
    "ESCPOS_HOST must be an explicitly configured printer IP address",
  );
if (
  !Number.isInteger(port) ||
  port < 1024 ||
  port > 65535 ||
  !Number.isInteger(printerPort) ||
  printerPort < 1 ||
  printerPort > 65535
)
  throw new Error("Invalid bridge/printer port");
const directory = path.resolve(
  process.env.BRIDGE_JOURNAL_DIR ?? ".hardware-journal",
);
await mkdir(directory, { recursive: true });
const safe = (text) =>
  String(text)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, 48);
const send = (data) =>
  new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port: printerPort });
    socket.setTimeout(3000);
    socket.once("connect", () => socket.end(data));
    socket.once("timeout", () => socket.destroy(new Error("PRINTER_TIMEOUT")));
    socket.once("error", () =>
      reject(new Error("PRINTER_SUBMISSION_UNCERTAIN")),
    );
    socket.once("close", (hadError) => {
      if (!hadError) resolve();
    });
  });
const server = http.createServer(async (req, res) => {
  const reply = (status, body) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "access-control-allow-origin": origin,
      vary: "Origin",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "authorization,content-type",
    });
    res.end(JSON.stringify(body));
  };
  if (req.headers.origin !== origin)
    return reply(403, { code: "ORIGIN_DENIED" });
  if (req.method === "OPTIONS") return reply(204, {});
  const supplied = Buffer.from(
      (req.headers.authorization ?? "").replace(/^Bearer /, ""),
    ),
    expected = Buffer.from(token);
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  )
    return reply(401, { code: "BRIDGE_PAIRING_REQUIRED" });
  if (req.method === "GET" && req.url === "/status")
    return reply(200, {
      printer: {
        available: !!host,
        protocol: "ESC/POS raw TCP",
        physicalConfirmation: false,
      },
      drawer: {
        available: !!host && process.env.ENABLE_CASH_DRAWER === "true",
      },
      scale: { available: false },
      display: { available: false },
      paymentTerminal: { available: false },
    });
  if (!["/receipt", "/drawer"].includes(req.url ?? "") || req.method !== "POST")
    return reply(503, { code: "ADAPTER_UNAVAILABLE" });
  if (!host) return reply(503, { code: "PRINTER_NOT_CONFIGURED" });
  if (req.url === "/drawer" && process.env.ENABLE_CASH_DRAWER !== "true")
    return reply(503, { code: "DRAWER_NOT_ENABLED" });
  let size = 0,
    raw = "";
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 32768) throw new Error("BODY_TOO_LARGE");
      raw += chunk.toString("utf8");
    }
    const body = JSON.parse(raw);
    if (!/^[0-9a-f-]{36}$/i.test(body.jobId))
      return reply(400, { code: "INVALID_JOB" });
    if (
      req.url === "/receipt" &&
      (!Array.isArray(body.lines) ||
        body.lines.length > 300 ||
        !body.lines.every((l) => typeof l === "string" && l.length <= 200))
    )
      return reply(400, { code: "INVALID_RECEIPT" });
    const file = path.join(directory, body.jobId + ".json");
    let previous;
    try {
      previous = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (previous) return reply(200, previous);
    // Create exclusively before sending: an interrupted job is uncertain and must not auto-repeat.
    await writeFile(
      file,
      JSON.stringify({
        jobId: body.jobId,
        status: "uncertain",
        message: "Submission started; inspect printer before retrying",
      }),
      { flag: "wx", mode: 0o600 },
    );
    const payload =
      req.url === "/drawer"
        ? Buffer.from([0x1b, 0x70, 0, 50, 50])
        : Buffer.concat([
            Buffer.from([0x1b, 0x40]),
            Buffer.from(body.lines.map(safe).join("\n") + "\n\n\n", "ascii"),
            Buffer.from([0x1d, 0x56, 0]),
          ]);
    let result;
    try {
      await send(payload);
      result = {
        jobId: body.jobId,
        status: "submitted",
        message: "Bytes submitted; physical device completion is not confirmed",
      };
    } catch {
      result = {
        jobId: body.jobId,
        status: "uncertain",
        message: "Inspect device and reconcile the job before any manual retry",
      };
    }
    await writeFile(file, JSON.stringify(result), { mode: 0o600 });
    return reply(200, result);
  } catch (error) {
    return reply(error.code === "EEXIST" ? 409 : 400, {
      code:
        error.code === "EEXIST"
          ? "JOB_IN_PROGRESS"
          : "INVALID_OR_UNCERTAIN_JOB",
    });
  }
});
server.requestTimeout = 5000;
server.headersTimeout = 5000;
server.maxConnections = 10;
server.listen(port, "127.0.0.1", () =>
  console.log(
    "Local hardware bridge listening on loopback; no token is logged",
  ),
);
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => server.close());
