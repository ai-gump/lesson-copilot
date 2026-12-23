# lesson-copilot

ZCode 插件：**Lesson 共读优化面板**。在 ZCode 侧栏浏览仓库文件、增强阅读 Markdown（Mermaid 图、相对路径图片），选中文本弹出浮窗，一键把优化动作发给 Agent，或自定义问答。

## 功能

- **界面视觉**：统一的配色、字号与间距（跟随宿主深浅色）；文件树用矢量图标、缩进参考线和彩色 Git 状态标签；顶栏路径显示为面包屑；正文按中文阅读习惯排版（标题均衡断行、1.8 倍行距、表格斑马纹）；
- **文件浏览**：左侧「文件 / 目录」两个子 Tab，文件树支持路径过滤搜索（清空搜索后恢复搜索前的展开状态）；切换这两个 Tab 时自动重新读取文件树与 Git 状态（保留已展开的目录、滚动位置和当前文件高亮），标签栏右侧另有手动刷新按钮；文件树与正文之间的分隔线可拖动调整宽度（160–560px，双击复位）；
- **Git 状态高亮**：文件树按状态着色——新增/未跟踪绿色与蓝色、修改黄色、删除红色、重命名紫色，并在行尾显示 A/M/D/?/R 标记；已删除文件仍保留在树中（红色删除线）；
- **右键添加到对话**：文件树里右键任意文件 →「添加到 AI 对话」，把该文件作为上下文发进当前会话（Agent 先读取、简述后等用户提问）；同一菜单还可「打开」；已删除文件两项置灰；
- **Markdown 增强**：Mermaid 渲染为矢量图、图片（含相对路径）经 MCP 资源加载、表格横滚、引用块/任务列表/代码块样式、深浅色主题跟随宿主；正文占满可用宽度，左右仅留窄边距；代码块带语言标签和一键复制；
- **公式渲染**：支持 `$...$` 行内公式和 `$$...$$` 独立公式（KaTeX），分数、求和、上下标按数学排版显示；
- **图片/图放大**：点击正文图片，或点 Mermaid 图右上角的放大按钮，在浮窗中查看；支持 +/−、适应窗口和 Ctrl+滚轮缩放，放大后可按住拖动上下左右查看；
- **文内目录**：左侧「目录」Tab 按当前文件标题生成可点大纲（按级别缩进），点击跳到对应小节，滚动时高亮当前小节；
- **多文件标签**：打开新文件不覆盖已有内容，而是新增正文标签页；标签右键支持全部关闭、关闭其他、关闭右侧、关闭左侧；
- **会话恢复**：打开的标签页、当前标签和每个标签的阅读进度保存在本地，离开再回到面板时自动恢复；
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
- 0.1.12 文件树右键菜单：「添加到 AI 对话」把文件作为上下文发进当前会话，另附「打开」；已删除文件置灰。
- 0.1.13 「添加到 AI 对话」的消息精简为标题 + 文件路径；Agent 的处理方式改由 `skills/lesson-copilot` 说明。
- 0.1.14 切换「文件 / 目录」Tab 时自动刷新文件树（保留展开目录、滚动位置、当前高亮）；标签栏新增手动刷新按钮；清空搜索后恢复搜索前的展开状态。
- 0.2.0 界面视觉重做：统一设计系统（配色 / 字号 / 间距，深浅色）；文件树换矢量图标、缩进参考线与彩色 Git 状态标签；顶栏面包屑路径；正文排版按中文阅读习惯调整；代码块加语言标签与复制按钮；修复侧栏在视口瞬时变窄后被卡在最小宽度的问题。
