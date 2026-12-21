// Headless smoke test for the lesson-copilot MCP server over stdio.
// Usage: node scripts/smoke-test.mjs
import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const proc = spawn("node", [path.join(root, "dist/server.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, ZCODE_WORKSPACE_ROOT: path.resolve(root, "..", "..") },
});

let buf = "";
const pending = new Map();
let nextId = 1;
proc.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

function send(obj) {
  proc.stdin.write(JSON.stringify(obj) + "\n");
}
function rpc(method, params) {
  const id = nextId++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => pending.set(id, resolve));
}
const ok = (name, cond, extra) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : " :: " + JSON.stringify(extra)?.slice(0, 400)}`);
  if (!cond) process.exitCode = 1;
};

// 1. initialize handshake
const init = await rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "smoke", version: "0.0.0" },
});
ok("initialize", init.result?.serverInfo?.name === "lesson-copilot", init);
send({ jsonrpc: "2.0", method: "notifications/initialized" });

// 2. tools/list
const tools = await rpc("tools/list", {});
const names = tools.result?.tools?.map((t) => t.name).sort();
ok("tools/list has fs_list/fs_read/fs_stat/git_status", JSON.stringify(names) === JSON.stringify(["fs_list", "fs_read", "fs_stat", "git_status"]), names);

// 2b. git status snapshot
const gs = await rpc("tools/call", { name: "git_status", arguments: {} });
const gsj = gs.result?.structuredContent || JSON.parse(gs.result?.content?.[0]?.text || "{}");
ok("git_status returns files map", gsj && typeof gsj.files === "object", Object.keys(gsj?.files || {}).slice(0, 3));

// 3. fs_list on the lessons workspace
const listed = await rpc("tools/call", { name: "fs_list", arguments: { path: ".", depth: 1 } });
const lrows = JSON.parse(listed.result?.content?.[0]?.text || "{}");
ok("fs_list returns root+entries", !!lrows.root && Array.isArray(lrows.entries) && lrows.entries.length > 3, lrows.entries?.slice(0, 5));
ok("fs_list dirs first & md first", lrows.entries[0]?.type === "dir", lrows.entries?.slice(0, 3));

// 4. fs_read a real lesson
const mdEntry = lrows.entries.find((e) => e.type === "file" && e.ext === ".md") ||
  (await rpc("tools/call", { name: "fs_list", arguments: { path: "builder", depth: 1 } })
    .then((r) => JSON.parse(r.result.content[0].text).entries.find((e) => e.ext === ".md")));
const read = await rpc("tools/call", { name: "fs_read", arguments: { path: mdEntry.path } });
const rdata = read.result?.structuredContent;
ok("fs_read utf-8 md", rdata?.encoding === "utf-8" && rdata.content.length > 200, { path: mdEntry.path, enc: rdata?.encoding });

// 5. fs_stat
const stat = await rpc("tools/call", { name: "fs_stat", arguments: { path: mdEntry.path } });
ok("fs_stat exists", stat.result?.structuredContent?.exists === true, stat.result);

// 6. path traversal must fail
const evil = await rpc("tools/call", { name: "fs_read", arguments: { path: "../outside.md" } });
ok("fs_read blocks traversal", evil.result?.isError === true, evil.result?.content?.[0]?.text?.slice(0, 80));

// 7. resources: panel.html
const res = await rpc("resources/read", { uri: "ui://lesson-copilot/panel.html" });
const panel = res.result?.contents?.[0];
ok("resources/read panel.html (mcp-app profile)", panel?.mimeType === "text/html;profile=mcp-app" && (panel.blob || panel.text), { mime: panel?.mimeType });

// 8. resources: a file (text) + list
const fileRes = await rpc("resources/read", { uri: "ui://lesson-copilot/file/" + mdEntry.path.split("/").map(encodeURIComponent).join("/") });
ok("resources/read workspace file", fileRes.result?.contents?.[0]?.mimeType === "text/markdown", fileRes.error || fileRes.result?.contents?.[0]?.mimeType);

const resList = await rpc("resources/list", {});
ok("resources/list", Array.isArray(resList.result?.resources), resList.error);

// 9. panel assets (chunked mermaid)
const asset = await rpc("resources/read", { uri: "ui://lesson-copilot/assets/assets.json" });
ok("assets manifest readable", /mermaid\.js\./.test(asset.result?.contents?.[0]?.text || ""), asset.error);
const chunk = await rpc("resources/read", { uri: "ui://lesson-copilot/assets/mermaid.js.0" });
const chunkText = chunk.result?.contents?.[0]?.text || "";
ok("mermaid chunk under 4MB", chunkText.length > 1_000_000 && chunkText.length < 4_194_304, { len: chunkText.length });

// 10. resources/templates/list
const tpl = await rpc("resources/templates/list", {});
ok("resources/templates/list has file template",
  tpl.result?.resourceTemplates?.some((t) => String(t.uriTemplate).includes("lesson-copilot/file/")), tpl.result?.resourceTemplates);

console.log(process.exitCode ? "\nSMOKE FAILED" : "\nSMOKE PASSED");
proc.stdout.removeAllListeners("data");
proc.kill("SIGKILL");
process.exit(process.exitCode || 0);
