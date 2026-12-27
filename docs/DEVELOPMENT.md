# Zotero MD Translate 开发与回归指南

[项目首页](../README.md) · [用户指南](USER_GUIDE.md) · [接口与文件格式](../AGENT_PROTOCOL.md) · [版本记录](https://github.com/tgcsjk/zotero-md-translate/releases)

## 🛠️ 构建工作区

这是 pnpm 管理的 TypeScript 工作区。根 [package.json](../package.json) 指定 pnpm 11.23.0。本次在 Windows、Node.js 24.21.0 下验证。根工作区、Core 和 CLI 的版本号与 XPI 的发行版本分开管理。

```powershell
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm test
git diff --check
```

第一次运行先完整构建。Core 生成 JS 和声明文件，插件构建生成样式模块、脚本和 XPI，CLI 构建生成单文件入口。测试依赖构建输出。修改 Core 后先重建，避免测试旧代码。

| 命令 | 产物或用途 |
|---|---|
| `pnpm run build:core` | `packages/core/dist/` 下的共享实现 |
| `pnpm run build:plugin` | `packages/zotero-plugin/build/addon/` 和 `packages/zotero-plugin/dist/zotero-md-translate-<版本>.xpi` |
| `pnpm run build:cli` | `packages/cli/dist/zmt.mjs` |
| `pnpm run typecheck` | 检查三个包的 TypeScript 类型 |
| `pnpm test` | Vitest 全仓回归。CLI 测试需要本机回环连接 |
| `pnpm run test:docs` | 单独运行已纳入全仓测试的文档检查、真实 CLI 组装和 Core 回读 |
| `pnpm run check:xpi` | 用 Python 3.10+ 和 Node.js 检查安装包与脚本，不启动 Zotero |
| `pnpm run test:host` | 显式启动无界面 Zotero 做独立联测，包含安装包检查，不属于普通测试 |

插件打包脚本会重建 `build/addon` 并写入同版本的 XPI。保留待回退的原始文件和哈希。Git 默认忽略 `build/`、`dist/`、`*.xpi`、生成的 `generatedStyles.ts` 及本机交接文件。发布时另行提供安装包。

## 🧩 模块与职责

| 入口 | 职责与修改边界 |
|---|---|
| [插件引导](../packages/zotero-plugin/addon/bootstrap.js)、[主入口](../packages/zotero-plugin/src/main.ts) | 注册资源、设置页、阅读器控制器和本地端点，关闭时释放 |
| [阅读器控制器](../packages/zotero-plugin/src/readerController.ts) | 开关、任务、文档版本、选区跟随、重译、修复、撤销和跨窗口同步 |
| [分屏管理](../packages/zotero-plugin/src/splitPanelManager.ts) | 每个阅读器会话一份视图和拖动状态，独立窗口拥有自己的身份 |
| [面板](../packages/zotero-plugin/src/markdownPanelView.ts)、[样式](../packages/zotero-plugin/addon/content/panel.css) | Shadow DOM、Markdown、KaTeX、正文范围、菜单、位置读取与恢复。修改 CSS 后重新构建以更新内联样式 |
| [表格结构](../packages/core/src/format/htmlTable.ts)、[表格渲染](../packages/zotero-plugin/src/safeHtmlTable.ts) | 共享结构识别与单元格源码范围。面板重建受限表格，单元格使用原有内联规则。表注和表内公式在同一段中连续编号 |
| [图内标注筛选](../packages/core/src/translator/figureNoise.ts) | 根据图注、相邻子图标记与坐标识别碎片。检查无坐标、枚举列表、跨栏图表、图注续段与重复整理的结果 |
| [阅读导航](../packages/zotero-plugin/src/readingNavigation.ts) | 搜索、错误序号、按钮、键盘、预览及一次性返回起点。只读 DOM，不引用网络、模型、剪贴板或文件模块 |
| [复制](../packages/zotero-plugin/src/selectionCopy.ts)、[剪贴板](../packages/zotero-plugin/src/clipboard.ts) | 选区边界、公式和 Markdown 序列化，显式命令后才写入 |
| [原文恢复](../packages/zotero-plugin/src/sourceLookup.ts)、[PDF 定位](../packages/zotero-plugin/src/pdfLocator.ts) | 长段校验、页码和坐标、文本层匹配及回退 |
| [PDF.js 提取](../packages/zotero-plugin/src/pdfjsExtractor.ts)、[MinerU 缓存](../packages/zotero-plugin/src/mineruCache.ts)、[下载](../packages/zotero-plugin/src/mineruDownload.ts) | 获取原文与解析结果。缓存键包含格式版本、解析器、服务地址、解析模型、PDF 内容哈希 |
| [Core 解析](../packages/core/src/parsers)、[结构整理](../packages/core/src/translator/documentRestructure.ts)、[筛选](../packages/core/src/translator/paperContent.ts) | 解析块、物理页、阅读顺序、封面和保留规则。检查内置翻译与 Agent 导出的一致性 |
| [翻译器](../packages/core/src/translator/openaiTranslator.ts)、[思考参数](../packages/core/src/translator/reasoning.ts)、[宿主请求](../packages/zotero-plugin/src/zoteroFetch.ts) | 请求、流式解析、超时、重试、统计、兼容性和取消。诊断走 [脱敏工具](../packages/core/src/diagnostics.ts) |
| [附件存储](../packages/zotero-plugin/src/attachmentStore.ts)、[Markdown 编解码](../packages/core/src/format/markdownCodec.ts) | 确认归属与版本、提交互斥、替换临时文件、索引和笔记保留 |
| [Agent 任务](../packages/zotero-plugin/src/agentWorkflow.ts)、[提示词](../packages/core/src/translator/agentPrompt.ts) | 独立任务路径、源稿与元数据、候选稿校验、完成标记和接收 |
| [本地接口](../packages/zotero-plugin/src/localServer.ts)、[CLI](../packages/cli/src/index.ts) | 目标与权限检查、导入导出、脚本入口。CLI 直接翻译有自己的配置和写入路径 |
| [偏好默认值](../packages/zotero-plugin/addon/prefs.js)、[配置读取](../packages/zotero-plugin/src/prefs.ts)、[设置页](../packages/zotero-plugin/addon/content/preferences.xhtml) | 设置名称、默认值、校验和按服务恢复配置。增改字段时同步核对 [设置页逻辑](../packages/zotero-plugin/src/prefsPane.ts) |

## 📍 阅读器状态约定

- **窗口移动。** 宿主可能在移动标签时复用同一阅读器并重设 `tabID`。用 `readerContext(reader).tabID` 访问插件会话，用当前宿主 ID 查询 `Zotero.Reader`。只迁移同一个阅读器和 PDF。旧版无标签的独立窗口仍有自己的会话键。
- **自动选择 PDF。** 当前窗口、选中标签、阅读器归属和附件身份必须吻合。无明确目标时停止。文献库右键菜单使用回调传入的条目和所属窗口。

1. **分离导航与写回。** 搜索框、箭头、返回和错误公式栏在正文外。鼠标按下时保留正文选区，键盘激活使用原生按钮。避免在文档级拦截搜索快捷键。Ctrl+C、Cmd+C、Ctrl+Insert、Ctrl+Shift+C 的处理需要考虑焦点和输入法状态。
2. **同一面板共享命中序号。** `stepHit` 服务鼠标和键盘，搜索单位是段。使用 TeX 和可读公式两种表示，跳过内部双层渲染。全文渲染创建新节点，`updateBlock` 复用节点时调用 `refresh(article)`，使对应的 WeakMap 项失效。
3. **跳转之前只记一次起点。** `capture()` 读取首个可见段的 ID、相对偏移和滚动值。无命中及后台更新不建立记录。返回时先收起按钮，再按最终布局恢复，锚点消失时限制在当前滚动区间。
4. **隔离读稿和预览。** `beginPreview` 在第一次进入预览时保存正式导航，连续帧不能覆盖。`endPreview` 恢复正式起点。预览中的显式跳转可改变导航游标，临时页面位置不能用作正式稿的返回起点。换文件走 `reset`，销毁走 `destroy`。
5. **区分不同位置。** PDF 物理页、印刷页码、译文段 ID 和搜索序号不能互换。公式按外层包装节点及公式序号定位，不按公式字符串去重。
6. **核对文稿身份。** 显示文稿时同步更新标题与状态标签，提示中只写文件名和可用的附件 Key。跨窗口刷新同时核对 PDF 身份和译文路径。切换条目、关闭面板或新导入后，之前的读取结果不得覆盖当前内容。

## 💾 写入与兼容约定

- PDF 与附件的归属依赖文献库、PDF 关联和已有绑定。同名附件遇到歧义应停止并让用户按编号选择。不要把父条目直接当作唯一 PDF。
- 整篇替换前对照初始版本。局部提交重新读磁盘，核对目标段、锚点、索引与取消状态，保留其他段落的外部编辑。组内任一目标冲突，整组不提交。提交前校验与临时文件替换无法阻止任意外部程序在最后瞬间并发写入。
- Agent 使用任务专属文件。旧任务、缺段、乱序、重复 ID、正式稿有变化和不完整的候选稿不得静默覆盖。索引后的用户笔记与正文分开处理。
- UI 只信任受控的 Markdown 输出。保留 `html: false`、KaTeX `trust: false`、外部网络图片主动加载、按协议过滤链接。新增控件需在宿主 XHTML 中验证，惰性模板解析可能移除表单元素。
- 兼容原有 `zt-meta:v1`、轻量锚点、旧长段摘要和可选 `sourceLength`。改变缓存结构时评估格式版本。不要将用户密钥、原始错误响应、真实文献和下载链接写入测试或提交记录。

## 🧪 测试方法

### 快速验证阅读组件

```powershell
pnpm exec vitest run packages/zotero-plugin/test/readingNavigation.test.ts packages/zotero-plugin/test/selectionCopy.test.ts packages/zotero-plugin/test/markdownPanelView.test.ts
pnpm exec vitest run packages/zotero-plugin/test/attachmentStore.test.ts packages/zotero-plugin/test/agentWorkflow.test.ts
pnpm exec vitest run packages/core/test/release034.test.ts packages/core/test/layout034.test.ts
```

这些是定位问题用的子集，发布前要运行全套。CLI 的回环模拟服务器需能被子进程访问。若遇 `fetch failed`，先核对监听地址、端口和执行环境，保留原断言。

### 文档回归

在完整构建后运行 `pnpm run test:docs`。[协议往返测试](../packages/cli/test/protocolExample.test.ts) 读取协议里的结构化 JSON，在临时目录执行 `assemble`，核对两个 ID、物理页、坐标、原文、公式和 `p=2`。不传 `--push`。[文档检查](../packages/zotero-plugin/test/documentation.test.ts) 覆盖首页、协议和 `docs/` 的相对路径、图片、围栏、JSON、当前版本、XPI 示例和示例表格。含「归档」「历史版本」「实测基线」的章节仍检查路径与语法，跳过旧版本号。

### 在独立 Zotero 实例验证

使用全新测试配置和独立空库，只加载当前交付 XPI 和经过检查的测试辅助插件。测试接收器拦截剪贴板和外部链接，服务绑定本机回环，模型使用固定响应。辅助插件不可装入日常配置。仓库中的 `pnpm test` 不会自动启动 Zotero。

[独立入口](../tools/host/run.py) 使用 Python 3.10+ 标准库和 Node.js。Windows 默认查找 Program Files 下的 Zotero，也可以通过 `ZOTERO_EXE` 或 `--zotero` 指定程序。完整构建一次后，用同一份 XPI 执行以下命令。

```powershell
$xpi = 'packages/zotero-plugin/dist/zotero-md-translate-0.4.0.xpi'
$sha = (Get-FileHash -Algorithm SHA256 -LiteralPath $xpi).Hash
pnpm run check:xpi --sha256 $sha
pnpm run test:host --sha256 $sha --timeout 240
```

- [包检查](../tools/host/verify.py) 核对允许的路径、文件属性、CRC、构建目录、版本和插件 ID。指定 `--sha256` 会先核对预期值。宿主启动前还会核对临时配置中的副本，退出后再次核对两份文件。
- 入口为每次运行新建 profile、data 和 temp，生成一页合成 PDF，启动[本机模拟服务](../tools/host/mock.py)并分配临时端口。仅向本次配置写入[测试辅助插件](../tools/host/bootstrap.js)。辅助插件只在预定的配置和数据目录运行。独立实例以 `-no-remote -headless -offline` 启动，关闭 Zotero 本地 HTTP 服务，直接调用实例内端点。
- 命令输出 `build/zmt-check-*.json` 的具体文件名。核对顶层 `ok`，宿主测试还应核对 `host.ok`、`host.installed` 和 `sha256`。失败时查看 `stage`、已通过步骤以及可用的辅助脚本行号。超时只终止本次启动的实例。报告不保存原始异常、文献内容或命令输出，临时配置和测试库在退出后清理。
- 真实输入法、系统剪贴板和外部服务不在此入口的覆盖范围内。换用其他 Zotero 大版本时应核对内部接口和键盘测试能力。

| 场景 | 验收条件 |
|---|---|
| 导航 | 使用 6 段样本和 600 段长文。0、1、3、200 个命中段，键盘和按钮交替操作，正文不重建。深浅模式、286 像素宽、长标题、目录开关下控件可见 |
| 返回 | 从中段连续跳转 10 次，插删前文、修复和撤销、刷新后返回。锚点存在时误差不超过 3 CSS 像素。删除目标时检查上下边界，另测临时预览和两窗口 |
| 复制和写回 | 划选、菜单关闭、搜索和跳转无写入。明确复制一次，纯文字和 MD 均不带页码或控件。错误公式 3 → 2 → 3 → 0，真实附件保留文末笔记 |
| 文件与 Agent | 主文与附件不串稿，重复操作被拦截，冲突停止，提示词复用，未完成稿不自动接收，正式替换后旧撤销失效 |
| 请求和资源 | SSE 分片、流内错误、非流式、取消、超时、422 降级、429 限流。外部图初次打开、刷新、悬停和点击的新增请求为 0、0、0、1 |
| 生命周期 | 面板与 PDF 标签分别开关 30 次。菜单和按钮不重复，聚焦监听有效且不重复，关闭后无残留调用，独立窗口状态回收 |

### 从旧版升级并验证 CLI

[升级测试](../tools/host/upgrade.py)需要可信的本地旧版安装包，以及能运行旧版的 Zotero。它在新建的临时空库中写入合成 PDF、译文和一条笔记，使用 Zotero 的插件管理器装入候选包，然后重启验证。升级到 Zotero 11 时，默认先在 10 中完成插件升级。加 `--recover` 可先让 11 确认旧插件因不兼容被停用，再从本地安装候选包。两个进程只共享这一次的临时库。

```powershell
python -B tools/host/upgrade.py --previous-xpi $previousXpi --source-zotero $sourceExe --zotero $targetExe --sha256 $sha
```

运行前将 `$previousXpi`、`$sourceExe`、`$targetExe` 分别设为旧包、起始宿主和目标宿主的路径。原地升级插件时可省略 `--source-zotero`。与常规联测分开运行的[升级辅助程序](../tools/host/upgrade.js)会临时开启随机回环端口，使用一次性令牌验证真实 CLI 的状态、搜索、提取、导入、错误令牌和关闭接口，并检查插件禁用、重新启用及笔记保留。结果写入 `build/zmt-upgrade-*.json`。

### v0.4.0 实测基线

Windows x64，Node.js 24.21.0，pnpm 11.23.0。共 38 个测试文件，346 项通过。使用同一个 XPI 完成以下独立宿主测试。各版按支持的窗口和菜单能力执行适用场景。

| Zotero | 通过项数 | 特有检查 |
|---|---:|---|
| 7.0 | 57 | 旧版独立阅读器和取消请求。该版没有新版菜单管理器 |
| 8.0 | 58 | 真实文献库菜单命令、旧版独立阅读器 |
| 9.0 | 58 | 真实文献库菜单命令、旧版独立阅读器 |
| 10.0.11 | 58 | 真实文献库菜单命令、旧版独立阅读器 |
| 11.0 | 61 | 第二个库标签、跨窗移动和回迁、关闭来源窗口后仍可取消任务 |

在 7–10 上用插件管理器从 v0.3.7 升级后重启。另测 10.0.11 到 11.0 的两种顺序，分别先升级插件或先升级宿主。检查旧附件、文末笔记、复制模式、真实回环接口、CLI、禁用再启用。测试库只含合成内容。未覆盖所有补丁版本、macOS、Linux、真实系统输入法和剪贴板、第三方在线服务。

### v0.3.7 实测基线

- 36 个测试文件共 327 项通过。Windows 版 Zotero 10.0.11 独立配置完成 52 项联测。使用同一份 XPI 核对安装前后的哈希。
- 联测使用同一条目下的主文和补充 PDF、独立 PDF 和只读候选稿。覆盖 HTML 表格在 286 像素窄栏的滚动、合并单元格与搜索、双格式复制、定位参数、表内公式修复、局部重译与撤销。异段外部编辑保留，目标冲突时整组停写。
- 图注测试覆盖解析框仅含单幅子图、单个编号邻近多条公式、长公式跨栏和关闭筛选。独立宿主验证翻译预览与最终结果，检查正文公式和图注坐标。另用一篇双栏论文的解析缓存离线核对翻译请求、预览、保存和 Agent 导出。
- 同名附件选择、改名和快速切换使用模拟宿主服务验证。跨平台、真实输入法、同步盘写入竞争及长期内存表现仍待验证。

### v0.3.6 实测基线

- 全仓 31 个测试文件共 275 项通过，含插件 117 项。Windows 版 Zotero 10.0.11 在独立配置完成 42 项联测。以同一份交付 XPI 的哈希核对测试副本。
- 600 段含 1,200 个公式的合成文档中，首次搜索 30.15 ms，随后 11 次中位数 2.75 ms。测量同步事件、匹配和跳转，未计屏幕绘制。长文中段定位误差约 0.52 CSS 像素。单次记录仅作比较参考。
- 未用真实云端密钥、日常文献库或系统剪贴板。中文组合输入用事件模拟，Windows 按键用 Gecko 测试键盘。macOS、Zotero 7–9、第三方划词工具、同步盘竞争与长时内存趋势仍待专项验证。

## 📦 发布清单

1. 同步修改 [插件 package.json](../packages/zotero-plugin/package.json) 和 [manifest](../packages/zotero-plugin/addon/manifest.json) 的版本。保持 ID `zotero-md-translate@local.dev`。检查主页、更新地址与目标发布渠道。
2. 运行全仓构建、类型检查和测试。对完成构建后的脚本检查语法。

```powershell
node --check packages/zotero-plugin/build/addon/bootstrap.js
node --check packages/zotero-plugin/build/addon/prefs.js
node --check packages/zotero-plugin/build/addon/content/scripts/main.js
node --check packages/zotero-plugin/build/addon/content/scripts/prefsPane.js
node --check packages/cli/dist/zmt.mjs
Get-FileHash -Algorithm SHA256 -LiteralPath packages/zotero-plugin/dist/zotero-md-translate-0.4.0.xpi
```

3. 核对 [构建脚本](../packages/zotero-plugin/scripts/build.mjs) 的输出。XPI 根目录应有 `manifest.json`、`bootstrap.js` 和 `prefs.js`，检查 ZIP 的 CRC、路径、权限、XML、PNG、20 个本地 WOFF2 字体及目录逐文件一致性。
4. 启动隔离实例验证实际安装文件，核对哈希。重新打包可能改变 ZIP 时间戳，需重新验证。更新文档、发布记录和下一版清单。打包与向远端发布是独立操作。
5. 在 GitHub 新建 Release 草稿，使用 `vX.Y.Z` 标签，附上验证过的 `zotero-md-translate-X.Y.Z.xpi`，再发布为正式版。GitHub Actions 会自动更新 [updates.json](../updates.json)。请在 [Actions](https://github.com/tgcsjk/zotero-md-translate/actions/workflows/update-manifest.yml) 确认运行成功。
6. 从 [旧版插件实际请求的清单地址](https://raw.githubusercontent.com/tgcsjk/zotero-md-translate/main/updates.json) 读取线上内容。用隔离配置安装旧版，检查更新、安装并重启，核对版本和文件哈希。已安装同版本的用户应收不到重复更新。

### 自动更新清单

[工作流](../.github/workflows/update-manifest.yml) 处理正式发布和预发布转正式版，跳过草稿、预发布和旧版本。[生成脚本](../tools/release/update_manifest.py) 下载本次发布的 XPI，核对 GitHub 的 SHA-256、插件 ID、版本号和更新地址，从包内读取 Zotero 兼容范围。只有清单发生变化时才会向 `main` 提交 `updates.json`。验证失败时保留现有清单。

- 如果附件上传较晚，工作流会自动重试。若仍失败，补齐该版本的附件后，在原运行页面选择 **Re-run failed jobs**，可重新处理该次发布。
- 如需核对最新正式版，在 **Actions → Update Zotero manifest → Run workflow** 选择 `main`。已上线的同版本摘要发生变化时，工作流会报错。需要修改已上线的插件时，请递增版本号并发布新包。
- 通过网页或本机 `gh release` 发布可直接触发。如果以后改用另一个工作流的默认 `GITHUB_TOKEN` 发布，请在发布成功后[显式触发此工作流](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow)。
- 在仓库根目录运行 `python -B -m unittest discover -s tools/release` 可离线测试更新规则。
