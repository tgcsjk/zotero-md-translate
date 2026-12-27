# 外部 Agent、Markdown 与本地接口

适用于 Zotero MD Translate v0.4.0，文件协议仍为 `zt-meta:v1`。面板的搜索、公式序号和返回位置都只存在于当前窗口，不写入文件或接口。

| 目标 | 推荐入口 | 处理方 |
|---|---|---|
| 让能读写文件的 Agent 翻译当前论文 | 阅读器 `▾` →「复制提示词给 Agent」 | 插件解析，Agent 写候选稿，插件校验并接收 |
| 把已有结构化译文挂到文献上 | `assemble`、`import` 或 `POST /zmt/import` | CLI 或外部工具生成内容，插件保存附件 |
| 复用 Zotero 的解析和翻译设置 | `POST /zmt/translate` | 正在运行的 Zotero 插件 |
| 独立从本地 PDF 生成译文 | CLI 的 `translate` | CLI 自己调用 MinerU 和模型，`--push` 才联系 Zotero 导入 |

[用户操作指南](docs/USER_GUIDE.md) · [开发及测试](docs/DEVELOPMENT.md) · [项目首页](README.md)

## 📁 文件型 Agent 任务

这条路径不需要本地 HTTP。Agent 必须可以访问提示词指向的路径，只有聊天输入能力的工具无法直接写本机文件。

1. 在目标 PDF 上选择「复制提示词给 Agent」。插件运行解析和筛选，按文献库、PDF 和任务创建独立目录。每次新建任务都应使用新提示词中的路径。
2. 读取 `source.md`，按锚点逐块翻译。只写本次 `{{outputPath}}` 对应的 UTF-8 候选稿。保留 `keep` 段原文、公式、单位、引用、表格和代码。不要改源文件、任务元数据、指针或已登记的正式附件。
3. 确认所有块都有内容，ID 数量和顺序与源稿一致。若提示词指定完成注释，把它完整复制到候选稿末尾的独立一行。中间保存的文件不要带完成注释。
4. 切回 Zotero。自动接收要求任务仍有效、段落完整、完成标记匹配、候选稿写入稳定、正式文件未发生冲突。插件接收时去掉完成注释，按任务元数据补齐索引。
5. 使用自定义提示词时，插件通常不会追加完成注释指令。写完后手动点「已写完，立即加载译文」，按提示确认。确认不能绕过重复锚点、缺段或正式稿变更保护。

内容筛选在导出前完成。图注附近被识别为图内标注的块可能已去除，跨栏正文也可能合并。以本次 `source.md` 中实际存在的 ID 和顺序为准，允许编号不连续。保留图注正文里的分图编号与说明。不要根据推测补段、重排页码或把阅读器顶部的文件名和状态写入正文。

```mermaid
flowchart TD
    accTitle: Agent 候选稿的接收流程
    accDescr: 插件导出源稿，外部工具写候选稿。检查不通过时保留文件，检查通过后补齐定位并保存附件。
    export_task["导出源文与元数据"] --> draft["Agent 写本次候选稿"]
    draft --> complete{"检测到本次完成标记？"}
    complete -->|是| check["核对锚点、稿件版本与写入状态"]
    complete -->|否| manual["等待写完或手动确认加载"]
    manual --> check
    check --> valid{"可以安全接收？"}
    valid -->|否| hold["保留原稿和候选稿，提示核对"]
    valid -->|是| save["补齐索引并保存译文附件"]
```

### 任务文件

| 位置或名称 | 用途 |
|---|---|
| 配置目录 `zmt-agent-tasks/<库 ID>-<PDF Key>/active.json` | 当前任务指针和正式稿基线。由插件管理 |
| `zmt-agent-tasks/<库 ID>-<PDF Key>-<任务标识>/source.md` | 完整的可见原文块，含轻量锚点和 `keep` 标记。仅供读取 |
| 同一任务目录的 `meta.json` | 用于恢复物理页码、坐标和原文索引。仅供读取 |
| 提示词中给出的 `outputPath` | 本次候选稿。保存后仍可保留在任务目录供核对 |

「重新复制提示词」复用当前任务，不重新解析。需要按新设置导出时重新选择工具栏菜单。按住 `Shift` 可强制重新解析。旧版 PDF 同目录的 `.zh.md` 仍可通过手动刷新接收。不要依赖旧文件与新任务自动合并。

### 自定义模板

设置中可以载入默认模板再改。未识别的占位符会变为空字符串。默认模板的完成标记由插件按任务追加，不要硬编码某次任务的标记。

| 占位符 | 值 |
|---|---|
| `{{sourcePath}}`、`{{outputPath}}`、`{{metaPath}}` | 源文件、候选稿和定位元数据路径 |
| `{{targetLang}}`、`{{title}}`、`{{journal}}` | 目标语言、题名、期刊或出版物 |
| `{{customPrompt}}`、`{{customPromptSection}}` | 补充指令原文，或带小标题的补充指令段 |
| `{{blockCount}}`、`{{skippedCoverNote}}` | 可见段落数量、被过滤封面的说明 |

## 📝 单文件 Markdown

### 完整文件示例

下面的合成示例含两个段落。索引之后可以放个人笔记。实际使用中优先让插件或 `assemble` 生成索引。

```markdown
<!-- zt:b0 -->
# 自旋关联

<!-- zt:b1 -->
自旋关联随距离 $r$ 衰减。

<!-- zt-meta:v1
{"version":1,"coordSpace":"norm1000","createdAt":"2026-12-24T00:00:00.000Z","sourceFile":"paper.pdf","parser":"external-agent","blocks":[{"id":"b0","type":"heading","level":1,"page":0,"bbox":[100,60,900,125],"src":"Spin correlations"},{"id":"b1","type":"text","page":1,"bbox":[80,210,490,340],"src":"Spin correlations decay with distance $r$."}]}
-->

个人笔记保留在这里。
```

- 锚点 `<!-- zt:b0 -->` 顶格独占一行。ID 可用英文字母、数字、点、下划线或短横线。保持唯一，不要求连续。任务源文的 `<!-- zt:b7 keep -->` 表示该段应原样保留。
- **两种页码起点不同。** JSON 的 `page: 1` 是第二个物理页面。轻量锚点 `<!-- zt:b1 p=2 -->` 和面板 `P.2` 都表示第二页。不要用印刷页码重编号。
- `bbox` 为左上角原点的 `[x0,y0,x1,y1]`，各轴独立归一化到 0–1000。缺少可信坐标时省略，避免填入虚假精确框。
- 索引为一个 `<!-- zt-meta:v1` 注释，下一行是 JSON，结束行为 `-->`。序列化后将 JSON 中的所有 `--` 替换为字面量 `\u002d\u002d`，防止提前闭合。不要在保留标记中加额外空格或自造版本。
- 索引中的 `src` 连续空白折叠后最多保存 3600 个 UTF-16 代码单元。长原文可附 `sourceLength`，值为折叠空白并去掉首尾空白后的完整长度。只有摘要时保留原有长度，不要猜测。
- 任务候选稿通常只需锚点和译文。若自行提供索引，需与本次元数据的 ID、页码、原文等匹配。没有锚点的普通 Markdown 可以阅读，精确定位、完整性校验及局部写回会受限。
- 协议标记示例请放在闭合的 Markdown 代码围栏中。整篇重译会替换正文，索引后的笔记会尝试保留。新旧稿笔记冲突时先人工核对。

### 表格与公式

保留原有 Markdown 管道表或 HTML 表格的结构。在同一段内可先写表注再写表格。只翻译文字，保留空单元格、表头层次、合并范围、公式以及引用编号。例如以下内容可以整体作为一个 `type: "table"` 块的译文。

```markdown
表 1. 两个温度下的读数。

<table>
  <thead><tr><th rowspan="2">组别</th><th colspan="2">温度</th></tr>
  <tr><th>$T_1$</th><th>$T_2$</th></tr></thead>
  <tbody><tr><td>H<sub>2</sub>O</td><td>$x^2$</td><td></td></tr></tbody>
</table>
```

使用闭合的行和单元格标签，避免嵌套表格。面板仅重建支持的表格结构和合法的合并属性，忽略表格样式与事件属性。单元格里的公式、上下标和 Markdown 图片沿用正文规则。原始 HTML 仍写在 `.zh.md` 中，外部工具打开时请自行限制原始 HTML 和网络资源。HTTP 端点、索引字段和物理页号约定不变。

### 用结构化块导入

以下示例既可以保存为 `translated-blocks.json` 供 CLI 组装，也可以用作 HTTP 导入请求体。将 `ABCD1234` 换成目标 PDF 的 Key。示例选择另存并保持阅读器关闭。

```json
{
  "itemKey": "ABCD1234",
  "replaceExisting": false,
  "openSplitView": false,
  "meta": {
    "sourceFile": "paper.pdf",
    "parser": "external-agent",
    "targetLang": "简体中文"
  },
  "blocks": [
    {
      "id": "b0",
      "page": 0,
      "type": "heading",
      "level": 1,
      "bbox": [100, 60, 900, 125],
      "src": "Spin correlations",
      "translated": "自旋关联"
    },
    {
      "id": "b1",
      "page": 1,
      "type": "text",
      "bbox": [80, 210, 490, 340],
      "src": "Spin correlations decay with distance $r$.",
      "translated": "自旋关联随距离 $r$ 衰减。"
    }
  ]
}
```

`blocks` 必须是非空数组。每块提供唯一 `id`、非负安全整数 `page`、`type`、字符串 `src` 及非空字符串 `translated`。`type` 可用 `text`、`heading`、`equation`、`table`、`list`、`code`、`footnote`、`figure_caption`、`other`。可选 `level` 为 1–6 的整数。`translated` 内不再嵌入锚点或定位索引。

**CLI 组装时只提取文稿信息。** 上例中的 `itemKey`、`replaceExisting` 和 `openSplitView` 作用于 HTTP 请求。CLI 的目标和打开行为由命令行参数另行指定。需要严格另存时，直接请求 HTTP 接口并显式传 `replaceExisting: false`。

## 💻 CLI

在仓库根目录先运行 `pnpm run build`。以下为 PowerShell 示例。`ABCD1234` 及文件路径是占位值。外部工具仅应处理自己有权访问的材料。

```powershell
node packages/cli/dist/zmt.mjs --help
node packages/cli/dist/zmt.mjs status
node packages/cli/dist/zmt.mjs items "spin" --limit 10
node packages/cli/dist/zmt.mjs extract --parser zotero-pdfjs --item-key ABCD1234 --out blocks.json
node packages/cli/dist/zmt.mjs assemble --blocks translated-blocks.json --out paper.zh.md
```

上面的提取命令要求目标 PDF 在 Zotero 阅读器中打开。提取结果只有原文块，交给翻译工具补充每段的 `translated` 后再组装。下面两条命令会写入文件或导入文献，先核对输出路径和目标。

```powershell
node packages/cli/dist/zmt.mjs translate paper.pdf --out draft.zh.md --small-batches --target-lang "简体中文"
node packages/cli/dist/zmt.mjs import draft.zh.md --item-key ABCD1234 --no-open
```

| 命令 | 数据来源与副作用 |
|---|---|
| `status`、`items` | 请求 Zotero 本地服务。输出可能包含文献题名和本机路径 |
| `extract` | 默认 MinerU，需传 PDF 路径。有 CLI MinerU Token 时直连解析服务，否则通过插件提取。`--parser zotero-pdfjs` 或 `pdfjs` 使用 Zotero 的阅读器 |
| `translate` | CLI 自己读取 PDF，直接调用 MinerU 和模型，不使用插件的模型档案或解析缓存。默认在 PDF 旁写 `.zh.md`，可用 `--out` 指定 |
| `assemble` | 接受已翻译的数组或含 `blocks` 的对象。仅组装不需 Zotero。未指定 `--out` 或 `--push` 时输出 Markdown 到标准输出 |
| `import` | 调用 `/zmt/import`。使用 `--item-key` 或 `--pdf` 指定目标。`--no-open` 阻止自动打开分屏 |
| `--push` | 用于 `translate` 和 `assemble`，生成后请求导入。`--create-if-missing` 允许把缺失的 PDF 导入用户库 |

`--out` 和 CLI 翻译的默认输出使用普通文件写入，同名文件可能被覆盖。请把它们指向独立草稿。CLI 导入和 `--push` 没有显式传 `replaceExisting`，插件默认尝试替换已匹配的译文。`--no-open` 不提供写保护。若分屏已打开，导入后仍可能刷新。

### 参数与环境变量

| 用途 | 选项 | 环境变量或默认值 |
|---|---|---|
| 本地连接 | `--url`、`--token` | `ZMT_ZOTERO_URL`、`ZMT_LOCAL_TOKEN`。默认 `http://127.0.0.1:23119` |
| PDF 解析 | `--mineru-token`、`--mineru-url`、`--model-version` | `MINERU_API_TOKEN`、`MINERU_BASE_URL`，默认 `https://mineru.net` 与 `vlm` |
| 翻译服务 | `--llm-url`、`--llm-key`、`--llm-model` | `OPENAI_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_MODEL`，默认地址 `https://api.openai.com/v1`、模型 `gpt-4o-mini` |
| 模型行为 | `--reasoning-effort`、`--timeout` | `auto/minimal/low/medium/high`，默认 `minimal`。超时 15–1800 秒，默认 120 |
| 翻译控制 | `--title`、`--journal`、`--prompt`、`--target-lang`、`--small-batches` | 标题、期刊、术语、目标语言与小批量 |
| 筛选 | `--no-content-filter`、`--no-cover-filter` | 关闭相应筛选 |

本地令牌、解析 Token 与模型密钥互不替代。建议通过本机受控环境传入密钥，避免把真实值写入仓库、聊天记录、截图或命令历史。

## 🔌 Zotero 本机 HTTP 接口

打开 Zotero 的「设置 → 高级 → 允许此计算机上的其他应用程序与 Zotero 通信」，并在「MD 译文」中启用本地接口。默认地址为 `http://127.0.0.1:23119`。以下路径相对于该地址。POST 请求采用 `application/json`。

本地接口令牌默认留空。已配置时提供 `Authorization: Bearer <token>` 或 `X-ZMT-Token: <token>`。接口可以读取路径和正文、发起翻译、创建和更新附件，建议设置专用令牌，仅允许受信的本机调用方使用。

### 五个端点

| 方法与路径 | 输入 | 成功响应的主要字段 |
|---|---|---|
| `GET /zmt/status` | 无 | `version`、`parserProvider`、`hasMinerUToken`、`hasLlmKey`、`llmProvider`、`llmModel`、`reasoningEffort`、`llmTimeoutSec`、`activePaper` |
| `GET /zmt/items` | `q`、`limit`。默认 20，上限 100 | `count`、`items`。每项含 `itemKey`、`pdfItemKey`、题名、年份、DOI、路径及译文状态 |
| `GET /zmt/extract` 或 `POST /zmt/extract` | `itemKey` 或 `pdfPath`，可选 `parser` 为 `pdfjs` 或 `mineru`，可选 `refreshParse` | `parser`、`pdfPath`、`blockCount`、`blocks` |
| `POST /zmt/translate` | `itemKey` 或 `pdfPath`，可选 `force`、`refreshParse`、`createIfMissing` | `pdfItemKey`、`filePath`、`blockCount` |
| `POST /zmt/import` | 目标加 `markdown` 或 `blocks`。可选 `meta`、`title`、`fileName`、`replaceExisting`、`openSplitView`、`createIfMissing` | `pdfItemKey`、`createdPdfItem`、`attachmentKey`、`filePath`、`updated`、`blockCount` |

### 目标与写入语义

- `itemKey` 按用户库查找，优先于 `pdfPath`。如果 Key 无效，不会继续尝试路径。同一条目有多份 PDF 时，优先传目标附件的 `pdfItemKey` 作为 `itemKey`。提取和翻译省略目标时使用当前阅读窗口中选中的 PDF。若选中的是文献库、笔记或无法确认当前 PDF，状态接口返回 `activePaper: null`，省略目标的提取和翻译请求返回 HTTP 400。导入需要明确目标。
- `pdfjs` 需要目标在阅读器打开。GET 提取只能使用已入库或当前打开的 PDF。POST 使用 MinerU 可在授权后读取库外 PDF。导入、翻译要新建 PDF 附件时显式传 `createIfMissing: true`。
- 库外 PDF 要求本地令牌鉴权通过或用户在 Zotero 确认。检查扩展名、文件类型、PDF 头和 512 MiB 上限。使用远程解析器还会提交 PDF。
- `force` 只控制翻译后的附件替换。`false` 或省略仍会翻译，结果另存。`true` 允许替换已有译文。`refreshParse` 单独控制解析缓存，GET 查询可用 `refreshParse=true`。
- `import` 的 `replaceExisting` 与 `openSplitView` 默认均为 `true`。要保留原附件可显式传 `false`。`markdown` 与 `blocks` 二选一，若同时提供，非空 `markdown` 优先。
- POST 布尔值用 JSON 的 `true` 和 `false`。字符串 `"false"` 会被拒绝。请求不得借用插件设置中的模型密钥作为本地令牌。

### 用 PowerShell 核对连接并另存测试译文

下面第一段只读状态。第二段使用前面的合成 JSON 另存一份测试译文。请先改好 JSON 的 `itemKey`，并在独立测试库运行。

```powershell
$base = 'http://127.0.0.1:23119'
$headers = @{}
if ($env:ZMT_LOCAL_TOKEN) { $headers['X-ZMT-Token'] = $env:ZMT_LOCAL_TOKEN }
Invoke-RestMethod -Uri "$base/zmt/status" -Headers $headers
```

```powershell
$body = Get-Content -Raw -Encoding UTF8 -LiteralPath './translated-blocks.json'
Invoke-RestMethod -Method Post -Uri "$base/zmt/import" -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
```

| 状态 | 处理方法 |
|---|---|
| 400 | 检查 JSON 类型、解析器、锚点、段落 ID、坐标、文件授权和 Token 缺失提示 |
| 401 / 403 | 核对本地令牌和插件接口开关 |
| 404 | 核对用户库 Key 和 PDF 路径。选择 PDF.js 时还要打开对应阅读器 |
| 409 | 导入目标正忙，等待完成后重新核对正式文件 |
| 500 | 查看插件面板日志，先确认上次写入结果，再决定是否重试 |

具体实现见 [本地服务](packages/zotero-plugin/src/localServer.ts)、[CLI 入口](packages/cli/src/index.ts)、[Markdown 编解码](packages/core/src/format/markdownCodec.ts) 和 [候选稿处理](packages/zotero-plugin/src/agentWorkflow.ts)。
