# lesson-copilot

ZCode 插件：**Lesson 共读优化面板**。在 ZCode 侧栏浏览仓库文件、增强阅读 Markdown（Mermaid 图、相对路径图片），选中文本弹出浮窗，一键把优化动作发给 Agent，或自定义问答。

## 功能

- **文件浏览**：左栏工作区文件树（目录优先、md 优先、中文排序），路径过滤搜索，点击打开；
- **Markdown 增强**：Mermaid 渲染为矢量图、图片（含相对路径）经 MCP 资源加载、表格横滚、引用块/任务列表/代码块样式、深浅色主题跟随宿主；
- **其他类型基础预览**：文本/代码原样显示，图片直接查看，二进制给出类型与大小；
- **选区浮窗**（核心）：选中一段文本弹出——
  - 8 个优化动作（提炼自本仓库 course-writing skill）：🗣讲人话、📎展开论据、🎯展开论点、🧪补个例子、📋落列表、🔤术语补课、🔍查引用、🩺论文腔体检——每个动作生成自包含指令经 `ui/message` 发进当前会话，Agent 改完文件后面板**自动刷新**（2s 轮询 mtime）；
  - 自定义提问：**问 Agent**（进会话，带文件/小节/选区上下文）或 **⚡快答**（`sampling/createMessage`，面板内直接显示答案）；
- **Agent 反向控制**：面板暴露 `get_view`（用户在看什么）与 `show_in_viewer`（打开并高亮）工具，配合 `skills/lesson-copilot/SKILL.md` 形成"读者圈选 → Agent 改文 → 高亮回指"闭环。

## 架构

```
.zcode-plugin/plugin.json     manifest：mcpServers + ui.surfaces
dist/server.mjs              MCP stdio server（esbuild 打包）
  ├─ ui://lesson-copilot/panel.html        面板资源
  ├─ ui://lesson-copilot/file/{+path}      工作区文件资源（图片等）
  └─ 工具：fs_list / fs_read / fs_stat
dist/ui/panel.html           面板（单文件，内联 mermaid/marked/DOMPurify）
src/                         源码（server.js + panel/）
skills/lesson-copilot/       Agent 侧操作 skill
scripts/build.mjs            构建
scripts/smoke-test.mjs       server 无头冒烟测试（node scripts/smoke-test.mjs）
scripts/harness.mjs/.html    浏览器端到端宿主模拟器（node scripts/harness.mjs → http://127.0.0.1:4173）
```

面板基于 [MCP Apps SDK](https://www.npmjs.com/package/@modelcontextprotocol/ext-apps)（`@modelcontextprotocol/ext-apps`），与官方 pdf/excalidraw 插件同款协议。

## 开发

```bash
npm install
npm run build         # dist/server.mjs + dist/ui/panel.html
npm run --prefix . smoke-test 2>/dev/null || node scripts/smoke-test.mjs
node scripts/harness.mjs       # 浏览器端到端验证
```

## 版本

- 0.1.0 首版。
- 0.1.1 修复桌面 App 下 MCP server 无法启动：改用 ZCode Helper + `__zcode-plugin-host` 运行时（同官方 pdf 插件），不依赖系统 PATH；server 导出 `main()`，以原始 `argv[2]` 区分直跑与包装器调用，消除双连接。
