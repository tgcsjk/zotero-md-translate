# zotero-md-translate · v0.3.5 开发清单

**已归档，2026-12-24。** 本版已在 v0.3.4 基础上完成 C3、C4。三个包的构建及类型检查通过，31 个测试文件共 267 项用例通过。在 Windows 版 Zotero 10.0.11 的独立配置中，最终 XPI 通过全部 36 项联测。SHA-256 为 `0d4ff1f515e7bb202d1b10971af35f72770812a75baa5285f9e4f30771d0e0bf`。下一版从 [TODO-v0.3.6.md](TODO-v0.3.6.md) 开始。

勾选项表示本地已实施并有对应验证。剪贴板写入由测试接收器计数，模型与外部图片使用回环服务，输入法使用组合事件模拟。其余平台和真实环境抽测保留在末尾。新代码位于 [readingNavigation.ts](packages/zotero-plugin/src/readingNavigation.ts)，与 [面板](packages/zotero-plugin/src/markdownPanelView.ts) 及 [样式](packages/zotero-plugin/addon/content/panel.css) 配套。

## 0　确认基线

- [x] 从当前工作区开始。先看 `git status -sb`，检查 `packages/zotero-plugin/package.json` 和 `packages/zotero-plugin/addon/manifest.json` 的版本。保留尚未提交的文件，尤其是 `sourceLookup.ts`、`diagnostics.ts` 和新增的回归测试。
- [x] 阅读 [README](README.md)、[Agent 协议](AGENT_PROTOCOL.md) 和 [上一版清单](TODO-v0.3.4.md)。执行本文末尾的构建、类型检查和全仓测试。v0.3.4 的基线为 30 个测试文件、253 项用例。
- [x] 准备独立 Zotero 测试库和本机测试服务。用自建 PDF、带锚点的 Markdown、模拟响应及写入计数器。保持日常文献库、真实 API Key 和系统剪贴板不变。
- [x] 先补失败用例，再分项开发。两项都只需要面板和样式层的改动。保留现有 `zt-meta:v1`、笔记、候选稿、缓存和 CLI 兼容性。

## C3　跳转到上一处或下一处错误公式

主要入口为 [markdownPanelView.ts](packages/zotero-plugin/src/markdownPanelView.ts) 的 `renderMathWrapper`、`renderBlocks`、`updateBlock`、`showDocument`、`showPartialBlocks`、`destroy` 和 [panel.css](packages/zotero-plugin/addon/content/panel.css) 的 `.zmt-math-has-error`。样例参考 [markdownPanelView.test.ts](packages/zotero-plugin/test/markdownPanelView.test.ts) 和 [selectionCopy.test.ts](packages/zotero-plugin/test/selectionCopy.test.ts)。

- [x] **C3.1　先确定计数单位。** 构造 4 个段落，第 1 段有一处错误，第 2 段正常，第 3 段有两处相同的错误，第 4 段只有代码示例。核对 3 个出错的外层公式节点。避免重复计算 KaTeX 内部的 HTML 与 MathML。
- [x] **C3.2　增加按需显示的导航。** 仅当前文档有错误时显示「上一处」「第 N / M 处」「下一处」。按钮放在正文选区之外，提供可访问名称、明暗模式和窄栏布局。控件出现不得改变阅读位置或抢占焦点。
- [x] **C3.3　定位到公式本身。** 复用现有段 ID、公式序号和呈现顺序。点击后让目标进入可视区并短暂高亮。同一段出现多个错误时也能逐个定位。首尾循环，不改变 PDF 页码和系统选区。
- [x] **C3.4　维护更新后的目标。** 局部修复后重新统计，当前错误消失时保留邻近的下一处。测试撤销、批量重译、外部刷新、取消预览及切换附件。无错误时隐藏控件。面板销毁时释放定时器和节点引用。
- [x] **C3.5　验收。** 在模拟模型和文件写入计数器下连续跳转 10 次，模型请求、磁盘写入和剪贴板写入均为 0。原有右键修复与撤销仍按用户操作正常执行。用 3 → 2 → 3 → 0 个错误验证计数和显隐。

## C4　搜索命中计数及键盘跳转

主要入口为同一面板的 `searchInput`、`applySearch`、`findBlockArticle`、`renderBlocks`、`updateBlock`、`readingPosition` 和 `attachCopyShortcutHandlers`。保留 `.zmt-block-search-hit` 的已有高亮行为。新增测试可放在 `packages/zotero-plugin/test/readingNavigation.test.ts`。

- [x] **C4.1　按段计数。** 制作 6 段译文，关键词在 3 段中各出现 2 次，计数预期为 3。加入仅出现在页码角标、忙碌按钮、错误提示、加载图片按钮及目录工具栏中的词，这些控件不计入。保留正文、上下标和公式源文的合理搜索能力，避免 KaTeX 双层文本干扰。
- [x] **C4.2　限定键盘范围。** 仅当搜索框有焦点时处理 Enter、Shift+Enter 和 Esc，分别朝后、朝前循环及清空。中文输入法组合期间跳过处理，确认候选词不能跳转。输入框 Ctrl+C、正文 Ctrl+C 和 Zotero Ctrl+Shift+C 继续遵循原有焦点规则。
- [x] **C4.3　区分全部命中和当前命中。** 显示当前序号与总数。空查询清除标记，零命中显示 0，单命中时操作稳定。通过类名改变外观，不改写正文 HTML、KaTeX 节点、Markdown 源码或选区。
- [x] **C4.4　保持阅读位置。** 同文档刷新或局部更新后优先保持当前命中段 ID。该段失去匹配时选择邻近命中，不因后台刷新强制滚动。用户按键跳转优先。不同 PDF、不同窗口的查询与导航状态独立。
- [x] **C4.5　验收。** 在 6 段样本、含多行公式和表格的文档、数百段长文中分别测中英文输入、首尾循环、原位重译、撤销和外部刷新。导航过程中不得触发网络、写回或自动复制。记录搜索耗时，先测量再决定是否需要优化。

## v0.3.3 与 v0.3.4 必过回归

| 范围 | 用例与验收 |
|---|---|
| D0　复制 | 普通划选、跨段、选择公式、右键打开后关闭均无主动复制。Ctrl+C、Cmd+C、Ctrl+Insert 和右键两种复制各一次。复制中不得带入搜索或公式导航控件。 |
| A1–A4　文件与 Agent | 主文与补充材料不串稿。同段重入拦截，异段外部编辑保留。多段提交任一冲突则整组不写，首末段更新及整篇替换均保留索引后笔记，旧撤销失效。半成品不自动接收。 |
| A5–A9 与 C1–C2 | 公式外数字、单位、DOI/PACS 和正文保真。换服务不带旧密钥，API 布尔值和路径校验有效。刷新失败不重译。重新复制提示词不重新解析，阅读位置保持。 |
| B1–B3　原文与版面 | 3599、3600、4701 字符及旧摘要，异页、同 ID、截断和混合选区。IOP 短文、双栏通栏、空白页及四种旋转角度。 |
| B4　生命周期 | 普通标签与独立阅读窗口并存。重复开关面板和 PDF 各 30 次，重绘工具栏、取消拖动、失焦、关闭窗口。每次只出现一套按钮，关闭后无旧任务回调、快捷键和聚焦回读。 |
| B5–B7　请求与统计 | SSE 逐字节、CRLF、流内错误、挂起、取消、超时、429、503、422 拒参、缺失与重复 ID。完成度分列，定位漏译不重发。模型配置和错误摘要不暴露密钥、文献正文。 |
| B8　图片与链接 | 用回环测试服务对比打开、刷新、悬停、点击四个阶段，外部图请求依次为 0、0、0、1 次。搜索或导航不能触发加载。相对路径图、DOI、目录、数学公式和上下标正常呈现。 |

## 发布步骤

- [x] 更新插件包和清单至 `0.3.5`，更新 README。保持根目录工作区版本和插件 ID 不变。
- [x] 在仓库根目录运行以下命令，遇到失败先修复，再重跑全套。

```powershell
pnpm run build
pnpm run typecheck
pnpm test
git diff --check
node --check packages/zotero-plugin/build/addon/bootstrap.js
node --check packages/zotero-plugin/build/addon/prefs.js
node --check packages/zotero-plugin/build/addon/content/scripts/main.js
node --check packages/zotero-plugin/build/addon/content/scripts/prefsPane.js
node --check packages/cli/dist/zmt.mjs
Get-FileHash -Algorithm SHA256 -LiteralPath packages/zotero-plugin/dist/zotero-md-translate-0.3.5.xpi
```

- [x] 检查 XPI 版本、根目录、ZIP 完整性、PNG 图标、离线字体及偏好页。包内不得含测试辅助插件、日志、文献和密钥。独立 Zotero 最终联测要使用与交付包哈希一致的文件。
- [x] 提供 XPI、回归记录和下版清单。区分实测平台、模拟接口和待验证场景。保留上一版可用 XPI。用户未授权时不发布到远端或改动日常 Zotero 配置。

## 备选验证，独立于 C3、C4

- [ ] 有合适样本后，补真实多语言 Letter、旋转混排和扫描论文的定位对照，记录页级与精确定位的差异。
- [ ] 有对应环境后，再验证 Zotero 7–9、macOS、真实系统剪贴板与常用划词扩展组合。长时间内存趋势和同步盘并发需要单独的持续性测试。
- [ ] 如需在线验证厂商参数，先确认测试地址和预算，仅使用无敏感信息的短句，不更改已有档案。
