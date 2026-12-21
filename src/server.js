// lesson-copilot MCP server
// - serves the panel resource (ui://lesson-copilot/panel.html)
// - serves workspace files as ui://lesson-copilot/file/<path> resources (images, text)
// - exposes fs_list / fs_read / fs_stat tools used by the panel (and the agent)
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PANEL_FILE = path.join(PLUGIN_ROOT, "dist", "ui", "panel.html");
const WORKSPACE_ROOT = path.resolve(process.env.ZCODE_WORKSPACE_ROOT || process.cwd());
const URI_BASE = "ui://lesson-copilot";

const VERSION = "0.1.0";

// directories that are never useful in a lessons workspace browser
const IGNORED_NAMES = new Set([
  ".git", "node_modules", ".zcode", ".DS_Store", "__pycache__", ".venv",
  ".pytest_cache", ".idea", ".vscode",
]);

const TEXT_MIME = {
  ".md": "text/markdown", ".markdown": "text/markdown",
  ".txt": "text/plain", ".json": "application/json", ".jsonc": "application/json",
  ".yml": "text/yaml", ".yaml": "text/yaml", ".toml": "text/plain",
  ".js": "text/javascript", ".mjs": "text/javascript", ".cjs": "text/javascript", ".ts": "text/typescript",
  ".py": "text/x-python", ".sh": "text/x-sh", ".bash": "text/x-sh", ".zsh": "text/x-sh",
  ".html": "text/html", ".css": "text/css", ".csv": "text/csv", ".svg": "image/svg+xml",
  ".xml": "text/xml", ".sql": "text/x-sql", ".go": "text/x-go", ".rs": "text/x-rust", ".java": "text/x-java",
  ".c": "text/x-c", ".h": "text/x-c", ".cpp": "text/x-cpp", ".proto": "text/plain",
};
const BINARY_MIME = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".bmp": "image/bmp", ".ico": "image/x-icon", ".avif": "image/avif",
  ".pdf": "application/pdf", ".zip": "application/zip", ".gz": "application/gzip",
  ".woff": "font/woff", ".woff2": "font/woff2",
};
// extensions treated as previewable text (fallback when not in TEXT_MIME)
const TEXT_EXTS = new Set([
  ...Object.keys(TEXT_MIME), ".log", ".ini", ".cfg", ".conf", ".env", ".gitignore", ".editorconfig",
  ".mermaid", ".mmd", ".tex", ".sty", ".cls", ".diff", ".patch", ".scpt", ".applescript",
  ".kt", ".swift", ".rb", ".php", ".lua", ".pl", ".r", ".m", ".mm", ".hcl", ".tf",
]);

function mimeFor(p) {
  const ext = path.extname(p).toLowerCase();
  return BINARY_MIME[ext] || TEXT_MIME[ext] || "application/octet-stream";
}

function resolveSafe(rel) {
  const clean = String(rel || ".").replace(/^\/+/, "");
  const abs = path.resolve(WORKSPACE_ROOT, clean === "" ? "." : clean);
  if (abs !== WORKSPACE_ROOT && !abs.startsWith(WORKSPACE_ROOT + path.sep)) {
    throw new Error(`path escapes workspace: ${rel}`);
  }
  return abs;
}

function toRel(abs) {
  const rel = path.relative(WORKSPACE_ROOT, abs);
  return rel === "" ? "." : rel.split(path.sep).join("/");
}

function isIgnored(name) {
  return IGNORED_NAMES.has(name) || name.endsWith(".app");
}

function sortEntries(a, b) {
  if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
  const amd = a.ext === ".md", bmd = b.ext === ".md";
  if (amd !== bmd) return amd ? -1 : 1;
  return a.name.localeCompare(b.name, "zh-Hans-CN");
}

function listDir(rel, depth, out = []) {
  const abs = resolveSafe(rel);
  let dirents;
  try {
    dirents = fs.readdirSync(abs, { withFileTypes: true });
  } catch (e) {
    throw new Error(`cannot read directory ${rel}: ${e.message}`);
  }
  const entries = [];
  for (const d of dirents) {
    if (isIgnored(d.name)) continue;
    if (d.isDirectory()) {
      entries.push({ name: d.name, path: toRel(path.join(abs, d.name)), type: "dir", ext: "" });
    } else if (d.isFile()) {
      let size = 0;
      try { size = fs.statSync(path.join(abs, d.name)).size; } catch {}
      entries.push({
        name: d.name, path: toRel(path.join(abs, d.name)), type: "file",
        ext: path.extname(d.name).toLowerCase(), size,
      });
    }
  }
  entries.sort(sortEntries);
  out.push(...entries.map((e) => (depth > 1 && e.type === "dir"
    ? { ...e, children: listDir(e.path, depth - 1) }
    : e)));
  return out;
}

const server = new McpServer({ name: "lesson-copilot", version: VERSION });

// Read-only `git status --porcelain -z` snapshot used by the panel to tint
// changed files in the tree. Codes are the raw two-column porcelain status.
function gitStatusMap() {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { cwd: WORKSPACE_ROOT, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve({ root: WORKSPACE_ROOT, files: {}, error: err.message });
        const parts = String(stdout).split("\0");
        const files = {};
        for (let i = 0; i < parts.length; i++) {
          const rec = parts[i];
          if (!rec) continue;
          const code = rec.slice(0, 2);
          let file = rec.slice(3);
          // renames/copies are followed by the original path as a second NUL record
          if (code[0] === "R" || code[0] === "C") file = parts[++i] || file;
          files[file] = code;
        }
        resolve({ root: WORKSPACE_ROOT, files });
      },
    );
  });
}

// ---- UI resources -------------------------------------------------------------

registerAppResource(
  server, "panel", `${URI_BASE}/panel.html`,
  { title: "Lesson Copilot 共读面板", description: "Markdown co-reading panel with Mermaid/images and selection actions" },
  async (uri) => {
    // 宿主要求 HTML 面板资源以 text 返回（blob 会被拒）：对齐官方 pdf 插件的写法
    const html = await fs.promises.readFile(PANEL_FILE, "utf8");
    return { contents: [{ uri: String(uri), mimeType: "text/html;profile=mcp-app", text: html }] };
  },
);

// panel assets (mermaid.js etc.), kept out of panel.html to stay under the
// ~4MB per-resource read limit that large inline panels hit
server.registerResource(
  "panel-asset", new ResourceTemplate(`${URI_BASE}/assets/{+name}`, { list: undefined }),
  { mimeType: "text/javascript", description: "A static panel asset (JS) served as text." },
  async (uri) => {
    const href = String(uri);
    const prefix = `${URI_BASE}/assets/`;
    if (!href.startsWith(prefix)) throw new Error(`unexpected uri: ${href}`);
    const name = decodeURIComponent(href.slice(prefix.length));
    const abs = path.join(PLUGIN_ROOT, "dist", "ui", "assets", path.basename(name));
    if (!abs.startsWith(path.join(PLUGIN_ROOT, "dist", "ui", "assets"))) throw new Error(`bad asset name: ${name}`);
    const data = await fs.promises.readFile(abs).catch(() => null);
    if (data == null) throw new Error(`asset not found: ${name}`);
    const mime = abs.endsWith(".js") ? "text/javascript" : abs.endsWith(".css") ? "text/css" : "text/plain";
    return { contents: [{ uri: href, mimeType: mime, text: data.toString("utf8") }] };
  },
);

// workspace files as resources (mainly so the panel can load images as blobs)
server.registerResource(
  "workspace-file", new ResourceTemplate(`${URI_BASE}/file/{+path}`, { list: undefined }),
  { mimeType: "application/octet-stream", description: `A file inside the workspace, addressed by workspace-relative path. Use for images referenced by lessons (${URI_BASE}/file/maas/images/infra/x.png).` },
  async (uri) => {
    const href = String(uri);
    const prefix = `${URI_BASE}/file/`;
    if (!href.startsWith(prefix)) throw new Error(`unexpected uri: ${href}`);
    const rel = decodeURIComponent(href.slice(prefix.length));
    const abs = resolveSafe(rel);
    let st;
    try { st = await fs.promises.stat(abs); } catch { throw new Error(`not found: ${rel}`); }
    if (!st.isFile()) throw new Error(`not a file: ${rel}`);
    const mime = mimeFor(abs);
    const buf = await fs.promises.readFile(abs);
    if (mime.startsWith("text/") || mime === "application/json" || mime === "image/svg+xml") {
      return { contents: [{ uri: href, mimeType: mime, text: buf.toString("utf8") }] };
    }
    return { contents: [{ uri: href, mimeType: mime, blob: buf.toString("base64") }] };
  },
);

// ---- tools (used by the panel; also handy for the agent) ----------------------

server.registerTool(
  "fs_list", {
    title: "列出工作区文件",
    description: "List a workspace directory (dirs first, .md first, zh-aware sort). Returns entries; children are included up to depth.",
    inputSchema: {
      path: z.string().optional().describe("Workspace-relative dir path, defaults to workspace root"),
      depth: z.number().int().min(1).max(10).optional().describe("How deep to nest children (default 1)"),
    },
  },
  async ({ path: rel = ".", depth = 1 }) => {
    const entries = listDir(rel, depth);
    return {
      content: [{ type: "text", text: JSON.stringify({ root: WORKSPACE_ROOT, path: rel, entries }) }],
      structuredContent: { root: WORKSPACE_ROOT, path: rel, entries },
    };
  },
);

server.registerTool(
  "fs_read", {
    title: "读取工作区文件",
    description: "Read one workspace file. Text files come back as utf-8, binary as base64.",
    inputSchema: { path: z.string().describe("Workspace-relative file path") },
  },
  async ({ path: rel }) => {
    const abs = resolveSafe(rel);
    const st = await fs.promises.stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw new Error(`not found: ${rel}`);
    const mime = mimeFor(abs);
    const isText = mime.startsWith("text/") || mime === "application/json";
    const buf = await fs.promises.readFile(abs);
    return {
      content: [{ type: "text", text: isText ? buf.toString("utf8") : "" }],
      structuredContent: {
        path: rel, mime, size: st.size, mtimeMs: st.mtimeMs,
        encoding: isText ? "utf-8" : "base64",
        content: isText ? buf.toString("utf8") : buf.toString("base64"),
      },
    };
  },
);

server.registerTool(
  "fs_stat", {
    title: "查看文件状态",
    description: "Stat one workspace path (existence, dir/file, size, mtime).",
    inputSchema: { path: z.string().describe("Workspace-relative path") },
  },
  async ({ path: rel }) => {
    const abs = resolveSafe(rel);
    const st = await fs.promises.stat(abs).catch(() => null);
    const out = st
      ? { path: rel, exists: true, isDirectory: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs }
      : { path: rel, exists: false };
    return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
  },
);

server.registerTool(
  "git_status", {
    title: "查看 Git 变更状态",
    description: "Read-only `git status --porcelain` snapshot for the workspace. Returns { files: { path: status } }; status codes are the raw two-column porcelain codes (e.g. ' M', 'A ', 'D ', '??', 'R ').",
    inputSchema: {},
  },
  async () => {
    const out = await gitStatusMap();
    return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
  },
);

// ---- run ----------------------------------------------------------------------

// ZCode Helper 经 `zcode.cjs __zcode-plugin-host <file>` import 本模块并调用 main()。
export async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// 直接以 node 运行（冒烟测试 / harness）时自启；经 ZCode Helper 启动时由包装器调 main()。
// 注意：Helper 会在求值前删除 ELECTRON_RUN_AS_NODE，因此以原始 argv[2] 作为判据。
if (process.argv[2] !== "__zcode-plugin-host") await main();
