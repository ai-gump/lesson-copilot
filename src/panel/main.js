// lesson-copilot panel
// Workspace file browser + enhanced Markdown reading (Mermaid / images) +
// selection popup that sends course-writing optimization actions to the agent
// (ui/message) or quick-asks the LLM (sampling).
import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { z } from "zod";

// mermaid 体积 ~3.4MB，超出 ui:// 单资源读取上限（4MB 面板整体即超限），
// 因此拆为 dist/ui/assets/mermaid.js，首次遇到 mermaid 图时经 resources/read 拉取注入。
let mermaidLoader = null;
async function readAssetText(name) {
  const res = await app.readServerResource({ uri: "ui://lesson-copilot/assets/" + name });
  const c = res.contents && res.contents[0];
  if (!c || typeof c.text !== "string") throw new Error("asset unavailable: " + name);
  return c.text;
}
function ensureMermaid() {
  if (window.mermaid) return Promise.resolve(window.mermaid);
  if (!mermaidLoader) {
    mermaidLoader = (async () => {
      const manifest = JSON.parse(await readAssetText("assets.json"));
      const chunks = await Promise.all(manifest.scripts.map(readAssetText));
      const s = document.createElement("script");
      s.textContent = chunks.join("");
      document.head.append(s); // 同步执行，append 返回即完成
      const ns = window.mermaid;
      if (!ns) throw new Error("mermaid global missing after load");
      // esbuild globalName 命名空间：真实 API 在 .default；直连 UMD 时在对象本身
      const api = ns.default && typeof ns.default.initialize === "function" ? ns.default : ns;
      if (typeof api.initialize !== "function") throw new Error("mermaid API not found on global");
      return api;
    })().catch((e) => { mermaidLoader = null; throw e; });
  }
  return mermaidLoader;
}

const PLUGIN_VERSION = "0.1.0";
const URI_FILE_BASE = "ui://lesson-copilot/file/";
const MAX_SELECTION = 4000;

// ---------------------------------------------------------------- state -------

const state = {
  connected: false,
  root: "",
  doc: null, // { path, text, mtimeMs, mime, ext, kind }
  headings: [], // [{level, text, el}]
  lastSelection: null, // {text, heading}
  objectUrls: [], // blobs created for images of current render
  mermaidId: 0,
  theme: "light",
};

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

// ------------------------------------------------------------- actions -------

// Each action becomes a self-contained agent instruction. The wording distills
// the ai-gump-lessons course-writing skill so it works even when the skill
// itself is not loaded.
const ACTIONS = [
  {
    id: "plain", icon: "🗣", label: "讲人话",
    hint: "口语化重写这段：反翻译腔、去论文腔",
    instruction: [
      "目标：把这段改写成人话——像老师在讲，不像论文，也不像翻译。",
      "手法：",
      "1) 反翻译腔：先读懂，再按中文语序重新讲一遍；名词堆叠的长定语拆成动宾短句。",
      '2) 论文腔黑名单替换：「回扣」→「接着上一篇讲」；「钉死」→「说清」；「消歧」→「先把容易撞车的词说清楚」；「口径」→「测试环境」；「在此声明」→直接说事；「原意转述」→「大意翻译过来是」；「切口」→「路线/做法」。',
      '3) 对象感：能用「你」就用「你」，把读者放进具体处境。',
      "红线：不动章节结构、表格、图（mermaid/截图）、数字、链接、加粗关键结论；只改说话方式。",
    ].join("\n"),
  },
  {
    id: "evidence", icon: "📎", label: "展开论据",
    hint: "为论点补证据与出处，查不到就明说",
    instruction: [
      "目标：为这段的论点补齐论据——数据、官方原文、对比、反例、边界条件。",
      "手法：优先一手来源（官方 README / 论文 / 公告），逐条在正文就近标注出处链接；官方没说清的地方明确写「官方未解释/未提供」，绝不脑补机制或编数字。",
      "输出：融入正文、保持本讲口语化文风，不要写成参考文献腔。",
    ].join("\n"),
  },
  {
    id: "argument", icon: "🎯", label: "展开论点",
    hint: "把论点讲透：是什么 / 为什么 / 边界",
    instruction: [
      "目标：把这段的论点讲透——它是什么、为什么成立、适用边界在哪、什么时候失效。",
      "手法：先用一句加粗的话给出结论，再展开机制（用类比或具体处境），最后交代边界；保持口语化，别堆术语。",
      "红线：只展开这段的论点，不改动其他内容；机制解释必须有出处，没有就明说。",
    ].join("\n"),
  },
  {
    id: "example", icon: "🧪", label: "补个例子",
    hint: "配一个具体、可贯穿的例子",
    instruction: [
      "目标：给这段配一个具体、可贯穿的例子（场景开场风格），让抽象概念落地。",
      '手法：例子要带真实处境和真实参数（参考"24GB 卡跑 40GB 模型"这种风格），后文可以用"接着说我们的例子"回访；例子参数只来自本讲已有内容或官方文档，不虚构。',
    ].join("\n"),
  },
  {
    id: "tolist", icon: "📋", label: "落列表",
    hint: "分号长句 / 参数堆叠拆成清单或表格",
    instruction: [
      "目标：这段里有分号长句、参数堆叠或步骤串讲，把枚举落到列表或表格里。",
      "手法：参数说明、排查步骤、条件分支→列表；对照关系→表格；组与组之间留一句人话过渡。",
      "红线：只动排版，不改内容与结论。",
    ].join("\n"),
  },
  {
    id: "terms", icon: "🔤", label: "术语补课",
    hint: "首现术语补人话解释",
    instruction: [
      "目标：排查这段（及顺带全文重复用到却没解释的）术语，在首次出现处补人话解释。",
      '手法：方向性、易反义的术语（典型如"卸载/offload——不是 GPU 不用，恰恰相反"）必须讲清方向；解释放首现处，一句话或括号即可；家喻户晓的词不用解释。判断标准：读者会不会把这个词理解反？',
    ].join("\n"),
  },
  {
    id: "verify", icon: "🔍", label: "查引用",
    hint: "核实引用、数字、PR 号出处",
    instruction: [
      "目标：核实这段的引用与事实——跨篇引用的小节名、性能数字、时间线、PR 号、star 数。",
      "手法：打开被引用的文件或官方来源逐一核对；对不上的改成实际内容或删除；查不到出处的数字删掉或标「待核实」；需要联网核实的就用搜索，别只凭记忆。",
      "输出：在回复里逐条说明「核实了什么、改了什么、依据是什么」。",
    ].join("\n"),
  },
  {
    id: "tone", icon: "🩺", label: "论文腔体检",
    hint: "黑名单词扫描 + 改写建议",
    instruction: [
      "目标：给这段（用户只圈了这段，但腔调是全文的——必要时可顺全文）做论文腔/翻译腔体检。",
      '手法：扫描黑名单词（回扣、钉死、消歧、口径、原意转述、在此声明、定性、切口、世界观滥用、元话语宣布式开场）和翻译腔症状（名词堆叠、被动连用、超长定语）；逐处给出【原文 → 建议改写】对照，能直接改的直接改，拿不准的列出来问用户。',
      '自查：改完 `grep -n "回扣\\|钉死\\|消歧\\|口径\\|原意转述\\|在此声明" <file>` 应零命中；链接数与改前一致。',
    ].join("\n"),
  },
];

function buildActionMessage(action, ctx) {
  const truncated = ctx.text.length >= MAX_SELECTION ? "（选区过长，已截断）" : "";
  return [
    `【lesson-copilot｜共读优化】动作：${action.label}（${action.hint}）`,
    "",
    `- 文件：${ctx.path}`,
    `- 小节：${ctx.heading || "（未识别，请用选中文本定位）"}`,
    "",
    "选中文本（原文照录，供定位）" + truncated + '：',
    '"""',
    ctx.text.slice(0, MAX_SELECTION),
    '"""',
    "",
    "请直接修改上述文件中的这一段：",
    action.instruction,
    "",
    "要求：",
    "1. 若本仓库存在 course-writing skill（如 .agents/skills/course-writing/SKILL.md），先加载并遵循它；没有就按上面要求本身执行。",
    "2. 修改用 Edit 直接落到文件；改完调用 lesson-copilot 面板的 show_in_viewer 工具打开该文件，用 quote 传改后段落的前几十个字来高亮，让读者立刻看到效果。",
    "3. 回复里简短说明改了什么、依据是什么。",
  ].join("\n");
}

function buildQuestionMessage(question, ctx) {
  return [
    "【lesson-copilot｜共读提问】",
    "",
    `- 文件：${ctx.path}`,
    `- 小节：${ctx.heading || "未知"}`,
    ctx.text ? "选中文本（用户正指着这段问）：\n\"\"\"\n" + ctx.text.slice(0, MAX_SELECTION) + '\n"""' : "",
    "",
    `问题：${question}`,
    "",
    "请结合本仓库上下文回答（读相关文件再答，别猜）；如果答完发现该顺手改文件，直接改并说明。",
  ].filter(Boolean).join("\n");
}

// ------------------------------------------------------------ server bridge --

async function callTool(name, args) {
  const res = await app.callServerTool({ name, arguments: args || {} });
  const text = (res.content || []).map((c) => (c.type === "text" ? c.text : "")).join("");
  if (res.isError) throw new Error(text || `tool ${name} failed`);
  if (res.structuredContent !== undefined) return res.structuredContent;
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

// Normalize a resource blob payload into a BlobPart. Depending on the relay
// path, blob may arrive as Uint8Array, ArrayBuffer, plain array, base64
// string, or a numeric-keyed object from a JSON round-trip.
function toBlobPart(b) {
  if (typeof b === "string") {
    const bin = atob(b);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }
  if (b instanceof Uint8Array || b instanceof ArrayBuffer || Array.isArray(b)) return b;
  if (b && typeof b === "object" && Array.isArray(b.data)) return new Uint8Array(b.data); // {type:'Buffer',data:[...]}
  if (b && typeof b === "object") {
    const keys = Object.keys(b);
    const arr = new Uint8Array(keys.length);
    for (const k of keys) arr[+k] = b[k];
    return arr;
  }
  throw new Error("unsupported blob payload");
}

async function fetchFileBlob(relPath) {
  const enc = relPath.split("/").map(encodeURIComponent).join("/");
  const res = await app.readServerResource({ uri: URI_FILE_BASE + enc });
  const c = res.contents && res.contents[0];
  if (!c) throw new Error(`resource empty: ${relPath}`);
  if (c.blob != null) return { blob: new Blob([toBlobPart(c.blob)], { type: c.mimeType || "application/octet-stream" }), mime: c.mimeType };
  if (c.text != null) return { blob: new Blob([c.text], { type: c.mimeType || "text/plain" }), mime: c.mimeType };
  throw new Error(`resource has no content: ${relPath}`);
}

// ------------------------------------------------------------------- app ------

const app = new App(
  { name: "lesson-copilot", version: PLUGIN_VERSION },
  { tools: { listChanged: true }, availableDisplayModes: ["inline", "fullscreen"] },
  { autoResize: false },
);

// --- panel tools the agent can call (register before connect) ---

app.registerTool("get_view", {
  title: "看读者正在看什么",
  description: "What the user is looking at in the lesson-copilot panel: open document, current selection and its nearest heading. Call when the user says \"this/here/选中\" about the panel.",
}, () => {
  const view = {
    document: state.doc ? { path: state.doc.path, kind: state.doc.kind } : null,
    selection: state.lastSelection,
    visibleHeading: visibleHeading(),
  };
  return { content: [{ type: "text", text: JSON.stringify(view) }], structuredContent: view };
});

app.registerTool("show_in_viewer", {
  title: "在共读面板打开并高亮",
  description: "Open a workspace file in the lesson-copilot panel and highlight targets (quote preferred). Use it to point the user at places in a lesson — e.g. after editing, show the rewritten passage.",
  inputSchema: z.object({
    targets: z.array(z.object({
      path: z.string().describe("Workspace-relative file path"),
      heading: z.string().optional().describe("Heading text to scroll to"),
      quote: z.string().max(500).optional().describe("Exact text to highlight"),
    })).min(1),
    note: z.string().max(500).optional().describe("Short caption shown as a toast"),
  }),
}, async ({ targets, note }) => {
  let matched = 0;
  const first = targets[0];
  if (first && (!state.doc || state.doc.path !== first.path)) await openDoc(first.path, { silent: true });
  clearHighlights();
  for (const t of targets) {
    if (state.doc && t.path === state.doc.path) {
      if (t.quote && highlightText(t.quote)) matched++;
      else if (t.heading && scrollToHeading(t.heading)) matched++;
    }
  }
  if (note) toast(note, 6000);
  return {
    content: [{ type: "text", text: `opened ${state.doc ? state.doc.path : "?"}, matched ${matched}/${targets.length}` }],
    structuredContent: { opened: state.doc ? state.doc.path : null, matched },
  };
});

// ------------------------------------------------------------------ boot ------

async function boot() {
  try {
    await app.connect();
    state.connected = true;
  } catch (e) {
    status(`面板连接失败：${e && e.message ? e.message : e}（可刷新重试）`);
    return;
  }
  app.onhostcontextchanged = applyTheme;
  applyTheme();
  await initTree();
  const last = localStorage.getItem("lesson-copilot:last");
  if (last) openDoc(last).catch(() => {});
  setInterval(autoReloadTick, 2000);
}

function applyTheme() {
  const t = app.getHostContext && app.getHostContext();
  const next = t && t.theme === "dark" ? "dark" : "light";
  if (next !== state.theme) {
    state.theme = next;
    document.documentElement.dataset.theme = next;
    if (state.doc && state.doc.kind === "md") renderDoc(state.doc.text, { keepScroll: true });
  } else {
    document.documentElement.dataset.theme = next;
  }
}

// -------------------------------------------------------------- file tree -----

async function initTree() {
  const res = await callTool("fs_list", { path: ".", depth: 1 });
  state.root = res.root || "";
  $("#wsRoot").textContent = shortenPath(state.root);
  renderTreeLevel($("#tree"), ".", res.entries);
}

function shortenPath(p) {
  return p.length > 28 ? "…" + p.slice(-27) : p;
}

function renderTreeLevel(container, dirPath, entries) {
  container.innerHTML = "";
  for (const e of entries) {
    const row = el("div", "tree-row" + (e.type === "dir" ? " dir" : " file"));
    row.dataset.path = e.path;
    if (e.type === "dir") {
      const chev = el("span", "chev", "▸");
      row.append(chev, el("span", "tree-icon", "📁"), el("span", "tree-name", e.name));
      row.addEventListener("click", () => toggleDir(row, chev, e.path));
    } else {
      const icon = e.ext === ".md" ? "📘" : isImageExt(e.ext) ? "🖼" : "📄";
      row.append(el("span", "chev spacer", ""), el("span", "tree-icon", icon), el("span", "tree-name", e.name));
      if (e.ext === ".md") row.classList.add("md");
      row.title = e.path + (e.size ? ` · ${fmtSize(e.size)}` : "");
      row.addEventListener("click", () => openDoc(e.path));
    }
    container.append(row);
  }
}

async function toggleDir(row, chev, dirPath) {
  const kids = row.nextElementSibling;
  if (kids && kids.classList.contains("tree-kids")) {
    const open = kids.style.display !== "none";
    kids.style.display = open ? "none" : "";
    chev.textContent = open ? "▸" : "▾";
    row.classList.toggle("open", !open);
    return;
  }
  chev.textContent = "…";
  try {
    const res = await callTool("fs_list", { path: dirPath, depth: 1 });
    const box = el("div", "tree-kids");
    renderTreeLevel(box, dirPath, res.entries);
    row.after(box);
    chev.textContent = "▾";
    row.classList.add("open");
  } catch (e) {
    chev.textContent = "▸";
    toast("读取目录失败：" + e.message);
  }
}

let filterCache = null;
async function onFilterInput(v) {
  const box = $("#tree");
  const q = v.trim().toLowerCase();
  if (!q) {
    filterCache = null;
    await initTree();
    return;
  }
  if (!filterCache) {
    try { filterCache = flattenEntries((await callTool("fs_list", { path: ".", depth: 9 })).entries); }
    catch (e) { toast("扫描失败：" + e.message); return; }
  }
  const hits = filterCache.filter((e) => e.type === "file" && e.path.toLowerCase().includes(q)).slice(0, 300);
  const frag = document.createDocumentFragment();
  if (!hits.length) frag.append(el("div", "tree-empty", "无匹配文件"));
  for (const h of hits) {
    const row = el("div", "tree-row file" + (h.ext === ".md" ? " md" : ""));
    row.dataset.path = h.path;
    row.append(el("span", "chev spacer", ""), el("span", "tree-icon", h.ext === ".md" ? "📘" : "📄"),
      el("span", "tree-name", h.path));
    row.title = h.path;
    row.addEventListener("click", () => openDoc(h.path));
    frag.append(row);
  }
  box.innerHTML = "";
  box.append(frag);
}

function flattenEntries(entries, out = []) {
  for (const e of entries || []) {
    out.push(e);
    if (e.children) flattenEntries(e.children, out);
  }
  return out;
}

function isImageExt(ext) {
  return [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".avif", ".ico"].includes(ext);
}
function isTextExt(ext) {
  const textish = new Set([".md", ".markdown", ".txt", ".json", ".jsonc", ".yml", ".yaml", ".toml", ".js", ".mjs", ".cjs",
    ".ts", ".py", ".sh", ".bash", ".zsh", ".html", ".css", ".csv", ".xml", ".sql", ".go", ".rs", ".java", ".c", ".h",
    ".cpp", ".proto", ".log", ".ini", ".cfg", ".gitignore", ".mmd", ".mermaid", ".diff"]);
  return textish.has(ext);
}

// ---------------------------------------------------------------- open doc ----

async function openDoc(relPath, opts = {}) {
  let res;
  try {
    res = await callTool("fs_read", { path: relPath });
  } catch (e) {
    toast("打开失败：" + e.message);
    return;
  }
  const ext = (relPath.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || "";
  const kind = ext === "md" || ext === "markdown" ? "md"
    : isImageExt("." + ext) ? "image"
    : isTextExt("." + ext) ? "text"
    : res.encoding === "utf-8" ? "text" : "binary";

  state.doc = { path: relPath, text: kind === "text" || kind === "md" ? res.content : "", mtimeMs: res.mtimeMs, ext, kind };
  localStorage.setItem("lesson-copilot:last", relPath);
  clearHighlights();
  state.lastSelection = null;

  $("#docPath").textContent = relPath;
  $("#docMeta").textContent = "";
  markActiveTreeRow(relPath);
  hidePopup();
  hideAsk();

  if (kind === "md") renderDoc(state.doc.text);
  else if (kind === "image") await renderImageDoc(relPath, res.mime);
  else if (kind === "text") renderTextDoc(state.doc.text);
  else renderBinaryDoc(relPath, res);

  if (!opts.silent) $("#docView").scrollTop = 0;
}

function markActiveTreeRow(path) {
  document.querySelectorAll(".tree-row.active").forEach((n) => n.classList.remove("active"));
  const row = document.querySelector(`.tree-row[data-path="${CSS.escape(path)}"]`);
  if (row) row.classList.add("active");
}

function renderTextDoc(text) {
  const view = $("#docView");
  view.innerHTML = "";
  const pre = el("pre", "plain-text");
  pre.textContent = text.length > 2_000_000 ? text.slice(0, 2_000_000) + "\n…（过大已截断）" : text;
  view.append(pre);
}

async function renderImageDoc(relPath, mime) {
  const view = $("#docView");
  view.innerHTML = "";
  const wrap = el("div", "image-doc");
  const cap = el("div", "doc-caption", relPath);
  try {
    const { blob } = await fetchFileBlob(relPath);
    const img = el("img");
    img.src = URL.createObjectURL(blob);
    state.objectUrls.push(img.src);
    wrap.append(img);
  } catch (e) {
    wrap.append(el("div", "error", "图片加载失败：" + e.message));
  }
  wrap.append(cap);
  view.append(wrap);
}

function renderBinaryDoc(relPath, res) {
  const view = $("#docView");
  view.innerHTML = "";
  const box = el("div", "binary-doc");
  box.append(
    el("div", "", "🧱 暂不预览此格式"),
    el("div", "doc-caption", `${relPath} · ${res.mime || "unknown"} · ${fmtSize(res.size || 0)}`),
  );
  view.append(box);
}

// ------------------------------------------------------------ md rendering ----

function renderDoc(text, opts = {}) {
  const view = $("#docView");
  const keepScroll = opts.keepScroll ? view.scrollTop : 0;
  revokeObjectUrls();
  view.innerHTML = "";

  const article = el("article", "md-body");
  article.innerHTML = DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: false }), {
    ADD_ATTR: ["target", "id", "align"],
    FORBID_TAGS: ["style", "script", "iframe", "form"],
  });
  view.append(article);

  collectHeadings(article);
  wrapTables(article);
  interceptLinks(article);
  processMermaid(article);
  processImages(article);
  view.scrollTop = keepScroll;
  $("#docMeta").textContent = `${state.headings.length} 个标题`;
}

function collectHeadings(article) {
  state.headings = [...article.querySelectorAll("h1,h2,h3,h4,h5,h6")].map((h) => ({
    level: +h.tagName[1], text: h.textContent.trim(), el: h,
  }));
}

function wrapTables(article) {
  for (const t of article.querySelectorAll("table")) {
    if (t.parentElement?.classList.contains("table-wrap")) continue;
    const w = el("div", "table-wrap");
    t.replaceWith(w);
    w.append(t);
  }
}

function interceptLinks(article) {
  for (const a of article.querySelectorAll("a[href]")) {
    a.addEventListener("click", (ev) => {
      const href = a.getAttribute("href") || "";
      if (/^https?:\/\//i.test(href)) {
        ev.preventDefault();
        app.openLink({ url: href }).catch(() => {});
      } else if (href.endsWith(".md") || /\.(png|jpe?g|gif|webp|svg)$/i.test(href)) {
        ev.preventDefault();
        openDoc(resolveRel(href));
      }
    });
  }
}

async function processMermaid(article) {
  const blocks = [...article.querySelectorAll("pre > code.language-mermaid")];
  if (!blocks.length) return;
  const nodes = [];
  for (const code of blocks) {
    const src = code.textContent;
    const holder = el("figure", "mermaid-fig");
    const div = el("div");
    div.id = "mmd" + ++state.mermaidId;
    div.textContent = src;
    holder.append(div);
    code.parentElement.replaceWith(holder);
    nodes.push(div);
  }
  (async () => {
    try {
      const mermaid = await ensureMermaid();
      mermaid.initialize({
        startOnLoad: false,
        theme: state.theme === "dark" ? "dark" : "default",
        securityLevel: "strict",
        fontFamily: "system-ui, -apple-system, sans-serif",
      });
      await mermaid.run({ nodes });
    } catch (e) {
      // mermaid.run throws on the first failing diagram; render leftovers individually
      for (const n of nodes) {
        if (n.querySelector("svg")) continue;
        try { await mermaid.run({ nodes: [n] }); } catch {
          const fig = n.parentElement;
          if (fig) {
            fig.classList.add("mermaid-error");
            fig.textContent = "⚠ Mermaid 渲染失败，源码如下";
            const pre = el("pre", "mermaid-src");
            pre.textContent = n.textContent;
            fig.append(pre);
          }
        }
      }
    }
  })();
}

function processImages(article) {
  const docDir = state.doc.path.includes("/") ? state.doc.path.slice(0, state.doc.path.lastIndexOf("/")) : "";
  for (const img of article.querySelectorAll("img")) {
    const raw = img.getAttribute("src") || "";
    if (!raw || /^(https?:|data:|blob:)/i.test(raw)) continue;
    const rel = resolveRel(raw, docDir);
    const placeholder = "data:image/svg+xml;utf8," + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="36"><rect width="100%" height="100%" fill="#f2f3f5"/><text x="60" y="22" font-size="12" text-anchor="middle" fill="#999">加载图片…</text></svg>');
    img.dataset.lcSrc = rel;
    img.src = placeholder;
    fetchFileBlob(rel).then(({ blob }) => {
      if (img.dataset.lcSrc !== rel) return;
      const url = URL.createObjectURL(blob);
      state.objectUrls.push(url);
      img.src = url;
    }).catch(() => {
      img.classList.add("img-failed");
      img.alt = `图片加载失败：${rel}`;
      img.removeAttribute("src");
    });
  }
}

function resolveRel(href, baseDir) {
  const docDir = baseDir != null ? baseDir
    : state.doc.path.includes("/") ? state.doc.path.slice(0, state.doc.path.lastIndexOf("/")) : "";
  const combined = href.startsWith("/") ? href.slice(1) : (docDir ? docDir + "/" + href : href);
  const parts = [];
  for (const seg of combined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.map(encodeURIComponent).length ? decodeURIComponentSafe(parts.join("/")) : "";
}
function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function revokeObjectUrls() {
  for (const u of state.objectUrls) { try { URL.revokeObjectURL(u); } catch {} }
  state.objectUrls = [];
}

// --------------------------------------------------------- auto reload --------

let reloading = false;
async function autoReloadTick() {
  if (!state.connected || !state.doc || reloading) return;
  reloading = true;
  try {
    const st = await callTool("fs_stat", { path: state.doc.path });
    if (st.exists && st.mtimeMs !== state.doc.mtimeMs) {
      const savedSel = state.lastSelection;
      const top = $("#docView").scrollTop;
      await openDoc(state.doc.path, { silent: true });
      $("#docView").scrollTop = top;
      state.doc && (state.doc.mtimeMs = st.mtimeMs);
      state.lastSelection = savedSel;
      toast("文件已更新（Agent 改动或外部修改）", 2500);
    }
  } catch { /* ignore */ }
  reloading = false;
}

// ------------------------------------------------------- selection popup ------

let popupTimer = null;
function onSelectionChange() {
  clearTimeout(popupTimer);
  popupTimer = setTimeout(() => {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) { hidePopup(); state.lastSelection = null; return; }
    const range = sel.getRangeAt(0);
    const view = $("#docView");
    const container = range.commonAncestorContainer;
    const containerEl = container.nodeType === 3 ? container.parentElement : container;
    if (!containerEl || !view.contains(containerEl)) return;
    const text = sel.toString().trim();
    if (!text) { hidePopup(); return; }
    state.lastSelection = { text, heading: nearestHeading(range) };
    showPopup(range.getBoundingClientRect(), text);
  }, 220);
}

function nearestHeading(range) {
  const node = range.startContainer;
  const startEl = node.nodeType === 3 ? node.parentElement : node;
  if (!startEl) return null;
  const inHeading = startEl.closest("h1,h2,h3,h4,h5,h6");
  if (inHeading) return inHeading.textContent.trim();
  // last heading that appears before the selection in document order
  let cur = null;
  for (const h of state.headings) {
    if (h.el.compareDocumentPosition(startEl) & Node.DOCUMENT_POSITION_FOLLOWING) cur = h;
    else break;
  }
  return cur ? cur.text : null;
}

function showPopup(rect, text) {
  const pop = $("#popup");
  pop.classList.add("show");
  const pw = pop.offsetWidth || 460;
  const vw = window.innerWidth;
  let left = rect.left + rect.width / 2 - pw / 2;
  left = Math.max(8, Math.min(left, vw - pw - 8));
  let top = rect.top - pop.offsetHeight - 8;
  if (top < 8) top = rect.bottom + 8;
  pop.style.left = left + "px";
  pop.style.top = top + "px";
  const ctxEl = $("#popupSelCtx");
  ctxEl.textContent = text.length > 90 ? text.slice(0, 90) + "…" : text;
}

function hidePopup() {
  $("#popup").classList.remove("show");
}

function buildPopup() {
  const pop = $("#popup");
  const grid = $("#actionGrid");
  grid.innerHTML = "";
  for (const a of ACTIONS) {
    const btn = el("button", "action-btn");
    btn.title = a.hint;
    btn.append(el("span", "action-icon", a.icon), el("span", "", a.label));
    btn.addEventListener("mousedown", (e) => e.preventDefault()); // keep selection
    btn.addEventListener("click", () => sendAction(a));
    grid.append(btn);
  }
  $("#askInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); sendAsk("agent"); }
  });
  $("#askAgentBtn").addEventListener("click", () => sendAsk("agent"));
  $("#askQuickBtn").addEventListener("click", () => sendAsk("quick"));
}

async function sendAction(action) {
  if (!state.lastSelection) { toast("选区已失效，请重新选中"); return; }
  const ctx = { path: state.doc ? state.doc.path : "?", heading: state.lastSelection.heading, text: state.lastSelection.text };
  hidePopup();
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: buildActionMessage(action, ctx) }] });
    toast(`已把「${action.label}」发给 Agent，改完这里会自动刷新`, 4000);
  } catch (e) {
    toast("发送失败：" + (e && e.message ? e.message : e) + "（宿主可能不支持 ui/message）");
  }
}

async function sendAsk(mode) {
  const input = $("#askInput");
  const q = input.value.trim();
  if (!q) { input.focus(); return; }
  if (!state.doc) { toast("先打开一篇讲"); return; }
  const ctx = {
    path: state.doc.path,
    heading: state.lastSelection ? state.lastSelection.heading : null,
    text: state.lastSelection ? state.lastSelection.text : "",
  };
  input.value = "";
  if (mode === "agent") {
    hidePopup();
    try {
      await app.sendMessage({ role: "user", content: [{ type: "text", text: buildQuestionMessage(q, ctx) }] });
      toast("问题已发给 Agent（带选区上下文）", 3000);
    } catch (e) {
      toast("发送失败：" + (e && e.message ? e.message : e));
    }
    return;
  }
  // quick answer via sampling, shown in panel
  showAsk(q);
  try {
    const res = await app.createSamplingMessage({
      maxTokens: 2000,
      systemPrompt: "你是技术课程的共读助手。用中文口语化回答，重点突出，可用短列表；不确定的事实明说，不编造。",
      messages: [{
        role: { type: "role", role: "user" },
        content: { type: "text", text: buildQuestionMessage(q, ctx) + "\n（这是面板内快答，简明扼要即可）" },
      }],
    });
    const parts = Array.isArray(res.content) ? res.content : [res.content];
    const answer = parts.map((p) => (p && p.type === "text" ? p.text : "")).join("").trim() || "（空回复）";
    renderAskAnswer(answer);
  } catch (e) {
    renderAskAnswer("⚠ 快答失败：" + (e && e.message ? e.message : e) + "\n\n可改用「问 Agent」发进会话。");
  }
}

function showAsk(question) {
  const box = $("#askPanel");
  box.classList.add("show");
  $("#askQ").textContent = question;
  $("#askA").innerHTML = '<div class="ask-loading">思考中…</div>';
}
function renderAskAnswer(mdText) {
  if (!$("#askPanel").classList.contains("show")) return;
  $("#askA").innerHTML = DOMPurify.sanitize(marked.parse(mdText, { gfm: true }), {
    FORBID_TAGS: ["style", "script", "iframe", "img"],
  });
}
function hideAsk() {
  $("#askPanel").classList.remove("show");
}

// ------------------------------------------------------------ highlighting ----

function clearHighlights() {
  document.querySelectorAll("mark.lc-hl").forEach((m) => {
    const parent = m.parentNode;
    if (!parent) return;
    m.replaceWith(...m.childNodes);
    parent.normalize();
  });
}

function highlightText(quote) {
  const norm = (s) => s.replace(/\s+/g, "");
  const target = norm(quote);
  if (!target) return false;
  const walker = document.createTreeWalker($("#docView"), NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  const nodes = [];
  let buf = "";
  while (walker.nextNode()) { nodes.push(walker.currentNode); buf += walker.currentNode.nodeValue; }
  // build normalized string with index mapping back to buf
  let nbuf = "";
  const map = [];
  for (let i = 0; i < buf.length; i++) {
    const ch = buf[i];
    if (/\s/.test(ch)) continue;
    nbuf += ch;
    map.push(i);
  }
  const at = nbuf.indexOf(target);
  if (at < 0) return false;
  const startOrig = map[at];
  const endOrig = map[at + target.length - 1] + 1;
  wrapRangeInMarks(nodes, startOrig, endOrig);
  const firstMark = document.querySelector("mark.lc-hl");
  if (firstMark) firstMark.scrollIntoView({ behavior: "smooth", block: "center" });
  return true;
}

function wrapRangeInMarks(textNodes, start, end) {
  let offset = 0;
  for (const node of textNodes) {
    const len = node.nodeValue.length;
    const nodeStart = offset, nodeEnd = offset + len;
    offset = nodeEnd;
    if (nodeEnd <= start || nodeStart >= end) continue;
    if (!node.parentNode) continue; // already wrapped/replaced
    const s = Math.max(start, nodeStart) - nodeStart;
    const e = Math.min(end, nodeEnd) - nodeStart;
    let target = node;
    if (s > 0) target = target.splitText(s);
    if (e - s < target.nodeValue.length) target.splitText(e - s);
    const mark = el("mark", "lc-hl");
    target.replaceWith(mark);
    mark.append(target);
  }
}

function scrollToHeading(text) {
  const want = text.trim();
  const h = state.headings.find((x) => x.text === want)
    || state.headings.find((x) => x.text.includes(want) || want.includes(x.text));
  if (!h) return false;
  h.el.scrollIntoView({ behavior: "smooth", block: "start" });
  h.el.classList.add("lc-flash");
  setTimeout(() => h.el.classList.remove("lc-flash"), 2500);
  return true;
}

function visibleHeading() {
  const mid = window.innerHeight / 2;
  let cur = null;
  for (const h of state.headings) {
    const r = h.el.getBoundingClientRect();
    if (r.top <= mid) cur = h.text;
  }
  return cur;
}

// ------------------------------------------------------------------- misc -----

function toast(msg, ms = 3000) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.remove("show"), ms);
}

function status(msg) {
  const s = $("#status");
  s.textContent = msg;
  s.classList.toggle("show", !!msg);
}

function fmtSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

// ---------------------------------------------------------------- wiring ------

document.addEventListener("selectionchange", onSelectionChange);
document.addEventListener("mouseup", () => setTimeout(onSelectionChange, 0));
document.addEventListener("keyup", (e) => {
  if (e.shiftKey || e.key.startsWith("Arrow")) setTimeout(onSelectionChange, 0);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { hidePopup(); hideAsk(); }
});
$("#refreshBtn").addEventListener("click", async () => {
  if (state.doc) { await openDoc(state.doc.path, { silent: true }); toast("已刷新"); }
});
$("#filterInput").addEventListener("input", (e) => onFilterInput(e.target.value));
$("#askClose").addEventListener("click", hideAsk);
$("#sidebarToggle").addEventListener("click", () => document.body.classList.toggle("sidebar-collapsed"));

buildPopup();
boot();
