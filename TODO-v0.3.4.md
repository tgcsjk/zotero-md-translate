# zotero-md-translate · v0.3.4 开发清单

**已归档，2026-12-24。** 本版在 v0.3.3 的 D0、A1–A9、C1、C2 基础上完成 B1–B8。全仓 30 个文件 253 项测试通过，Windows 版 Zotero 10.0.11 独立配置 27 项检查通过。安装包 SHA-256 为 `3fc7275d2213e0cea2eb35a9489610aa09a004a6da5eac30825327af17abc732`。请从 [v0.3.5 清单](TODO-v0.3.5.md) 开始下一版。

以下勾选表示已实现且完成对应的本地验证。仍需真实论文或跨平台验证的条目保留空框。正文样本使用合成块，旋转测试使用已知坐标和模拟视口，模型与图片服务使用本机回环地址，剪贴板写入由测试接收器统计。

## 开始前

- [x] 运行 `git status -sb`，保留当前工作区所有修改。检查两个插件版本文件及 `packages/core/src/diagnostics.ts`、两份 `release033.test.ts`，不要用旧的远端分支覆盖本地 v0.3.3。
- [x] 阅读 [使用说明](README.md) 与 [Agent 协议](AGENT_PROTOCOL.md)。在仓库根目录执行文末构建与测试命令，先记录基线。v0.3.3 已通过 27 个文件、191 项测试，含 CLI 回环测试。
- [x] 每项先写能复现异常的最小测试，再改实现。每次改动只解决一个问题，记录用例、实际结果及未覆盖的环境。用脱敏样本、虚构密钥、本机模拟服务和独立 Zotero 测试库。不得读取日常剪贴板或上传真实论文做自动测试。

下文 `Z/` 表示 `packages/zotero-plugin/src/`，`C/` 表示 `packages/core/src/`，`T/` 表示 `packages/core/src/translator/`。测试在对应包的 `test/` 下。可用 `pnpm exec vitest run packages/core/test/streamingTimeout.test.ts` 运行指定文件。

## 第一组 · 避免漏译和错误写回

### B5　统一流式和非流式请求的超时、取消及报错

入口为 `T/openaiTranslator.ts` 的 `parseSseText`、`readSseStream` 和请求重试分支，以及 `Z/zoteroFetch.ts`。扩展 `streamingTimeout.test.ts`、`openaiTranslator.test.ts`。

- [x] 固定一条含中文、公式、空行、注释和 `[DONE]` 的 SSE 回包。在每个字节位置分别切两段，再逐字节送入。覆盖 LF、CRLF、空块、UTF-8 多字节和结束后连接保持打开。比较实时、缓冲两条路径的内容与结束原因。
- [x] 复用事件解析和结束判断。HTTP 200 先有正文再出现 `error` 或 `finish_reason=error` 必须报告失败，不能把前半段当完整结果。收到结束信号后及时结束读取和清理资源。
- [x] 分别挂起响应头、流读取、非流式 `text()` 和重试等待，测试主动取消、到时中止、迟到响应。取消后不重发、不落盘。超时先分类再进入已有重试分支。验证流、定时器和监听都释放，区分客户端停止等待与服务端是否已停止生成。

### B6　如实显示已译、按规则保留和待补译段数

入口为 `T/openaiTranslator.ts` 的分批、截断恢复、补译与重试，`Z/readerController.ts` 和 `Z/markdownPanelView.ts` 的完成提示。扩展 `translationRequests.test.ts`、`openaiTranslator.test.ts` 和面板测试。

- [x] 准备 5 段，2 段译出、1 段译文恰好等于原文、1 段 `keep`、1 段最终失败。预期为已译 3、保留 1、待补译 1。按请求结果与策略逐 ID 统计，重试成功只计一次。点击失败提示能定位该段，不能偷偷重发全文。
- [x] 测试带说明的截断 JSON、前置示例和真实回复同时出现、重复或未知 ID。只恢复唯一可信对象内完整的预期键值，歧义内容进入待补译。禁止用第一个左花括号猜译文。
- [x] 本地模拟 429 和可重试的 5xx，覆盖 `Retry-After` 秒数、日期、无效值、超长值、等待中取消。设置总尝试上限，避免多层重试相乘。失败信息留在当前任务，保持旧文件格式可读。

### B1　分清完整原文、截断原文及只能润色的段落

入口为 `Z/readerController.ts` 的 `resolveFullSourceForBlocks`、局部重译和公式上下文，`C/format/markdownCodec.ts` 的 `MAX_SRC_LEN`，以及 `Z/mineruCache.ts`。扩展 `markdownCodec.test.ts` 和插件控制器测试。

- [x] 构造 3599、3600、4701 字符及旧索引中的短摘要，含刚好截在句号处的情况。比较内存原文、重新打开的译文、MinerU 缓存、PDF.js 兜底。匹配时检查 PDF 身份、解析来源、页码、文本前缀和可用坐标。加入 ID 同名而正文或页码不符的反例。
- [x] 不单靠长度或末尾标点断定完整性。先取已验证的完整原文，确实截断且无法补全时提示并暂停自动写回。只有译文时明确提示润色。混合选区按任务分组，用户确认后沿用 v0.3.3 的整组校验和一次提交。
- [x] 验收时检查发给模拟模型的内容和写回结果。完整的 4701 字符原文不得缩成 3600 字符，不能错用其他段落，不能隐式调用云端解析。外部改动冲突仍可复制结果。

## 第二组 · 阅读器和版面

### B4　核对标签、窗口、预览与监听器生命周期

入口为 `Z/main.ts`、`Z/readerController.ts` 的 `attachSelectionListener` 和 Agent 聚焦回读、`Z/splitPanelManager.ts`、`Z/markdownPanelView.ts`。扩展 `selectionCopy.test.ts`、`markdownPanelView.test.ts` 和控制器测试。

- [x] 区分暂时切换、收起面板、关闭标签、关闭窗口和禁用插件。工具栏收起与 × 应有一致的清理行为。按实际 iframe 文档更换选区监听，移除旧引用，取消无用的聚焦回读、短定时器和拖动事件。切换标签保留有效后台任务。
- [x] 取消翻译后显示上次保存的版本，或明确将未保存预览标为只读。反复刷新目录不能嵌套包装链接。关闭旧标签后迟到回调不得写入新视图。
- [x] 在独立 Zotero 配置中循环开关 PDF 30–50 次，穿插重建 iframe、分离窗口、重绘工具栏和失焦中断拖动。记录每轮按钮数、菜单数、写入次数、聚焦回读次数及关闭后的引用。一次操作只触发一次，关闭后不再触发，不能只凭内存总量判断泄漏。

### B2　跨页合并及 IOP 封面识别

入口为 `T/documentRestructure.ts` 的跨页合并和 `T/coverPage.ts`。扩展 `documentRestructure.test.ts`、`coverPage.test.ts` 和 `paperContent.test.ts`。

- [x] 准备第 1→2→3 页连续段落、第 1→3 页中间空页、第 2 页已合并后出现同页新标题，以及双栏、表格和中文短标题。用最后一个合入片段判断相邻关系与栏位，保留首段物理页和定位框。不能跨空页、正文标题或表格吞段。
- [ ] 对照真实 IOP 封面、两页 Letter、无摘要且首段含 `IOPscience` 与 `To cite this article` 的论文、未编号 Introduction 和中文引言。有正文证据时保留首段，真正封面仍能过滤。避免全局调低阈值或以固定字数认定标题。
- [x] 同步核对内置翻译与 Agent 导出的可见块、位置和正文。DOI、PACS 后的中英文结论、数值和其他文献引用均保留，原 PDF 页码不重排。

### B3　提示无可提取文本的页，核对混排顺序与旋转定位

入口为 `Z/pdfjsExtractor.ts`、`C/parsers/pdfjsBlocks.ts` 的 `orderColumns`、`C/parsers/mineruParser.ts` 和 `Z/pdfLocator.ts`。扩展相应四份同名测试。

- [ ] 用文本页、扫描页、空白页、被过滤封面、仅首页 `page=0` 和缺失页码的样本，区分“未提取到文本”“已过滤”和“页码未知”。只提示有证据的物理页及解析来源，禁止自动启动付费 OCR。
- [x] 用双栏上方摘要、栏间通栏标题和页脚验证阅读顺序。必要时按通栏元素切分区域，再在区域内排栏。增加单栏反例，避免对所有版面强制排序。
- [ ] 在 0°、90°、180°、270° 样本用已知框测试提取和点击回跳。分别核对 `convertToViewportRectangle` 及回退路径，防止二次旋转。位置不确定时保留页级回跳，不伪造精确框。

## 第三组 · 按证据调整兼容行为

### B7　核对思考参数及降级提示

入口为 `T/reasoning.ts`、`T/providers.ts`、`T/openaiTranslator.ts`、`C/diagnostics.ts`。扩展 `providersAndReasoning.test.ts` 和请求测试。

- [x] 先核查目标接口当时的官方说明。对 DeepSeek、Claude 兼容接口、自定义中转、未知模型，分别捕获默认、低强度和更高强度的实际请求体。区分关闭思考和低强度。保留用户已存型号与厂商配置。
- [x] 仅在 400 或 422 明确指出不支持某个参数时针对该参数降级。鉴权、限流及无关错误不能触发参数试探。用模拟服务断言重试次数和请求体差异。
- [x] 只在首次请求和参数降级时输出脱敏摘要。标明已发送的设置，避免宣称服务端实际采用。日志、错误报告和剪贴板不含虚构密钥、认证头、签名 URL 或论文正文。

### B8　核实外部 Markdown 图片及链接行为后再决定策略

入口为 `Z/markdownPanelView.ts` 的 Markdown 渲染、图片和链接事件。扩展 `markdownPanelView.test.ts`，另做独立 Zotero 实测。

- [x] 保持 `html: false` 和 KaTeX `trust: false`。用本地测试服务计数，分别记录初次打开、刷新、悬停和主动点击时的请求及导航目标。覆盖目录锚点、允许的本地图、外部图、DOI、常规链接和未知协议。
- [x] 如实测存在自动外连，单独评估不受信任文档改为点击加载的兼容成本，给出明确加载入口再决定是否启用。未经验证不要全面屏蔽图片或链接。确保工具栏、目录、公式、上下标和双格式复制正常。

## 全部批次都要保留的 v0.3.3 行为

- [ ] **D0**　拖选、双击、跨段选、Shift 扩选、选公式、打开再关闭菜单均无插件写入或复制提示。`Ctrl+C`、`Cmd+C`、`Ctrl+Insert` 与右键纯文字、Markdown 仍可用。外部输入框、`Ctrl+Shift+C` 和 PDF 跟随不被截获。测试用写入计数器，与实际系统剪贴板验证分开报告。
- [x] **A1–A4**　主文、补充材料、同名与改名、独立 PDF 和不同库不串稿。首末段更新保留索引和文末笔记。重复锚点、冲突、失败或取消不覆盖正式文件。同段防重入、异段保留外部编辑、多段全成或全停、单段撤销、整篇替换后旧撤销失效。Agent 未完成稿不自动接收，自定义模板保留手动接收。
- [x] **A5–A9**　修复公式不改公式外数字单位，DOI/PACS 后正文不丢。跨服务不带出旧密钥，诊断脱敏。文件重试不触发全文翻译。非法 API 参数和未授权路径在操作前拒绝，`force=false` 保留另存语义。
- [x] **C1–C2**　再次复制提示词不解析、不改任务路径。同文档刷新和预览结束恢复阅读位置，切换 PDF 不继承旧位置，主动跳转优先。

## 打包与交付

- [x] 功能验收后同步 `packages/zotero-plugin/package.json` 与 `packages/zotero-plugin/addon/manifest.json` 的版本至 `0.3.4`。更新 README 和发生变化的协议，保持旧 `.zh.md`、`zt-meta:v1`、轻量锚点、缓存和 CLI 兼容。
- [x] 在仓库根目录执行以下命令。遇到任何失败先定位并修复，再重新运行整套检查。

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
Get-FileHash -Algorithm SHA256 -LiteralPath packages/zotero-plugin/dist/zotero-md-translate-0.3.4.xpi
```

- [x] 检查 XPI 的 ZIP 完整性、清单版本、根目录、路径、图标、离线字体及偏好页，不得包含测试插件、密钥、文献或日志。用同一 SHA-256 的 XPI 在独立 Zotero 配置做最终联测。记录实际系统和版本、测试结果、模拟部分及未验证项。
- [x] 交付安装包、摘要、回归报告与下一版 TODO。没有明确授权时不改用户的已安装版本、不推送远端。

## 后续备选 · v0.3.5

- [ ] **C3　错误公式跳转**。在 `Z/markdownPanelView.ts` 和 `packages/zotero-plugin/addon/content/panel.css` 复用 `.zmt-math-has-error`。仅有错误时显示当前位置和总数、上一处和下一处。修复后更新，导航不调用模型。
- [ ] **C4　搜索命中计数和跳转**。按命中段计数。搜索框内 Enter 下一段、Shift+Enter 上一段、Esc 清空。跳过输入法组合、页码和按钮，不改写 KaTeX 节点，局部刷新保留当前命中。

全文虚拟化、强制公式尺寸限制、强制 Agent 协议迁移、全型号规则表和自动云端 OCR 均不在本清单的实施范围内。
