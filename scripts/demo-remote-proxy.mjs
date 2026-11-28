import { createServer, request as httpRequest } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";

const port = Number(process.env.REMOTE_PROXY_PORT);
const apiPort = Number(process.env.REMOTE_API_PORT);
const localOrigin = process.env.REMOTE_LOCAL_ORIGIN;
const publicOrigin = process.env.REMOTE_PUBLIC_ORIGIN || "";
const roots = new Map([
  ["/admin", resolve(process.env.REMOTE_ADMIN_DIST || "")],
  ["/pos", resolve(process.env.REMOTE_POS_DIST || "")],
  ["/warehouse", resolve(process.env.REMOTE_WAREHOUSE_DIST || "")],
]);
if (!Number.isInteger(port) || port < 1 || !Number.isInteger(apiPort) || apiPort < 1 || !localOrigin || [...roots.values()].some((root) => !existsSync(join(root, "index.html"))))
  throw new Error("Remote proxy configuration is incomplete");
if (publicOrigin) {
  const url = new URL(publicOrigin);
  if (url.protocol !== "https:" || url.origin !== publicOrigin || url.pathname !== "/") throw new Error("REMOTE_PUBLIC_ORIGIN must be an exact HTTPS origin");
}
const hosts = new Set([new URL(localOrigin).host]);
if (publicOrigin) hosts.add(new URL(publicOrigin).host);

const contentTypes = new Map([
  [".html", "text/html; charset=utf-8"], [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"], [".svg", "image/svg+xml"], [".png", "image/png"],
  [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"],
  [".ico", "image/x-icon"], [".woff", "font/woff"], [".woff2", "font/woff2"],
  [".json", "application/json; charset=utf-8"], [".txt", "text/plain; charset=utf-8"],
]);
function safeHeaders(res) {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "strict-origin-when-cross-origin");
  res.setHeader("x-frame-options", "DENY");
}
function send(res, code, text, type = "text/plain; charset=utf-8") {
  safeHeaders(res);
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(text);
}
function sourceAddress(req) {
  const address = req.socket.remoteAddress || "127.0.0.1";
  if (publicOrigin && req.headers.host === new URL(publicOrigin).host) {
    const cfAddress = req.headers["cf-connecting-ip"];
    if (typeof cfAddress === "string" && /^[0-9a-f:.]{2,64}$/i.test(cfAddress)) return cfAddress;
  }
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}
function forwardedProto(req) {
  return publicOrigin && req.headers.host === new URL(publicOrigin).host ? "https" : "http";
}
function proxyHeaders(req) {
  const headers = { ...req.headers };
  for (const name of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection"]) delete headers[name];
  headers.host = `127.0.0.1:${apiPort}`;
  headers["x-forwarded-for"] = sourceAddress(req); // Overwrite untrusted incoming values.
  headers["x-forwarded-host"] = req.headers.host || "localhost";
  headers["x-forwarded-proto"] = forwardedProto(req);
  return headers;
}
function proxyApi(req, res) {
  const upstream = httpRequest({ hostname: "127.0.0.1", port: apiPort, method: req.method, path: req.url, headers: proxyHeaders(req) }, (response) => {
    safeHeaders(res);
    res.writeHead(response.statusCode || 502, response.headers);
    response.pipe(res);
  });
  upstream.on("error", () => { if (!res.headersSent) send(res, 502, "Upstream API unavailable"); else res.destroy(); });
  req.on("aborted", () => upstream.destroy());
  req.pipe(upstream);
}
function staticFile(req, res, pathname, root) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { send(res, 400, "Invalid path"); return; }
  const relative = decoded.replace(/^\/+/, "");
  const target = resolve(root, relative);
  if (target !== root && !target.startsWith(root + sep)) { send(res, 400, "Invalid path"); return; }
  const exists = existsSync(target) && statSync(target).isFile();
  if (!exists && extname(target)) { send(res, 404, "Not found"); return; }
  const file = exists ? target : join(root, "index.html");
  safeHeaders(res);
  res.setHeader("content-type", contentTypes.get(extname(file).toLowerCase()) || "application/octet-stream");
  res.setHeader("cache-control", file.endsWith("index.html") ? "no-store" : "public, max-age=3600");
  if (req.method === "HEAD") { res.statusCode = 200; res.end(); return; }
  res.statusCode = 200;
  res.end(readFileSync(file));
}
const server = createServer((req, res) => {
  if (!hosts.has(req.headers.host || "")) { send(res, 421, "Host is not configured"); return; }
  let url;
  try { url = new URL(req.url || "/", localOrigin); } catch { send(res, 400, "Invalid URL"); return; }
  const apiPath = url.pathname === "/api" || url.pathname.startsWith("/api/") || url.pathname === "/socket.io" || url.pathname.startsWith("/socket.io/");
  if (req.method !== "GET" && req.method !== "HEAD" && !apiPath) { send(res, 405, "Method not allowed"); return; }
  if (url.pathname === "/healthz") { send(res, 200, JSON.stringify({ status: "ok" }), "application/json; charset=utf-8"); return; }
  if (url.pathname === "/") { safeHeaders(res); res.writeHead(302, { location: "/admin/", "cache-control": "no-store" }); res.end(); return; }
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) { proxyApi(req, res); return; }
  if (url.pathname === "/socket.io" || url.pathname.startsWith("/socket.io/")) { proxyApi(req, res); return; }
  for (const [prefix, root] of roots) {
    if (url.pathname === prefix) { safeHeaders(res); res.writeHead(308, { location: `${prefix}/${url.search}`, "cache-control": "no-store" }); res.end(); return; }
    if (url.pathname.startsWith(`${prefix}/`)) { staticFile(req, res, url.pathname.slice(prefix.length), root); return; }
  }
  send(res, 404, "Not found");
});
server.on("upgrade", (req, socket, head) => {
  if (!hosts.has(req.headers.host || "") || !(req.url === "/socket.io" || req.url?.startsWith("/socket.io/"))) { socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); return; }
  const headers = {
    ...proxyHeaders(req),
    connection: "Upgrade",
    upgrade: req.headers.upgrade || "websocket",
    "sec-websocket-key": req.headers["sec-websocket-key"],
    "sec-websocket-version": req.headers["sec-websocket-version"],
  };
  // Node rejects undefined header values. The protocol header is optional for
  // Socket.IO's Engine.IO websocket transport, so forward it only when present.
  if (req.headers["sec-websocket-protocol"] !== undefined) headers["sec-websocket-protocol"] = req.headers["sec-websocket-protocol"];
  const upstreamReq = httpRequest({ hostname: "127.0.0.1", port: apiPort, method: req.method, path: req.url, headers });
  upstreamReq.on("upgrade", (response, upstream, upstreamHead) => {
    socket.write(`HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage}\r\n`);
    for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) socket.write(`${name}: ${Array.isArray(value) ? value.join(", ") : value}\r\n`);
    socket.write("\r\n");
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head.length) upstream.write(head);
    upstream.pipe(socket); socket.pipe(upstream);
  });
  upstreamReq.on("response", (response) => { socket.end(`HTTP/1.1 ${response.statusCode || 502} Upstream Error\r\nConnection: close\r\n\r\n`); });
  upstreamReq.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"));
  socket.on("error", () => upstreamReq.destroy());
  upstreamReq.end();
});
server.listen(port, "127.0.0.1", () => console.log(JSON.stringify({ event: "remote-demo-proxy-listening", port })));
server.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
