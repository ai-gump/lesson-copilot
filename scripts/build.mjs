// Build lesson-copilot: bundle the MCP server and inline the panel into a
// single self-contained panel.html (Mermaid included).
import * as esbuild from "esbuild";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

import { rm } from "node:fs/promises";
await rm(path.join(root, "dist/ui/assets"), { recursive: true, force: true });
await mkdir(path.join(root, "dist/ui"), { recursive: true });

// ---- server ------------------------------------------------------------------
await esbuild.build({
  entryPoints: [path.join(root, "src/server.js")],
  outfile: path.join(root, "dist/server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  minify: false,
  legalComments: "none",
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: "info",
});

// ---- mermaid asset, chunked under the ~4MB per-resource read limit -----------
// (ui:// 单次 resources/read 有 ~4MB 上限，超大脚本按 excalidraw 的做法分块，
//  面板并行读取后拼接注入；清单写在 assets.json)
await mkdir(path.join(root, "dist/ui/assets"), { recursive: true });
const mm = await esbuild.build({
  entryPoints: [path.join(root, "node_modules/mermaid/dist/mermaid.esm.mjs")],
  bundle: true,
  format: "iife",
  globalName: "mermaid",
  target: "es2022",
  minify: true,
  write: false,
  legalComments: "none",
  logLevel: "warning",
});
const mmJs = mm.outputFiles[0].text;
const CHUNK = 4_000_000;
const parts = [];
for (let i = 0; i < mmJs.length; i += CHUNK) parts.push(mmJs.slice(i, i + CHUNK));
await Promise.all(parts.map((t, i) => writeFile(path.join(root, "dist/ui/assets", `mermaid.js.${i}`), t)));
await writeFile(path.join(root, "dist/ui/assets/assets.json"), JSON.stringify({ scripts: parts.map((_, i) => `mermaid.js.${i}`) }));
console.log(`assets: mermaid ${(mmJs.length / 1048576).toFixed(2)} MB in ${parts.length} chunks`);

// ---- panel -------------------------------------------------------------------
const panel = await esbuild.build({
  entryPoints: [path.join(root, "src/panel/main.js")],
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  write: false,
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "info",
});
const js = panel.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
// KaTeX CSS with woff2 fonts inlined (woff/ttf dropped); keeps formulas crisp
// while staying a single panel.html resource.
const katex = await esbuild.build({
  stdin: {
    contents: '@import "katex/dist/katex.min.css";',
    resolveDir: root,
    loader: "css",
  },
  bundle: true,
  minify: true,
  write: false,
  loader: { ".woff2": "dataurl", ".woff": "empty", ".ttf": "empty" },
  logLevel: "warning",
});
const katexCss = katex.outputFiles[0].text;
const css = (await readFile(path.join(root, "src/panel/style.css"), "utf8")) + "\n" + katexCss;
const template = await readFile(path.join(root, "src/panel/panel.template.html"), "utf8");
const html = template.replace("/*__CSS__*/", () => css).replace("/*__JS__*/", () => js);
await writeFile(path.join(root, "dist/ui/panel.html"), html);
console.log(`panel.html: ${(html.length / 1024 / 1024).toFixed(2)} MB`);
