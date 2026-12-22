# Zotero MD Translate

面向 **Zotero 7–10**（已在 Windows 版 Zotero 10.0.11 实测验证）的 PDF 全文翻译插件与 CLI / AI Agent 配套工具。  
在 Zotero 阅读器内一键将学术论文 PDF 解析并翻译为**单文件 Markdown（`.zh.md`）附件**，支持左右分屏对照阅读、公式渲染、原文与译文双向定位以及外部 AI Agent 互通。

---

## 核心功能

### 1. 阅读器内左右分屏对照
- **无感并排分屏**：在 PDF 阅读器标签页右侧打开译文面板，不重载左侧 PDF 阅读状态，也不挤占 Zotero 右侧条目信息栏；支持拖拽分隔条自由调节宽度。
- **离线公式与安全上下标渲染**：内置离线 **KaTeX**，支持行内 `$...$` 与块级 `$$...$$` 数学公式，安全白名单渲染 `<sup>` / `<sub>` 上下标（避免作者编号等显示为原始标签），同时支持表格、代码块、列表与明暗主题自动适配。
- **双格式右键复制**：在右侧译文区选中文本后右键，支持 **「复制文字格式」**（干净纯文本，公式与上下标自动转为可读 Unicode）与 **「复制 MD 格式」**（保留 Markdown 语法与 LaTeX 源码，避免渲染层重复字符与公式乱码）。
- **实用阅读工具**：面板内置标题**目录大纲**、译文**全文搜索**、**刷新**外部译文、一键用系统默认编辑器（如 Obsidian / Typora）打开 `.zh.md` 文件。

### 2. 原文与译文双向精准定位
- **划词自动跟随**：在左侧 PDF 中划选任意段落，右侧译文自动滚动并高亮对应译文块（可在面板顶部随时开关「自动跟随」）。
- **划词弹窗直达**：PDF 划词弹窗内集成「定位译文」按钮；即使当前未打开分屏，点击后也会自动展开分屏并定位。
- **段落级精准跳转与高亮**：点击右侧译文段落右上角 `P.x` 标签或目录大纲标题，采用四级定位策略（`norm1000` 坐标逆变换 → 目标页 PDF.js 文本层匹配 → 跨页检索 → 整页兜底），精准滚动到对应段落（支持放大后的双栏水平居中）并显示短暂的非侵入式高亮；单击正文不误触跳转。

### 3. 单文件 `.zh.md` 附件存储
- **原生随库同步**：译文以 `<原PDF名>.zh.md` 形式保存在当前文献条目下（独立 PDF 同样支持自动关联），天然跟随 Zotero / WebDAV 同步。
- **外部编辑完全干净**：段落锚点（`<!-- zt:bN -->`）和文末定位索引（`<!-- zt-meta:v1 ... -->`）全部隐藏在标准 HTML 注释中，在 Obsidian、Typora 等编辑器中打开无杂乱标记。

### 4. 双 PDF 解析引擎与本地缓存
- **MinerU 云端 API v4（推荐）**：支持 `vlm`（高精度视觉多模态）和 `pipeline`（标准高速）模型，精准还原双栏排版、复杂公式、表格与图表说明。Windows 下提供官方结果包下载失败时的直连兜底选项。
- **Zotero 内置 PDF.js（零 Key 兜底）**：无需配置 MinerU Token，直接在本地提取文本与段落坐标（支持双栏顺序重组），极端情况下自动回退至 Zotero 本地全文提取。
- **MinerU 本地解析缓存**：解析成功后自动在本机缓存完整原文与坐标。后续更换翻译模型、目标语言、提示词或内容筛选策略重译时可直接复用，跳过重复上传和解析，无需再次消耗 MinerU 额度。

### 5. 学术上下文翻译、主流厂商预设与智能筛选
- **17 个主流厂商预设与本地档案持久化**：内置国际主流（OpenAI、Gemini、Anthropic、OpenRouter、xAI、Groq）、国内主流（DeepSeek、通义千问、豆包方舟、智谱 GLM、Kimi、硅基流动、MiniMax）、本地服务（Ollama、LM Studio、vLLM / llama.cpp）及自定义预设；切换厂商时自动保存并恢复各厂商独立的 Base URL、API Key 与模型名称（仅存本机）。
- **思考强度兼容设置**：支持 `最小（默认）/ 低 / 中 / 高 / 自动`，按厂商/模型协议精确发送对应参数；非思考模型不附加思考字段，遇到 400/422 拒参自动降级并记忆。
- **SSE 流式保活与响应超时**：支持自定义空闲/首字超时（`15`–`1800` 秒，默认 `120` 秒），模型持续吐字或思考时自动续期；半途停滞超时自动挽救已完成译文并二分拆批续译。
- **跨学科上下文与自定义提示词**：翻译请求会自动附带文献题名、期刊/出版物名称及前文相邻段落译文，保持术语一致；支持在设置中填写全局**补充提示词**（如指定术语表或译法风格）。
- **智能内容与封面页过滤（默认开启）**：自动识别并跳过 **IOPscience、ResearchGate、JSTOR、Taylor & Francis、HAL** 等下载声明/推荐封面页（不翻译、不写入 `.zh.md`，正文页码严格零偏移），同时略去页眉、页脚与页码，原样保留作者、单位、参考文献、独立公式和代码块（均可在设置中独立开关）。
- **稳健的进度与容错机制**：提供「自动」与「小批量」两种分批模式，支持分批实时预览、输出截断自动拆批恢复、漏段补译、四步进度条、实时运行日志、随时取消任务与报错一键复制。

### 6. 分体下拉菜单、外部 AI Agent 协作与本地 HTTP 接口
- **阅读器工具栏分体式按钮 `[翻译图标 | ▾]`**：左半一键打开/关闭分屏，右半展开菜单支持「直接翻译 / 重译」「复制提示词给 Agent」「加载 / 刷新译文」「打开条目目录」「打开插件设置」。
- **零 Key 外部 Agent 协作闭环**：点击「复制提示词给 Agent」自动解析并导出干净的 `source.md`（承接封面页与内容筛选，仅保留极简锚点）与配套定位索引 `meta.json`，复制可定制的完整提示词（支持在设置中自定义模板）；Agent 写入 `.zh.md` 后，切回 Zotero 自动检测更新、补全段落定位索引、导入正式附件并刷新分屏。
- **本地 HTTP 接口与 CLI**：通过 Zotero 本地服务暴露 `http://127.0.0.1:23119/zmt/*` 接口（支持可选访问令牌），并配套提供 `zmt` 命令行工具。

---

## 安装方法

### 方式一：安装打包好的 `.xpi` 插件（推荐）
1. 从本仓库的 **Releases** 页面下载最新版的 `zotero-md-translate-<版本号>.xpi`。
2. 打开 Zotero，进入顶部菜单：**工具 → 插件**。
3. 点击右上角齿轮图标 → **从文件安装附加组件...**，选择下载的 `.xpi` 文件完成安装。

### 方式二：从源码自行构建
需要 Node.js（建议 v20+）与 `pnpm`：

```bash
pnpm install
pnpm run build
```

构建完成后，安装包生成在 `packages/zotero-plugin/dist/zotero-md-translate-<版本号>.xpi`，按上述步骤安装到 Zotero 即可。

---

## 快速配置

安装完成后，打开 Zotero **设置 → MD 译文**，完成以下两项即可开始使用：

1. **配置 PDF 解析引擎**
   - **推荐（MinerU）**：保持解析引擎为「MinerU 云端 API v4」，填入你的 **MinerU API Token**（模型版本默认 `vlm`）。
   - **零 Key 体验**：将解析引擎切换为「Zotero 内置 PDF.js」。
2. **配置翻译模型（OpenAI 兼容 API）**
   - 填写 **API Base URL**（如 `https://api.openai.com/v1`、`https://api.deepseek.com/v1` 等）、**API Key** 和 **模型名称**（如 `gpt-4o-mini`、`deepseek-chat`、`gemini-2.5-flash`）。
   - **目标语言**默认为简体中文（`zh-CN`），可按需修改。
3. **（可选）启用外部 CLI / AI Agent 通信**
   - 如需通过外部脚本或 AI Agent 调用本插件，需同时在 Zotero **设置 → 高级** 中勾选 **「允许此计算机上的其他应用程序与 Zotero 通信」**，并在插件设置中保持启用本地 HTTP 接口。

---

## 使用指南

### 1. 打开或生成译文
- **方式 A（阅读器内）**：打开任意 PDF 文献，点击阅读器顶部工具栏的**翻译图标**（悬停提示「打开/关闭 Markdown 译文分屏」）。
- **方式 B（文献列表）**：在 Zotero 主界面右键点击某条文献，选择 **「打开 / 生成 MD 译文（分屏）」**。

> 如果该文献已有 `.zh.md` 译文附件，会直接加载本地译文，不会重复调用模型；若尚无译文，则自动进入「准备 → 解析 PDF → 翻译段落 → 保存附件」流程并实时预览进度。

### 2. 分屏阅读与双向定位
- **划词对照**：在左侧 PDF 中拖动选中文字，右侧译文会自动高亮并滚动到对应段落；也可点击划词弹窗里的 **「定位译文」** 按钮手动定位。
- **跳回原页**：点击右侧译文任意段落旁的 `P.x` 按钮，左侧 PDF 会直接跳转至该页。
- **辅助操作**：使用译文面板顶部的 **「目录」**、**「搜索译文...」**、**「打开文件」**、**「日志」** 按钮管理阅读和排查进度；拖动左右分屏中间的分隔条即可调整宽度比例。

### 3. 重译与 MinerU 缓存操作

| 操作 | 行为说明 |
| --- | --- |
| 点击 PDF 工具栏**左侧翻译图标** | 关闭已打开的分屏；若未打开，则优先加载已有 `.zh.md` 附件（含外部 Agent 新写入的译文），没有时开始翻译。 |
| 点击工具栏**右侧下拉箭头 `▾`** | 展开菜单：直接翻译/重译、复制提示词给 Agent、加载/刷新译文、打开条目目录、打开插件设置。 |
| 点击面板 **「翻译 / 重译」** 或报错卡片 **「重试」** | 按当前设置重新翻译并覆盖 `.zh.md` 附件。使用 MinerU 且开启缓存时，自动复用本地解析缓存，跳过上传与解析。 |
| 按住 `Shift` 点击 **「翻译 / 重译」** / **「复制提示词给 Agent」** | 跳过 MinerU 本地缓存，强制重新提交 PDF 解析并在成功后更新缓存。 |
| 翻译中点击 **「取消」** | 立即中断当前解析或翻译任务。 |

> 重译会覆盖同名的 `.zh.md` 附件；如果你曾手动编辑过译文，重译前请先备份。

### 4. 常用设置说明

在 **设置 → MD 译文** 中可按需调整以下选项（顶部可勾选「显示已保存的 API 密钥」方便核对）：

| 设置分组 | 主要配置项与说明 |
| --- | --- |
| **PDF 解析设置** | 切换 MinerU / 内置 PDF.js；配置 MinerU 地址、Token、模型版本（`vlm` / `pipeline`）；Windows 下结果包下载策略（失败时询问直连 / 自动直连 / 仅用 Zotero 网络）；开关或一键清空 **MinerU 解析缓存**。 |
| **翻译模型设置** | 选择 17 项主流厂商预设（按厂商独立保存本地配置）；配置 Base URL、API Key、模型名称、思考强度（默认最小）、响应超时（15–1800 秒，默认 120 秒）与目标语言。 |
| **翻译内容与上下文** | 选择分批方式（自动/小批量）；填写可选的全局**补充提示词**；开关**内容筛选**与**自动过滤无用封面页**（默认均开启）。 |
| **外部 Agent 协作设置** | 可自定义 Agent 提示词模板（支持 `{{sourcePath}}`、`{{outputPath}}`、`{{targetLang}}` 等占位符），支持一键载入默认模板修改或恢复默认。 |
| **阅读与联动设置** | 开关划选自动定位；调整默认右侧面板宽度比例（默认 `0.46`，有效范围 `0.22`–`0.75`）。 |
| **本地 Agent HTTP 接口** | 开关 `http://127.0.0.1:23119/zmt/*` 接口，并可设置可选访问令牌（请求时通过 `Authorization: Bearer <token>` 或 `X-ZMT-Token` 传递）。 |

### 5. 进阶：CLI 与 AI Agent 工作流

构建完成后，可通过 `node packages/cli/dist/zmt.mjs` 与运行中的 Zotero 交互：

```bash
# 查看 Zotero 插件状态及当前打开的文献
node packages/cli/dist/zmt.mjs status

# 搜索文献库中带 PDF 的条目
node packages/cli/dist/zmt.mjs items "transformer"

# 提取 PDF 结构化段落块与坐标（norm1000）
node packages/cli/dist/zmt.mjs extract paper.pdf --out blocks.json

# 使用 MinerU + OpenAI 兼容模型翻译并推送回 Zotero 打开分屏
node packages/cli/dist/zmt.mjs translate paper.pdf --push --create-if-missing

# 附加文献上下文、自定义提示词或小批量模式
node packages/cli/dist/zmt.mjs translate paper.pdf --title "论文题名" --journal "期刊名称" --prompt "术语首次出现时保留英文原词。" --small-batches

# 将外部 AI Agent 翻译好的 blocks JSON 组装并推送回 Zotero
node packages/cli/dist/zmt.mjs assemble --blocks translated-blocks.json --pdf paper.pdf --push

# 直接导入已生成好的单文件 .zh.md 到指定条目
node packages/cli/dist/zmt.mjs import paper.zh.md --item-key ABCD1234
```

完整的单文件 Markdown 格式规范与 5 个本地 HTTP 接口详情（`GET /zmt/status`、`GET /zmt/items`、`GET/POST /zmt/extract`、`POST /zmt/translate`、`POST /zmt/import`）请参阅 [AGENT_PROTOCOL.md](./AGENT_PROTOCOL.md)。

---

## 隐私与本地数据说明

- **译文附件**：保存于当前 Zotero 文献条目下的 `<原PDF名>.zh.md`，随 Zotero / WebDAV 同步。
- **MinerU 解析缓存**：默认保存于本机 Zotero 配置目录的 `zmt-mineru-cache/` 文件夹，**不随 Zotero 文献库同步**，不包含 PDF 副本、API 密钥或结果下载地址，可在插件设置中关闭或一键清空（清空缓存不会影响 PDF 与已有译文附件）。
- **网络与上下文**：翻译请求仅发送待译内容与可用的题名/期刊名，不会发送你的个人笔记或标签。Windows 下的直连兜底仅针对 `https://cdn-mineru.openxlab.org.cn/pdf/` 官方结果 ZIP，保留 HTTPS 证书校验且不附带任何 API 密钥。

---

## 项目结构与开发

本项目采用 pnpm monorepo 管理：

- `packages/core`：PDF 解析器（MinerU / PDF.js 分块）、内容筛选与分批翻译、单文件 Markdown 编解码与段落对齐算法
- `packages/zotero-plugin`：Zotero 7–10 插件主体（阅读器分屏面板、Shadow DOM 渲染、本地缓存、设置面板与本地 HTTP 服务）
- `packages/cli`：面向命令行与外部 AI Agent 的 `zmt` 工具

常用开发命令（首次克隆后请先构建再执行类型检查与测试）：

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
```

主要构建产物：
- Zotero 插件：`packages/zotero-plugin/dist/zotero-md-translate-<版本号>.xpi`
- CLI 入口：`packages/cli/dist/zmt.mjs`

---

## 投喂一点 Token 🍬

写代码、调排版、熬夜和 Zotero 的各种兼容问题斗智斗勇，真的烧掉了好多好多 Token……钱包君已经快被啃得只剩渣渣啦 (｡•́︿•̀｡)

如果这个小插件帮你省下了读英文论文的时间、少掉了几根头发，欢迎给作者**投喂几颗 Token**（或者请喝半杯奶茶 / 咖啡 ☕），让我有动力继续给它修 Bug、添新功能！

当然啦，**完全免费自用没问题**，随手点一个免费的 **Star ⭐** 也是超级大的鼓励～谢谢每一位路过的小伙伴！(๑•̀ㅂ•́)و✧

<table>
  <tr>
    <td align="center">
      <img src="./assets/wechat-pay.png" alt="微信支付收款码" width="220" /><br />
      <sub><b>微信支付</b>（扫码投喂 💚）</sub>
    </td>
    <td align="center">
      <img src="./assets/alipay.jpg" alt="支付宝收款码" width="220" /><br />
      <sub><b>支付宝</b>（扫码投喂 💙）</sub>
    </td>
  </tr>
</table>

---

## AI 协作声明

本项目在开发、调试、测试与文档整理过程中借助了以下 AI 模型协作完成：

- **Gemini 4 Neon**（Google Antigravity）
- **GPT 6.3 Astra**

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源——欢迎自由使用、修改与分发，只需保留原版权与许可声明即可。
