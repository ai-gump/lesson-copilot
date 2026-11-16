// Local end-to-end harness: serves the built panel inside a fake ZCode host
// page and relays MCP calls to the real stdio server. Browser-only test aid.
//
//   node scripts/harness.mjs   →  open http://127.0.0.1:4173
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = path.resolve(root, "..", "..");
const PORT = 4173;

// --- stdio server child --------------------------------------------------------
const proc = spawn("node", [path.join(root, "dist/server.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, ZCODE_WORKSPACE_ROOT: workspaceRoot },
});
let buf = "";
const pending = new Map();
let nextId = 1;
proc.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    } catch {}
  }
});
proc.on("exit", (c) => { console.error("[harness] server exited", c); process.exit(1); });
function rpc(method, params) {
  const id = nextId++;
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((resolve) => pending.set(id, resolve));
}
await rpc("initialize", {
  protocolVersion: "2025-06-18", capabilities: {},
  clientInfo: { name: "harness", version: "0.0.0" },
});
proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
console.log("[harness] stdio server ready, workspace =", workspaceRoot);

// --- captured traffic for assertions ------------------------------------------
const captured = { uiMessages: [], logs: [] };

// --- http ----------------------------------------------------------------------
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/" ) {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(await readFile(path.join(root, "scripts/harness.html"), "utf8"));
    return;
  }
  if (url.pathname === "/panel.html") {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(await readFile(path.join(root, "dist/ui/panel.html"), "utf8"));
    return;
  }
  if (url.pathname === "/rpc" && req.method === "POST") {
    const body = await new Promise((resolve) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => resolve(JSON.parse(b || "{}")));
    });
    const r = await rpc(body.method, body.params);
    captured.logs.push(`${body.method} → ${r.error ? "error " + r.error.message : "ok"}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(r.result ? { result: r.result } : { error: r.error }, (k, v) => {
      if (v && typeof v === "object" && v.type === "Buffer" && Array.isArray(v.data)) {
        return Buffer.from(v.data).toString("base64");
      }
      if (v instanceof Uint8Array) return Buffer.from(v).toString("base64");
      return v;
    }));
    return;
  }
  if (url.pathname === "/captured.json") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(captured, null, 1));
    return;
  }
  res.statusCode = 404;
  res.end("nope");
});
server.listen(PORT, "127.0.0.1", () => console.log(`[harness] open http://127.0.0.1:${PORT}`));
