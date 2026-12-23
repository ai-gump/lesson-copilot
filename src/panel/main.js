// lesson-copilot panel
// Workspace file browser + enhanced Markdown reading (Mermaid / images) +
// selection popup that sends course-writing optimization actions to the agent
// (ui/message) or quick-asks the LLM (sampling).
import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { marked } from "marked";
import DOMPurify from "dompurify";
import katex from "katex";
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
// esbuild globalName puts the real API under .default; a plain UMD/global build
// exposes it on the namespace object itself. Normalize once so the cached branch
// and the freshly injected bundle return the same API.
function mermaidApi(ns) {
  return ns && ns.default && typeof ns.default.initialize === "function" ? ns.default : ns;
}
function ensureMermaid() {
  if (window.mermaid) return Promise.resolve(mermaidApi(window.mermaid));
  if (!mermaidLoader) {
    mermaidLoader = (async () => {
      const manifest = JSON.parse(await readAssetText("assets.json"));
      const chunks = await Promise.all(manifest.scripts.map(readAssetText));
      const s = document.createElement("script");
      s.textContent = chunks.join("");
      document.head.append(s); // 同步执行，append 返回即完成
      const ns = window.mermaid;
      if (!ns) throw new Error("mermaid global missing after load");
      const api = mermaidApi(ns);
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
  mermaidChain: Promise.resolve(),
  renderSeq: 0,
  theme: "light",
  tocActive: -1,
  tabs: [], // [{ path, scrollTop, anchor }]
  lightbox: null, // { zoom, baseWidth }
  scrollRestore: null, // { path, tab, timer }
  git: {}, // workspace path -> porcelain status code
  treeScroll: null, // tree scrollTop parked while the files tab is hidden
};

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

// Inline icon set on a 16px grid, used for the tree, tabs and chrome.
const ICONS = {
  chev: '<path d="M6 4l4 4-4 4"/>',
  folder: '<path d="M1.7 4.6c0-.9.7-1.6 1.6-1.6h2.9l1.5 1.5h4.9c.9 0 1.6.7 1.6 1.6v5.8c0 .9-.7 1.6-1.6 1.6H3.3c-.9 0-1.6-.7-1.6-1.6V4.6z" fill="currentColor" stroke="none"/>',
  file: '<path d="M4.2 1.8h4.9l3 3v9.4a.5.5 0 0 1-.5.5H4.2a.5.5 0 0 1-.5-.5V2.3a.5.5 0 0 1 .5-.5z"/><path d="M9 1.8v3.1h3.1"/>',
  md: '<rect x="1.5" y="2.8" width="13" height="10.4" rx="2.2" fill="currentColor" opacity=".16" stroke="none"/><path d="M4 10.3V6.2l1.9 2 1.9-2v4.1M11.9 6.2v4.1M10.2 8.6l1.7 1.7 1.7-1.7"/>',
  image: '<path d="M4.2 1.8h4.9l3 3v9.4a.5.5 0 0 1-.5.5H4.2a.5.5 0 0 1-.5-.5V2.3a.5.5 0 0 1 .5-.5z"/><path d="M9 1.8v3.1h3.1"/><circle cx="6.2" cy="7.6" r="1"/><path d="M3.9 11.6l2.4-2.2 1.8 1.6 2.2-2.2 1.8 1.9"/>',
  close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  copy: '<rect x="5.3" y="5.3" width="8" height="8" rx="1.6"/><path d="M10.7 5.3V3.9c0-.7-.6-1.3-1.3-1.3H3.9c-.7 0-1.3.6-1.3 1.3v5.5c0 .7.6 1.3 1.3 1.3h1.4"/>',
  check: '<path d="M3.2 8.4l3 3 6.6-6.8"/>',
  zoom: '<path d="M2.8 6.2V2.8h3.4M13.2 9.8v3.4H9.8M2.8 2.8l4.4 4.4M13.2 13.2L8.8 8.8"/>',
  box: '<path d="M8 1.8l5.6 3.1v6.2L8 14.2l-5.6-3.1V4.9L8 1.8z"/><path d="M2.4 4.9L8 8l5.6-3.1M8 8v6.2"/>',
};
function icon(name, size = 16) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = ICONS[name] || "";
  return svg;
}

function fileIcon(entry) {
  const ext = (entry.ext || (entry.path.match(/\.([a-z0-9]+)$/i) || [])[1] || "").toLowerCase();
  const dot = ext.startsWith(".") ? ext : "." + ext;
  if (dot === ".md" || dot === ".markdown") return icon("md");
  if (isImageExt(dot)) return icon("image");
  return icon("file");
}

// One tree row: [chevron] [icon] name … [git chip]. Folders get a chevron,
// files a spacer of the same width so the icons line up.
function buildTreeRow(path, name, kind) {
  const row = el("div", "tree-row" + (kind === "dir" ? " dir" : " file"));
  row.dataset.path = path;
  const chev = el("span", kind === "dir" ? "chev" : "chev spacer");
  if (kind === "dir") chev.append(icon("chev"));
  const ic = el("span", "tree-icon");
  ic.append(kind === "dir" ? icon("folder") : fileIcon({ path, ext: kind }));
  row.append(chev, ic, el("span", "tree-name", name));
  if (kind === ".md" || kind === ".markdown") row.classList.add("md");
  return { row, chev };
}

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

function buildAddFileMessage(path) {
  // Deliberately minimal: how the Agent should handle it lives in the
  // lesson-copilot skill, not in the message the user sees.
  return ["【lesson-copilot｜添加文件到对话】", "", `- 文件：${path}`].join("\n");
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
  const active = restoreTabs();
  const target = active && findTab(active) ? active : localStorage.getItem("lesson-copilot:last");
  if (target) {
    await openDoc(target);
    if (!state.doc && state.tabs.length) await openDoc(state.tabs[0].path);
  }
  renderTabs();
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
  hideTreeMenu();
  await refreshGitStatus();
  const res = await callTool("fs_list", { path: ".", depth: 1 });
  state.root = res.root || "";
  setWsRoot();
  renderTreeLevel($("#tree"), ".", res.entries);
}

// ---------------------------------------------------------------- git status --

function gitState(code) {
  const c = code || "";
  if (c.includes("D")) return "deleted";
  if (c.includes("?")) return "untracked";
  if (c.includes("A")) return "added";
  if (c.includes("R")) return "renamed";
  if (c.includes("C")) return "copied";
  return "modified";
}
function gitBadge(code) {
  const c = (code || "").trim();
  if (c.includes("D")) return "D";
  if (c.includes("?")) return "?";
  if (c.includes("A")) return "A";
  if (c.includes("R")) return "R";
  if (c.includes("C")) return "C";
  return "M";
}
function applyGitStatus(row) {
  if (!row || !row.dataset.path) return;
  const code = state.git[row.dataset.path];
  const cls = code ? "git-" + gitState(code) : null;
  row.classList.remove("git-added", "git-modified", "git-deleted", "git-renamed", "git-copied", "git-untracked");
  let badge = row.querySelector(".git-badge");
  if (!cls) {
    if (badge) badge.remove();
    return;
  }
  row.classList.add(cls);
  if (!badge) {
    badge = el("span", "git-badge", "");
    row.append(badge);
  }
  badge.textContent = gitBadge(code);
  badge.dataset.git = gitBadge(code);
  badge.title = "git " + code.trim();
}

async function refreshGitStatus() {
  try {
    const r = await callTool("git_status", {});
    state.git = r && r.files ? r.files : {};
  } catch {
    state.git = {};
  }
  document.querySelectorAll(".tree-row[data-path]").forEach(applyGitStatus);
}

// ------------------------------------------------------ tree context menu ----

function isDeletedPath(path) {
  const code = state.git[path];
  return !!code && code.includes("D");
}

function hideTreeMenu() {
  $("#treeMenu").hidden = true;
  document.querySelectorAll(".tree-row.menu-target").forEach((r) => r.classList.remove("menu-target"));
}

function bindTreeRowMenu(row) {
  row.addEventListener("contextmenu", (e) => openTreeMenu(e, row));
}

function openTreeMenu(ev, row) {
  ev.preventDefault();
  ev.stopPropagation();
  hideTabMenu();
  hideTreeMenu();
  const path = row.dataset.path;
  const deleted = isDeletedPath(path);
  const menu = $("#treeMenu");
  menu.innerHTML = "";
  const addItem = (label, disabled, run) => {
    const b = el("button", "tab-menu-item", label);
    b.type = "button";
    b.disabled = disabled;
    b.addEventListener("click", () => { hideTreeMenu(); run(); });
    menu.append(b);
  };
  addItem("打开", deleted, () => openDoc(path));
  addItem("添加到 AI 对话", deleted, () => addFileToChat(path));

  row.classList.add("menu-target");
  menu.hidden = false;
  // fixed positioning: clamp to the viewport so the menu never spills off-screen
  const left = Math.max(6, Math.min(ev.clientX, window.innerWidth - menu.offsetWidth - 6));
  const top = Math.max(6, Math.min(ev.clientY, window.innerHeight - menu.offsetHeight - 6));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

async function addFileToChat(path) {
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: buildAddFileMessage(path) }] });
    toast(`已把「${tabLabel(path)}」添加到 AI 对话`, 4000);
  } catch (e) {
    toast("发送失败：" + (e && e.message ? e.message : e) + "（宿主可能不支持 ui/message）");
  }
}

function appendDeletedRows(container, dirPath, existing) {
  const prefix = dirPath === "." ? "" : dirPath + "/";
  for (const [p, code] of Object.entries(state.git)) {
    if (!code.includes("D") || !p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    if (!rest || rest.includes("/") || existing.has(p)) continue;
    const { row } = buildTreeRow(p, rest, ".md");
    row.title = `${p} · 已删除（git）`;
    row.addEventListener("click", () => toast("该文件已被删除（git 状态）"));
    bindTreeRowMenu(row);
    applyGitStatus(row);
    container.append(row);
  }
}

function renderTreeLevel(container, dirPath, entries) {
  container.innerHTML = "";
  for (const e of entries) {
    const { row, chev } = buildTreeRow(e.path, e.name, e.type === "dir" ? "dir" : e.ext);
    if (e.type === "dir") {
      row.addEventListener("click", () => toggleDir(row, chev, e.path));
    } else {
      row.title = e.path + (e.size ? ` · ${fmtSize(e.size)}` : "");
      row.addEventListener("click", () => openDoc(e.path));
      bindTreeRowMenu(row);
      applyGitStatus(row);
    }
    container.append(row);
  }
  appendDeletedRows(container, dirPath, new Set(entries.map((e) => e.path)));
}

async function toggleDir(row, chev, dirPath) {
  const kids = row.nextElementSibling;
  if (kids && kids.classList.contains("tree-kids")) {
    const open = kids.style.display !== "none";
    kids.style.display = open ? "none" : "";
    row.classList.toggle("open", !open);
    return;
  }
  await loadDir(row, chev, dirPath);
}

async function loadDir(row, chev, dirPath) {
  chev.classList.add("loading");
  try {
    const res = await callTool("fs_list", { path: dirPath, depth: 1 });
    const box = el("div", "tree-kids");
    renderTreeLevel(box, dirPath, res.entries);
    row.after(box);
    row.classList.add("open");
  } catch (e) {
    toast("读取目录失败：" + e.message);
  } finally {
    chev.classList.remove("loading");
  }
}

function setWsRoot() {
  const root = state.root || "";
  const node = $("#wsRoot");
  // the repo name is what the reader recognises; the full path stays in the tooltip
  node.textContent = root.split(/[\\/]/).filter(Boolean).pop() || root || "…";
  node.title = root;
}

// Re-read the tree from disk, keeping expanded folders, the scroll position and
// the active row. Runs on sidebar tab switches and the manual refresh button;
// clearing the path filter also goes through here, passing the folders to restore.
let treeRefreshInflight = null;
function refreshTree(opts = {}) {
  const prev = treeRefreshInflight;
  // A plain refresh piggy-backs on the one in flight; a refresh carrying an
  // explicit expansion must wait for it and run on the rebuilt tree.
  if (prev && !opts.expandDirs) return prev;
  const run = runTreeRefresh(opts, prev).finally(() => {
    if (treeRefreshInflight === run) treeRefreshInflight = null;
  });
  treeRefreshInflight = run;
  return run;
}

async function runTreeRefresh(opts, prev) {
  if (prev) { try { await prev; } catch { /* the earlier run reports its own error */ } }
  if (!state.connected) return false;
  hideTreeMenu();
  const btn = $("#treeRefresh");
  btn.classList.add("spin");
  try {
    await refreshGitStatus();
    // While the files tab is hidden the tree has no layout, so a scrollTop
    // cannot be written back; park it and apply it when the tab is shown.
    const tree = $("#tree");
    const hidden = $("#filesPanel").hidden;
    const top = opts.scrollTop != null ? opts.scrollTop : hidden ? state.treeScroll : tree.scrollTop;
    const q = $("#filterInput").value.trim();
    if (q) {
      filterCache = null; // rescan, so new files become findable
      await onFilterInput(q);
    } else {
      const res = await callTool("fs_list", { path: ".", depth: 1 });
      state.root = res.root || state.root;
      // parents first so each child row exists by the time it is reached
      const openDirs = (opts.expandDirs || [...tree.querySelectorAll(".tree-row.dir.open")].map((r) => r.dataset.path))
        .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
      renderTreeLevel(tree, ".", res.entries);
      for (const dir of openDirs) {
        const row = tree.querySelector(`.tree-row.dir[data-path="${CSS.escape(dir)}"]`);
        // missing = deleted or renamed; already open = the user expanded it meanwhile
        if (!row || row.classList.contains("open")) continue;
        await loadDir(row, row.querySelector(".chev"), dir);
      }
    }
    if (hidden) state.treeScroll = top;
    else { tree.scrollTop = top || 0; state.treeScroll = null; }
    markActiveTreeRow(state.doc ? state.doc.path : null);
    setWsRoot();
    return true;
  } catch (e) {
    toast("刷新文件树失败：" + (e && e.message ? e.message : e));
    return false;
  } finally {
    btn.classList.remove("spin");
  }
}

let filterCache = null;
let beforeFilter = null; // { dirs, scrollTop } — the tree as it was before filtering began
async function onFilterInput(v) {
  const box = $("#tree");
  hideTreeMenu();
  $("#filterClear").hidden = !v;
  const q = v.trim().toLowerCase();
  if (!q) {
    filterCache = null;
    const back = beforeFilter;
    beforeFilter = null;
    // leaving filter mode: bring back what was expanded before the flat hit list replaced it
    if (back) await refreshTree({ expandDirs: back.dirs, scrollTop: back.scrollTop });
    else await initTree();
    return;
  }
  if (beforeFilter === null) {
    beforeFilter = {
      dirs: [...box.querySelectorAll(".tree-row.dir.open")].map((r) => r.dataset.path),
      scrollTop: box.scrollTop,
    };
  }
  if (!filterCache) {
    try { filterCache = flattenEntries((await callTool("fs_list", { path: ".", depth: 9 })).entries); }
    catch (e) { toast("扫描失败：" + e.message); return; }
  }
  const hits = filterCache.filter((e) => e.type === "file" && e.path.toLowerCase().includes(q)).slice(0, 300);
  const frag = document.createDocumentFragment();
  if (!hits.length) frag.append(el("div", "tree-empty", "无匹配文件"));
  for (const h of hits) {
    const { row } = buildTreeRow(h.path, h.path, h.ext);
    row.title = h.path;
    row.addEventListener("click", () => openDoc(h.path));
    bindTreeRowMenu(row);
    applyGitStatus(row);
    frag.append(row);
  }
  for (const [p, code] of Object.entries(state.git)) {
    if (!code.includes("D") || !p.toLowerCase().includes(q) || hits.some((h) => h.path === p)) continue;
    const { row } = buildTreeRow(p, p, ".md");
    row.title = `${p} · 已删除（git）`;
    row.addEventListener("click", () => toast("该文件已被删除（git 状态）"));
    bindTreeRowMenu(row);
    applyGitStatus(row);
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

function findTab(path) {
  return state.tabs.find((t) => t.path === path);
}

function tabLabel(path) {
  const base = path.includes("/") ? path.slice(path.lastIndexOf("/") + 1) : path;
  const sameName = state.tabs.filter((t) => (t.path.includes("/") ? t.path.slice(t.path.lastIndexOf("/") + 1) : t.path) === base).length;
  return sameName > 1 ? path : base;
}

// ---------------------------------------------------------- tab persistence --

const TABS_KEY = "lesson-copilot:tabs";
let saveTabsTimer = null;
function scheduleSaveTabs() {
  clearTimeout(saveTabsTimer);
  saveTabsTimer = setTimeout(saveTabs, 250);
}
function saveTabs() {
  clearTimeout(saveTabsTimer);
  saveTabsTimer = null;
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify({
      active: state.doc ? state.doc.path : null,
      tabs: state.tabs.map((t) => ({
        path: t.path,
        scrollTop: Math.max(0, Math.round(t.scrollTop || 0)),
        anchor: t.anchor || null,
      })),
    }));
  } catch { /* storage full or unavailable: keep in memory */ }
}
function restoreTabs() {
  try {
    const raw = localStorage.getItem(TABS_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.tabs)) return null;
    const seen = new Set();
    state.tabs = data.tabs
      .filter((t) => t && typeof t.path === "string" && !seen.has(t.path) && seen.add(t.path))
      .slice(0, 50)
      .map((t) => ({
        path: t.path,
        scrollTop: Math.max(0, Number(t.scrollTop) || 0),
        anchor: t.anchor && Number.isInteger(t.anchor.anchorIdx) ? t.anchor : null,
      }));
    return typeof data.active === "string" ? data.active : null;
  } catch {
    return null;
  }
}

// A numeric scrollTop drifts when KaTeX fonts, images or Mermaid change the
// layout after restore; remember the nearest heading above the viewport too.
function computeScrollAnchor() {
  const view = $("#docView");
  const viewTop = view.getBoundingClientRect().top;
  let idx = -1;
  let offset = 0;
  state.headings.forEach((h, i) => {
    const top = h.el.getBoundingClientRect().top;
    if (top <= viewTop + 12) { idx = i; offset = top - viewTop; }
  });
  return { anchorIdx: idx, anchorOffset: Math.round(offset) };
}

function applyRestoreScroll(r) {
  if (!state.doc || !r || state.doc.path !== r.path) return;
  const view = $("#docView");
  const a = r.anchor;
  if (a && a.anchorIdx >= 0 && state.headings[a.anchorIdx]) {
    const h = state.headings[a.anchorIdx].el;
    // scrollIntoView lands on the heading even while fonts/images still change
    // the document height; later re-applies keep it pinned after reflows.
    h.scrollIntoView({ block: "start" });
    view.scrollTop = Math.max(0, view.scrollTop - a.anchorOffset);
  } else {
    view.scrollTop = r.scrollTop || 0;
  }
  r.ignoreScroll = false;
}

function cancelScrollRestore() {
  const r = state.scrollRestore;
  if (!r) return;
  clearTimeout(r.timer);
  state.scrollRestore = null;
  const tab = state.doc ? findTab(state.doc.path) : null;
  if (tab) {
    tab.scrollTop = $("#docView").scrollTop;
    tab.anchor = computeScrollAnchor();
    scheduleSaveTabs();
  }
}

async function openDoc(relPath, opts = {}) {
  const prev = state.doc ? findTab(state.doc.path) : null;
  if (prev) {
    if (state.scrollRestore && state.scrollRestore.path === state.doc.path) {
      prev.scrollTop = state.scrollRestore.scrollTop;
      prev.anchor = state.scrollRestore.anchor;
    } else {
      prev.scrollTop = $("#docView").scrollTop;
      prev.anchor = computeScrollAnchor();
    }
  }
  let tab = findTab(relPath);
  const added = !tab;
  if (!tab) {
    tab = { path: relPath, scrollTop: 0, anchor: null };
    state.tabs.push(tab);
    renderTabs();
  }

  let res;
  try {
    res = await callTool("fs_read", { path: relPath });
  } catch (e) {
    toast("打开失败：" + e.message);
    if (added) {
      state.tabs = state.tabs.filter((t) => t !== tab);
      renderTabs();
      saveTabs();
    }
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

  setDocPath(relPath);
  $("#docMeta").textContent = "";
  markActiveTreeRow(relPath);
  hidePopup();
  hideAsk();
  renderTabs();

  if (kind === "md") renderDoc(state.doc.text);
  else if (kind === "image") await renderImageDoc(relPath, res.mime);
  else if (kind === "text") renderTextDoc(state.doc.text);
  else renderBinaryDoc(relPath, res);
  if (kind !== "md") resetToc();

  if (state.scrollRestore) clearTimeout(state.scrollRestore.timer);
  const restore = {
    path: relPath,
    anchor: tab.anchor,
    scrollTop: tab.scrollTop,
    ignoreScroll: true,
    timer: setTimeout(() => { state.scrollRestore = null; }, 8000),
  };
  state.scrollRestore = restore;
  const kick = () => { if (state.scrollRestore === restore) applyRestoreScroll(restore); };
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(kick).catch(kick);
    setTimeout(kick, 1200);
  } else {
    kick();
  }
  for (const ms of [500, 1500, 3000, 5000]) setTimeout(kick, ms);
  saveTabs();
}

function markActiveTreeRow(path) {
  document.querySelectorAll(".tree-row.active").forEach((n) => n.classList.remove("active"));
  if (!path) return;
  const row = document.querySelector(`.tree-row[data-path="${CSS.escape(path)}"]`);
  if (row) row.classList.add("active");
}

// header path as a breadcrumb: dim folder part + bold file name
function setDocPath(relPath) {
  const i = relPath.lastIndexOf("/");
  $("#crumbDir").textContent = i >= 0 ? relPath.slice(0, i + 1) : "";
  $("#crumbName").textContent = relPath ? relPath.slice(i + 1) : "打开左侧文件开始共读";
}

// ------------------------------------------------------------ doc tabs -------

function renderTabs() {
  const bar = $("#docTabs");
  bar.innerHTML = "";
  state.tabs.forEach((t) => {
    const active = !!state.doc && state.doc.path === t.path;
    const tab = el("div", "doc-tab" + (active ? " active" : ""));
    tab.dataset.path = t.path;
    tab.title = t.path;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    const tabIcon = el("span", "doc-tab-icon");
    tabIcon.append(fileIcon({ path: t.path }));
    tab.append(tabIcon, el("span", "doc-tab-name", tabLabel(t.path)));
    const close = el("button", "doc-tab-close");
    close.type = "button";
    close.title = "关闭";
    close.setAttribute("aria-label", "关闭 " + tabLabel(t.path));
    close.append(icon("close", 12));
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      closeTabs([t.path]);
    });
    tab.append(close);
    tab.addEventListener("click", () => {
      if (!state.doc || state.doc.path !== t.path) openDoc(t.path);
    });
    tab.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      if (!state.doc || state.doc.path !== t.path) openDoc(t.path);
    });
    tab.addEventListener("contextmenu", (e) => openTabMenu(e, t.path));
    bar.append(tab);
  });
}

function clearDoc() {
  revokeObjectUrls();
  closeLightbox();
  state.doc = null;
  state.lastSelection = null;
  clearHighlights();
  hidePopup();
  hideAsk();
  hideTabMenu();
  $("#docView").innerHTML = "";
  setDocPath("");
  $("#docMeta").textContent = "";
  markActiveTreeRow(null);
  resetToc();
  localStorage.removeItem("lesson-copilot:last");
  localStorage.removeItem(TABS_KEY);
  renderTabs();
}

async function closeTabs(paths) {
  const set = new Set(paths);
  if (!set.size) return;
  const activePath = state.doc ? state.doc.path : null;
  const activeTab = activePath ? findTab(activePath) : null;
  if (activeTab) {
    if (state.scrollRestore && state.scrollRestore.path === activePath) {
      activeTab.scrollTop = state.scrollRestore.scrollTop;
      activeTab.anchor = state.scrollRestore.anchor;
    } else {
      activeTab.scrollTop = $("#docView").scrollTop;
      activeTab.anchor = computeScrollAnchor();
    }
  }
  const activeIdx = state.tabs.findIndex((t) => t.path === activePath);
  const closingActive = !!activePath && set.has(activePath);
  state.tabs = state.tabs.filter((t) => !set.has(t.path));
  hideTabMenu();
  saveTabs();
  if (!closingActive) {
    renderTabs();
    return;
  }
  const next = state.tabs[Math.min(Math.max(activeIdx, 0), state.tabs.length - 1)];
  state.doc = null;
  if (!next) {
    clearDoc();
    return;
  }
  await openDoc(next.path);
  if (!state.doc) clearDoc();
}

function hideTabMenu() {
  $("#tabMenu").hidden = true;
}

function openTabMenu(ev, path) {
  ev.preventDefault();
  ev.stopPropagation();
  const menu = $("#tabMenu");
  const idx = state.tabs.findIndex((t) => t.path === path);
  menu.innerHTML = "";
  const addItem = (label, disabled, run) => {
    const b = el("button", "tab-menu-item", label);
    b.type = "button";
    b.disabled = disabled;
    b.addEventListener("click", () => { hideTabMenu(); run(); });
    menu.append(b);
  };
  addItem("全部关闭", !state.tabs.length, () => closeTabs(state.tabs.map((t) => t.path)));
  addItem("关闭其他", state.tabs.length <= 1,
    () => closeTabs(state.tabs.filter((t) => t.path !== path).map((t) => t.path)));
  addItem("关闭右侧", idx < 0 || idx >= state.tabs.length - 1,
    () => closeTabs(state.tabs.slice(idx + 1).map((t) => t.path)));
  addItem("关闭左侧", idx <= 0,
    () => closeTabs(state.tabs.slice(0, Math.max(idx, 0)).map((t) => t.path)));

  menu.hidden = false;
  const main = $("#main").getBoundingClientRect();
  const left = Math.max(6, Math.min(ev.clientX - main.left, main.width - menu.offsetWidth - 6));
  const top = Math.max(6, Math.min(ev.clientY - main.top, main.height - menu.offsetHeight - 6));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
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
  const ic = el("div", "binary-icon");
  ic.append(icon("box", 26));
  box.append(
    ic,
    el("div", "", "暂不预览此格式"),
    el("div", "doc-caption", `${relPath} · ${res.mime || "unknown"} · ${fmtSize(res.size || 0)}`),
  );
  view.append(box);
}

// ------------------------------------------------------------ md rendering ----

function renderDoc(text, opts = {}) {
  state.renderSeq += 1;
  closeLightbox();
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
  renderToc();
  wrapTables(article);
  decorateCode(article);
  interceptLinks(article);
  renderMath(article);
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

// ---------------------------------------------------------------- lightbox ----

function onImageClick(ev) {
  ev.preventDefault();
  ev.stopPropagation();
  const img = ev.currentTarget;
  if (!img.naturalWidth) { toast("图片还在加载…"); return; }
  const copy = document.createElement("img");
  copy.src = img.src;
  copy.alt = img.alt;
  openLightbox(copy, img.alt || "图片", img.naturalWidth);
}

function openLightbox(media, title, baseWidth) {
  $("#lbTitle").textContent = title || "预览";
  $("#lbMedia").innerHTML = "";
  media.draggable = false;
  media.setAttribute("draggable", "false");
  $("#lbMedia").append(media);
  $("#lightbox").hidden = false;
  state.lightbox = { zoom: 1, baseWidth: Math.max(160, baseWidth || 640) };
  applyLightboxZoom();
  $("#lbStage").scrollTop = 0;
  $("#lbStage").scrollLeft = 0;
}

function applyLightboxZoom() {
  const lb = state.lightbox;
  if (!lb) return;
  const stage = $("#lbStage");
  const fit = Math.min(lb.baseWidth, Math.max(160, stage.clientWidth - 36));
  const media = $("#lbMedia").firstElementChild;
  if (media) {
    media.style.width = `${Math.max(80, Math.round(fit * lb.zoom))}px`;
    media.style.maxWidth = "none";
    media.style.height = "auto";
  }
  $("#lbZoom").textContent = `${Math.round(lb.zoom * 100)}%`;
}

function zoomLightbox(factor) {
  const lb = state.lightbox;
  if (!lb) return;
  lb.zoom = Math.min(5, Math.max(0.25, lb.zoom * factor));
  applyLightboxZoom();
}

function closeLightbox() {
  $("#lightbox").hidden = true;
  $("#lbMedia").innerHTML = "";
  state.lightbox = null;
}

// ---------------------------------------------------------------- toc -------


function renderToc() {
  const list = $("#tocList");
  list.innerHTML = "";
  const items = state.headings;
  $("#tocCount").textContent = items.length ? String(items.length) : "";
  if (!items.length) {
    list.append(el("div", "toc-empty", "当前文件没有标题"));
    return;
  }
  const minLevel = Math.min(...items.map((h) => h.level));
  items.forEach((h, i) => {
    const b = el("button", "toc-item toc-h" + h.level, h.text || "(无标题)");
    b.type = "button";
    b.title = h.text;
    // depth is a CSS variable so the indent and the hover/active box stay in sync
    b.style.setProperty("--lvl", String(Math.max(0, h.level - minLevel)));
    b.dataset.idx = String(i);
    b.addEventListener("click", () => {
      scrollToEl(h.el);
      h.el.classList.add("lc-flash");
      setTimeout(() => h.el.classList.remove("lc-flash"), 2500);
      setActiveToc(i);
      revealTocItem(i);
    });
    list.append(b);
  });
  state.tocActive = -1;
  updateTocActive();
}

function setActiveToc(idx) {
  if (state.tocActive === idx) return;
  state.tocActive = idx;
  $("#tocList").querySelectorAll(".toc-item")
    .forEach((n) => n.classList.toggle("active", n.dataset.idx === String(idx)));
  revealTocItem(idx);
}

// keep the active entry visible inside the outline; scrolls the outline itself
// only, never the page
function revealTocItem(idx) {
  const list = $("#tocList");
  if ($("#tocPanel").hidden || !list.clientHeight || idx < 0) return;
  const item = list.querySelector(`.toc-item[data-idx="${idx}"]`);
  if (!item) return;
  const lr = list.getBoundingClientRect();
  const ir = item.getBoundingClientRect();
  if (ir.top < lr.top + 8) list.scrollTop -= lr.top + 8 - ir.top;
  else if (ir.bottom > lr.bottom - 8) list.scrollTop += ir.bottom - (lr.bottom - 8);
}

function updateTocActive() {
  if (!$("#tocList").children.length || !state.headings.length) return;
  const viewTop = $("#docView").getBoundingClientRect().top + 12;
  let cur = 0;
  state.headings.forEach((h, i) => {
    if (h.el.getBoundingClientRect().top <= viewTop) cur = i;
  });
  setActiveToc(cur);
}

function resetToc() {
  state.headings = [];
  state.tocActive = -1;
  $("#tocList").innerHTML = "";
  $("#tocCount").textContent = "";
  $("#tocList").append(el("div", "toc-empty", "当前文件没有标题"));
}

// ---------------------------------------------------------------- math -------

// $$...$$ is display math; $...$ is inline math (no space right after the
// opening dollar / before the closing one, so "$60 and $70" stays plain text).
const MATH_RE = /\$\$([\s\S]+?)\$\$|(?<!\\)\$(?!\s)([^$\n]*?)(?<!\s)\$(?!\d)/g;

function renderMath(root) {
  if (!root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.includes("$")) return NodeFilter.FILTER_REJECT;
      const p = node.parentElement;
      if (!p || p.closest("code, pre, script, style, .katex")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);

  for (const node of nodes) {
    if (!node.isConnected) continue;
    const text = node.nodeValue;
    const parent = node.parentElement;
    if (parent && parent.children.length === 0 && /^\s*\$\$[\s\S]+\$\$\s*$/.test(text)) {
      const div = el("div", "math-block");
      try {
        div.innerHTML = katex.renderToString(text.trim().slice(2, -2).trim(), {
          displayMode: true, throwOnError: false, strict: false,
        });
      } catch { div.textContent = text; }
      parent.replaceWith(div);
      continue;
    }

    const frag = document.createDocumentFragment();
    let last = 0;
    let matched = false;
    MATH_RE.lastIndex = 0;
    let m;
    while ((m = MATH_RE.exec(text))) {
      matched = true;
      if (m.index > last) frag.append(text.slice(last, m.index));
      const tex = (m[1] != null ? m[1] : m[2]).trim();
      const span = el("span", "math-inline");
      try {
        span.innerHTML = katex.renderToString(tex, {
          displayMode: m[1] != null, throwOnError: false, strict: false,
        });
      } catch { span.textContent = m[0]; }
      frag.append(span);
      last = m.index + m[0].length;
    }
    if (!matched) continue;
    if (last < text.length) frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

function wrapTables(article) {
  for (const t of article.querySelectorAll("table")) {
    if (t.parentElement?.classList.contains("table-wrap")) continue;
    const w = el("div", "table-wrap");
    t.replaceWith(w);
    w.append(t);
  }
}

// Give every fenced code block a header with its language and a copy button.
// Mermaid sources are skipped: they get replaced by figures right afterwards.
const LANG_RE = /language-([\w+#.-]+)/;
function decorateCode(root) {
  for (const pre of root.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    if ((code && code.classList.contains("language-mermaid")) || pre.closest(".code-block")) continue;
    const lang = (code && code.className.match(LANG_RE) || [])[1];
    const box = el("div", "code-block");
    const head = el("div", "code-head");
    head.append(el("span", "code-lang", (lang || "text").toUpperCase()));
    const copy = el("button", "code-copy");
    copy.type = "button";
    copy.title = "复制";
    copy.setAttribute("aria-label", "复制代码");
    copy.append(icon("copy", 13), el("span", "code-copy-text", "复制"));
    copy.addEventListener("click", () => copyText((code || pre).textContent || "", copy));
    head.append(copy);
    pre.replaceWith(box);
    box.append(head, pre);
  }
}

async function copyText(text, btn) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch { /* fall back below */ }
  if (!ok) {
    // sandboxed webviews often withhold the async clipboard API
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;opacity:0";
    document.body.append(ta);
    ta.select();
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
  }
  btn.replaceChildren(icon(ok ? "check" : "close", 13), el("span", "code-copy-text", ok ? "已复制" : "复制失败"));
  btn.classList.toggle("done", ok);
  setTimeout(() => {
    btn.replaceChildren(icon("copy", 13), el("span", "code-copy-text", "复制"));
    btn.classList.remove("done");
  }, 1600);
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

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function markMermaidError(node) {
  const fig = node.parentElement;
  if (!fig) return;
  fig.classList.add("mermaid-error");
  fig.textContent = "⚠ Mermaid 渲染失败，源码如下";
  const pre = el("pre", "mermaid-src");
  pre.textContent = node.textContent;
  fig.append(pre);
}

async function processMermaid(article) {
  const blocks = [...article.querySelectorAll("pre > code.language-mermaid")];
  if (!blocks.length) return;
  const token = state.renderSeq;
  const nodes = [];
  for (const code of blocks) {
    const src = code.textContent;
    const holder = el("figure", "mermaid-fig");
    const div = el("div");
    div.id = "mmd" + ++state.mermaidId;
    div.textContent = src;
    holder.append(div);
    const zoom = el("button", "mermaid-zoom");
    zoom.type = "button";
    zoom.title = "放大查看";
    zoom.setAttribute("aria-label", "放大查看");
    zoom.append(icon("zoom"));
    zoom.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const svg = holder.querySelector("svg");
      if (!svg) { toast("图还在渲染，稍等…"); return; }
      const copy = svg.cloneNode(true);
      const idx = [...document.querySelectorAll("figure.mermaid-fig")].indexOf(holder) + 1;
      openLightbox(copy, `Mermaid 图 ${idx}`, svg.getBoundingClientRect().width || 640);
    });
    holder.append(zoom);
    code.parentElement.replaceWith(holder);
    nodes.push(div);
  }
  // mermaid.run is global mutable state; overlapping runs (fast tab switches)
  // can wedge each other, so renders are serialized and stale ones skipped.
  state.mermaidChain = state.mermaidChain
    .then(() => renderMermaidNodes(nodes, token))
    .catch((e) => console.warn("[lesson-copilot] mermaid queue failed", e));
}

async function renderMermaidNodes(nodes, token) {
  if (token !== state.renderSeq) return;
  try {
    const mermaid = await ensureMermaid();
    if (token !== state.renderSeq) return;
    mermaid.initialize({
      startOnLoad: false,
      theme: state.theme === "dark" ? "dark" : "default",
      securityLevel: "strict",
      fontFamily: "system-ui, -apple-system, sans-serif",
    });
    const live = nodes.filter((n) => n.isConnected && !n.querySelector("svg"));
    if (!live.length) return;
    await withTimeout(mermaid.run({ nodes: live }), 15000, "mermaid 渲染超时");
  } catch (e) {
    console.warn("[lesson-copilot] mermaid render failed", e);
    for (const n of nodes) {
      if (n.isConnected && !n.querySelector("svg")) markMermaidError(n);
    }
  }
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
      img.classList.add("zoomable");
      img.title = "点击放大";
      img.addEventListener("click", onImageClick);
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
      refreshGitStatus();
    }
  } catch { /* ignore */ }
  reloading = false;
}

// ------------------------------------------------------- selection popup ------

let popupTimer = null;
function isPopupInteracting() {
  const pop = $("#popup");
  const active = document.activeElement;
  return pop.classList.contains("show") && !!active && (active === pop || pop.contains(active));
}
function onSelectionChange() {
  clearTimeout(popupTimer);
  popupTimer = setTimeout(() => {
    // Focusing the question input collapses the document selection; that must
    // not close the popup the user is typing into.
    if (isPopupInteracting()) return;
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
  // Keep the text selection alive while clicking popup chrome; the question
  // input is excluded so it can still receive focus.
  pop.addEventListener("mousedown", (e) => {
    if (e.target.closest("input, textarea")) return;
    e.preventDefault();
  });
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
  renderMath($("#askA"));
  decorateCode($("#askA"));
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

function scrollToEl(node) {
  // scrollIntoView({behavior:"smooth"}) is a no-op in some embedded webviews;
  // set scrollTop directly so heading jumps always land.
  const view = $("#docView");
  const delta = node.getBoundingClientRect().top - view.getBoundingClientRect().top;
  view.scrollTop = Math.max(0, view.scrollTop + delta - 8);
}

function scrollToHeading(text) {
  const want = text.trim();
  const h = state.headings.find((x) => x.text === want)
    || state.headings.find((x) => x.text.includes(want) || want.includes(x.text));
  if (!h) return false;
  scrollToEl(h.el);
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
  if (e.key === "Escape") { hidePopup(); hideAsk(); hideTabMenu(); hideTreeMenu(); closeLightbox(); }
});
$("#refreshBtn").addEventListener("click", async () => {
  if (state.doc) { await openDoc(state.doc.path, { silent: true }); toast("已刷新"); }
  refreshGitStatus();
});
$("#docView").addEventListener("scroll", () => {
  updateTocActive();
  if (state.scrollRestore && state.scrollRestore.ignoreScroll) return; // transient pre-restore layout
  const tab = state.doc ? findTab(state.doc.path) : null;
  if (tab) {
    tab.scrollTop = $("#docView").scrollTop;
    tab.anchor = computeScrollAnchor();
    scheduleSaveTabs();
  }
}, { passive: true });
$("#docView").addEventListener("wheel", cancelScrollRestore, { passive: true });
$("#docView").addEventListener("touchmove", cancelScrollRestore, { passive: true });
$("#docView").addEventListener("pointerdown", cancelScrollRestore, { passive: true });
document.addEventListener("keydown", (e) => {
  if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) cancelScrollRestore();
});
window.addEventListener("pagehide", saveTabs);
document.addEventListener("visibilitychange", () => { if (document.hidden) saveTabs(); });
$("#tabMenu").addEventListener("contextmenu", (e) => e.preventDefault());
$("#treeMenu").addEventListener("contextmenu", (e) => e.preventDefault());
$("#tree").addEventListener("scroll", hideTreeMenu, { passive: true });
document.addEventListener("pointerdown", (e) => {
  if (!$("#tabMenu").hidden && !e.target.closest("#tabMenu")) hideTabMenu();
  if (!$("#treeMenu").hidden && !e.target.closest("#treeMenu")) hideTreeMenu();
});

// ------------------------------------------------------------- lightbox -----

$("#lbClose").addEventListener("click", closeLightbox);
$("#lbIn").addEventListener("click", () => zoomLightbox(1.25));
$("#lbOut").addEventListener("click", () => zoomLightbox(1 / 1.25));
$("#lbFit").addEventListener("click", () => {
  if (!state.lightbox) return;
  state.lightbox.zoom = 1;
  applyLightboxZoom();
  $("#lbStage").scrollTo(0, 0);
});
$("#lightbox").addEventListener("click", (e) => {
  if (Date.now() - lbDragEndedAt < 300) return; // ignore the click that ends a pan
  if (e.target === e.currentTarget || e.target.classList.contains("lb-backdrop")) closeLightbox();
});
$("#lbStage").addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  zoomLightbox(e.deltaY < 0 ? 1.1 : 1 / 1.1);
}, { passive: false });

// drag anywhere on the stage to pan the zoomed image
const lbStage = $("#lbStage");
let lbDrag = null;
let lbDragMoved = false;
let lbDragEndedAt = 0;
function onLbPointerMove(e) {
  if (!lbDrag || e.pointerId !== lbDrag.id) return;
  if (Math.abs(e.clientX - lbDrag.x) + Math.abs(e.clientY - lbDrag.y) > 3) lbDragMoved = true;
  lbStage.scrollLeft = lbDrag.left - (e.clientX - lbDrag.x);
  lbStage.scrollTop = lbDrag.top - (e.clientY - lbDrag.y);
}
function endLbDrag(e) {
  if (!lbDrag || (e && e.pointerId !== lbDrag.id)) return;
  lbDrag = null;
  if (lbDragMoved) lbDragEndedAt = Date.now();
  lbDragMoved = false;
  lbStage.classList.remove("dragging");
  window.removeEventListener("pointermove", onLbPointerMove);
  window.removeEventListener("pointerup", endLbDrag);
  window.removeEventListener("pointercancel", endLbDrag);
}
lbStage.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target.closest("button")) return;
  lbDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: lbStage.scrollLeft, top: lbStage.scrollTop };
  lbStage.classList.add("dragging");
  window.removeEventListener("pointermove", onLbPointerMove);
  window.removeEventListener("pointerup", endLbDrag);
  window.removeEventListener("pointercancel", endLbDrag);
  window.addEventListener("pointermove", onLbPointerMove);
  window.addEventListener("pointerup", endLbDrag);
  window.addEventListener("pointercancel", endLbDrag);
  e.preventDefault();
});
lbStage.addEventListener("dragstart", (e) => e.preventDefault());
window.addEventListener("resize", () => {
  if (!$("#lightbox").hidden) applyLightboxZoom();
});

// ------------------------------------------------------------- side tabs -----

const SIDE_TABS = { files: ["#filesTab", "#filesPanel"], toc: ["#tocTab", "#tocPanel"] };
function switchSideTab(name) {
  for (const [key, [btnSel, panelSel]] of Object.entries(SIDE_TABS)) {
    const on = key === name;
    $(btnSel).classList.toggle("active", on);
    $(btnSel).setAttribute("aria-selected", String(on));
    $(panelSel).hidden = !on;
  }
  if (name === "toc") { updateTocActive(); revealTocItem(state.tocActive); }
  if (name === "files" && state.treeScroll != null) {
    // the tree was refreshed while hidden: put its scroll position back first,
    // so the refresh below snapshots the right value
    $("#tree").scrollTop = state.treeScroll;
  }
  // the tree is what goes stale (new / renamed / deleted files, git colours),
  // so every switch re-reads it instead of making the user refresh by hand
  refreshTree();
}
for (const [name, [btnSel]] of Object.entries(SIDE_TABS)) {
  $(btnSel).addEventListener("click", () => switchSideTab(name));
}
$("#treeRefresh").addEventListener("click", async () => {
  if (await refreshTree()) toast("文件树已刷新", 2000);
});

// ------------------------------------------------------------- splitter ------

const SIDEBAR_MIN = 160;
const SIDEBAR_DEFAULT = 232;
function clampSidebarWidth(w) {
  const max = Math.max(SIDEBAR_MIN, Math.min(560, window.innerWidth - 260));
  return Math.round(Math.min(max, Math.max(SIDEBAR_MIN, w)));
}
// The width the user chose is kept apart from the width actually applied: a
// narrow viewport clamps the applied width, and it must bounce back when the
// viewport widens again instead of staying stuck at the minimum.
let sidebarWant = SIDEBAR_DEFAULT;
function setSidebarWidth(w, persist) {
  if (!(w > 0)) w = SIDEBAR_DEFAULT;
  sidebarWant = w;
  const px = clampSidebarWidth(w);
  $("#sidebar").style.width = px + "px";
  if (persist) localStorage.setItem("lesson-copilot:sidebarWidth", String(w));
  return px;
}
function nudgeSidebarWidth(delta) {
  setSidebarWidth(clampSidebarWidth(sidebarWant + delta), true);
}
setSidebarWidth(Number(localStorage.getItem("lesson-copilot:sidebarWidth")) || SIDEBAR_DEFAULT);

const splitter = $("#splitter");
let sidebarDrag = null;
splitter.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || document.body.classList.contains("sidebar-collapsed")) return;
  sidebarDrag = { x: e.clientX, width: $("#sidebar").getBoundingClientRect().width };
  splitter.classList.add("dragging");
  document.body.classList.add("resizing");
  window.addEventListener("pointermove", onSidebarDrag);
  window.addEventListener("pointerup", endSidebarDrag, { once: true });
  window.addEventListener("pointercancel", endSidebarDrag, { once: true });
  try { splitter.setPointerCapture(e.pointerId); } catch {}
  e.preventDefault();
});
function onSidebarDrag(e) {
  if (!sidebarDrag) return;
  setSidebarWidth(sidebarDrag.width + (e.clientX - sidebarDrag.x));
}
function endSidebarDrag() {
  if (!sidebarDrag) return;
  sidebarDrag = null;
  splitter.classList.remove("dragging");
  document.body.classList.remove("resizing");
  window.removeEventListener("pointermove", onSidebarDrag);
  window.removeEventListener("pointerup", endSidebarDrag);
  window.removeEventListener("pointercancel", endSidebarDrag);
  // persist what is actually on screen, so a later wider viewport does not jump
  setSidebarWidth(clampSidebarWidth(sidebarWant), true);
}
splitter.addEventListener("dblclick", () => setSidebarWidth(SIDEBAR_DEFAULT, true));
splitter.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  e.preventDefault();
  nudgeSidebarWidth(e.key === "ArrowLeft" ? -16 : 16);
});
window.addEventListener("resize", () => {
  if (document.body.classList.contains("sidebar-collapsed")) return;
  $("#sidebar").style.width = clampSidebarWidth(sidebarWant) + "px";
});
$("#filterInput").addEventListener("input", (e) => onFilterInput(e.target.value));
$("#filterClear").addEventListener("click", () => {
  const inp = $("#filterInput");
  inp.value = "";
  onFilterInput("");
  inp.focus();
});
$("#askClose").addEventListener("click", hideAsk);
$("#sidebarToggle").addEventListener("click", () => document.body.classList.toggle("sidebar-collapsed"));

buildPopup();
boot();
