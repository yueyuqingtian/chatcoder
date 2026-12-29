"use strict";

/**
 * DEC22 S0 source-only fixture, not a production component.
 * Future explicit invocation: node tools/native-gray-fixture.cjs --start [--ttl-seconds N]
 * Binds IPv4 loopback on an OS-selected port. The first stdout line contains
 * its fixed-route URLs; Ctrl+C, SIGTERM, or the bounded lifetime stops it.
 * No filesystem, subprocess, external fetch, config/environment, or app hooks.
 *
 * MCP surface follows the CURRENT native client's stateless JSON POST path
 * (server-rs/src/mcp_runtime.rs::rpc_http). It is not full Streamable HTTP,
 * SSE, stdio, a public remote connector, or a proof of runtime interop.
 */
const http = require("node:http");

const ADDRESS = "127.0.0.1";
const MARKER = "CHATCODER_GRAY_FIXTURE_V1";
const TOOL = "fixed_evidence";
const EXPECTED_TEXT = "GRAY-SYNTHETIC";
const PROTOCOL_VERSION = "2024-11-05";
const MAX_BODY = 2048;
const USAGE = "Usage: node tools/native-gray-fixture.cjs --start [--ttl-seconds 10..900]\n";

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ChatCoder synthetic browser fixture</title>
  <link rel="stylesheet" href="/fixture.css">
  <script src="/fixture.js" defer></script>
</head>
<body>
  <main id="gray-fixture" data-fixture="${MARKER}">
    <h1>ChatCoder synthetic browser fixture</h1>
    <p>Only synthetic data belongs here. No application or account is attached.</p>
    <section aria-labelledby="interaction">
      <h2 id="interaction">Interaction evidence</h2>
      <button id="fixture-button" type="button">Mark synthetic click</button>
      <output id="fixture-click-state" for="fixture-button" aria-live="polite" data-clicked="false">NOT_CLICKED</output>
      <label for="fixture-input">Enter the synthetic value ${EXPECTED_TEXT}</label>
      <input id="fixture-input" type="text" maxlength="32" autocomplete="off" spellcheck="false" autocapitalize="off">
      <output id="fixture-input-state" for="fixture-input" aria-live="polite" data-match="false">EMPTY</output>
      <a id="fixture-download" href="/synthetic.txt" download="chatcoder-gray-fixture.txt">Download synthetic text</a>
    </section>
    <p id="gray-ready" data-ready="false" role="status">${MARKER}</p>
  </main>
</body>
</html>
`;

const PAGE_JS = `"use strict";
const button=document.getElementById("fixture-button");
const state=document.getElementById("fixture-click-state");
const input=document.getElementById("fixture-input");
const inputState=document.getElementById("fixture-input-state");
const ready=document.getElementById("gray-ready");
button.addEventListener("click",()=>{
  state.dataset.clicked="true";
  state.textContent="CLICK_CONFIRMED";
});
input.value="";
input.addEventListener("input",()=>{
  const match=input.value==="${EXPECTED_TEXT}";
  inputState.dataset.match=String(match);
  inputState.textContent=match?"SYNTHETIC_MATCH":input.value.length?"NO_MATCH":"EMPTY";
});
ready.dataset.ready="true";
`;

const PAGE_CSS = `:root{font:16px/1.5 system-ui,sans-serif;color:#172c49;background:#eef4fb;color-scheme:light}
body{margin:0;padding:clamp(14px,5vw,48px)}
main{max-width:42rem;margin:auto;padding:clamp(16px,3vw,32px);border:1px solid #a7bdd8;border-radius:12px;background:#fff}
h1{font-size:clamp(1.3rem,4vw,1.8rem);margin-top:0}
h2{font-size:1rem;margin:0;color:#224669}
section{display:grid;justify-items:start;gap:.75rem;border-block:1px solid #c1ccdf;padding:1rem 0}
button,input,a{font:inherit}
button,input{max-width:100%;padding:.45rem .65rem;border:1px solid #537397;border-radius:6px}
button{background:#25476c;color:#fff}
output,#gray-ready{font:13px/1.4 ui-monospace,monospace}
[data-clicked=true],[data-match=true]{color:#135e35;font-weight:700}
:focus-visible{outline:2px solid #164a9a;outline-offset:3px}
`;

const CONTENT_TYPES = Object.freeze({
  plain: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
});

function reply(res, status, type, body, headers = {}) {
  res.sendDate = false;
  res.writeHead(status, {
    "Content-Type": type,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    Connection: "close",
    ...headers,
  });
  res.end(body);
}

const error = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const result = (id, value) => ({ jsonrpc: "2.0", id, result: value });
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, fields) => object(value) && Object.keys(value).every((key) => fields.includes(key));
const empty = (value) => object(value) && Object.keys(value).length === 0;
const idOk = (id) => Number.isInteger(id) && id >= 0 && id <= 65535;

function rpc(message) {
  if (!only(message, ["jsonrpc", "id", "method", "params"]) || message.jsonrpc !== "2.0" ||
      !idOk(message.id) || typeof message.method !== "string") {
    return error(null, -32600, "Invalid request");
  }
  const { id, method, params } = message;
  if (method === "initialize") {
    if (!only(params, ["protocolVersion", "capabilities", "clientInfo"]) ||
        params.protocolVersion !== PROTOCOL_VERSION || !empty(params.capabilities) ||
        !only(params.clientInfo, ["name", "version"]) ||
        params.clientInfo.name !== "chatcoder" || params.clientInfo.version !== "1.0.0") {
      return error(id, -32602, "Only the synthetic fixture initialization shape is supported");
    }
    return result(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "chatcoder-gray-fixture", version: "1.0.0" },
    });
  }
  if (method === "tools/list") {
    if (params !== undefined && !empty(params)) return error(id, -32602, "No list parameters accepted");
    return result(id, { tools: [{
      name: TOOL,
      description: "Return a fixed synthetic fixture marker; takes no arguments.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    }] });
  }
  if (method === "tools/call") {
    if (!only(params, ["name", "arguments"]) || params.name !== TOOL || !empty(params.arguments)) {
      return error(id, -32602, "Only fixed_evidence with empty arguments is supported");
    }
    return result(id, { content: [{ type: "text", text: MARKER + ":MCP_FIXED_EVIDENCE" }], isError: false });
  }
  return error(id, -32601, "Method not supported");
}

function headerCount(req, name) {
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === name) count++;
  }
  return count;
}

function localRequest(req, authority) {
  const h = req.headers, origin = "http://" + authority;
  if (req.socket.remoteAddress !== ADDRESS || headerCount(req, "host") !== 1 || h.host !== authority ||
      headerCount(req, "origin") > 1 || (h.origin !== undefined && h.origin !== origin) ||
      h["sec-fetch-site"] === "cross-site" || h["sec-fetch-site"] === "same-site") return false;
  if (h.referer !== undefined) {
    try { if (new URL(h.referer).origin !== origin) return false; }
    catch { return false; }
  }
  return !Object.keys(h).some((name) =>
    /authorization|cookie|credential|token|secret|password|api[-_]?key|^forwarded$|^x-forwarded-|^proxy-/i.test(name));
}

function serveMcp(req, res, counts) {
  let countedError = false;
  const reject = () => {
    if (counts && !countedError) counts.errors++;
    countedError = true;
  };
  const h = req.headers;
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h["content-type"] ?? "") ||
      h["content-encoding"] !== undefined || h["transfer-encoding"] !== undefined ||
      headerCount(req, "content-length") !== 1 || !/^[1-9][0-9]{0,3}$/.test(h["content-length"] ?? "")) {
    reject();
    return reply(res, 400, CONTENT_TYPES.json, JSON.stringify(error(null, -32600, "Expected a bounded UTF-8 JSON request")));
  }
  const expected = Number(h["content-length"]);
  if (expected > MAX_BODY) {
    reject();
    return reply(res, 413, CONTENT_TYPES.plain, "Request too large\n");
  }
  const chunks = [];
  let bytes = 0;
  req.on("error", () => { reject(); res.destroy(); });
  req.on("aborted", reject);
  req.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > expected || bytes > MAX_BODY) {
      reject();
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (res.destroyed || bytes !== expected) { reject(); return; }
    let body;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))); }
    catch {
      reject();
      reply(res, 400, CONTENT_TYPES.json, JSON.stringify(error(null, -32700, "Invalid JSON")));
      return;
    }
    // Count method attempts as well as accepted responses; record no request bodies.
    if (counts && body?.method === "tools/list") counts.lists++;
    if (counts && body?.method === "tools/call") counts.calls++;
    const payload = rpc(body);
    if (Object.hasOwn(payload, "error")) reject();
    reply(res, 200, CONTENT_TYPES.json, JSON.stringify(payload));
  });
}

function handler(req, res, authority) {
  if (!authority || !localRequest(req, authority)) return reply(res, 403, CONTENT_TYPES.plain, "Loopback fixture request denied\n");
  if (req.url === "/mcp") {
    if (req.method !== "POST") return reply(res, 405, CONTENT_TYPES.plain, "Method not allowed\n", { Allow: "POST" });
    return serveMcp(req, res);
  }
  if (req.method !== "GET") return reply(res, 405, CONTENT_TYPES.plain, "Method not allowed\n", { Allow: "GET" });
  if (req.headers["transfer-encoding"] !== undefined ||
      (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0")) {
    return reply(res, 400, CONTENT_TYPES.plain, "No body accepted\n");
  }
  if (req.url === "/" || req.url === "/fixture") return reply(res, 200, CONTENT_TYPES.html, PAGE);
  if (req.url === "/fixture.js") return reply(res, 200, CONTENT_TYPES.js, PAGE_JS);
  if (req.url === "/fixture.css") return reply(res, 200, CONTENT_TYPES.css, PAGE_CSS);
  if (req.url === "/synthetic.txt") return reply(res, 200, CONTENT_TYPES.plain, MARKER + ":BROWSER_DOWNLOAD\n", {
    "Content-Disposition": 'attachment; filename="chatcoder-gray-fixture.txt"',
  });
  return reply(res, 404, CONTENT_TYPES.plain, "Fixture route not found\n");
}

function fixtureServer(dispatch, invalid = () => {}) {
  const server = http.createServer({
    maxHeaderSize: 4096,
    requestTimeout: 5000,
    headersTimeout: 3000,
    connectionsCheckingInterval: 1000,
    keepAliveTimeout: 500,
  }, dispatch);
  server.maxConnections = 12;
  server.maxRequestsPerSocket = 1;
  server.on("clientError", (_, socket) => { invalid(); socket.destroy(); });
  server.on("checkContinue", (_, res) => { invalid(); reply(res, 417, CONTENT_TYPES.plain, "Expectation not supported\n"); });
  server.on("checkExpectation", (_, res) => { invalid(); reply(res, 417, CONTENT_TYPES.plain, "Expectation not supported\n"); });
  server.on("upgrade", (_, socket) => { invalid(); socket.destroy(); });
  server.on("connect", (_, socket) => { invalid(); socket.destroy(); });
  return server;
}

// Explicit in-process transport for the independent approval harness. Unlike the
// CLI fixture, this entry does not serve pages or downloads, nor expose a stats route.
function startMcpFixture() {
  return new Promise((resolve, reject) => {
    const counts = { lists: 0, calls: 0, errors: 0 };
    let authority, timer, closing;
    const invalid = () => { counts.errors++; };
    const server = fixtureServer((req, res) => {
      if (!authority || !localRequest(req, authority) || req.url !== "/mcp" || req.method !== "POST") {
        invalid();
        return reply(res, 403, CONTENT_TYPES.plain, "Loopback fixture request denied\n");
      }
      return serveMcp(req, res, counts);
    }, invalid);
    const close = () => {
      if (!closing) closing = new Promise(done => {
        clearTimeout(timer);
        server.close(() => done());
        server.closeAllConnections();
      });
      return closing;
    };
    server.once("error", reject);
    server.listen({ host: ADDRESS, port: 0, exclusive: true }, () => {
      server.removeListener("error", reject);
      server.on("error", invalid);
      authority = ADDRESS + ":" + server.address().port;
      timer = setTimeout(() => { invalid(); void close(); }, 90_000);
      resolve({ base: "http://" + authority, counts: () => ({ ...counts }), close });
    });
  });
}

function main(args) {
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(USAGE);
    return;
  }
  const ttl = args.length === 1 ? 180 : Number(args[2]);
  if (args[0] !== "--start" || !(args.length === 1 || args.length === 3 && args[1] === "--ttl-seconds" &&
      /^[0-9]{2,3}$/.test(args[2])) || !Number.isInteger(ttl) || ttl < 10 || ttl > 900) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }

  let authority, lifetime;
  const server = fixtureServer((req, res) => handler(req, res, authority));
  server.on("error", () => { process.stderr.write("Unable to start the local fixture\n"); process.exitCode = 1; });
  const stop = () => {
    clearTimeout(lifetime);
    server.close();
    server.closeAllConnections();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (process.platform === "win32") process.once("SIGBREAK", stop);

  server.listen({ host: ADDRESS, port: 0, exclusive: true }, () => {
    authority = ADDRESS + ":" + server.address().port;
    const base = "http://" + authority;
    lifetime = setTimeout(stop, ttl * 1000);
    process.stdout.write(JSON.stringify({
      fixture: MARKER, pid: process.pid, ttlSeconds: ttl,
      browser: base + "/fixture", download: base + "/synthetic.txt", mcp: base + "/mcp",
    }) + "\n");
  });
}

if (require.main === module) main(process.argv.slice(2));
else module.exports = { startMcpFixture };
