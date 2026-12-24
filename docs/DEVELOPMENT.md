# Zotero MD Translate 开发与回归指南

[项目首页](../README.md) · [用户指南](USER_GUIDE.md) · [接口与文件格式](../AGENT_PROTOCOL.md) · [版本记录](https://github.com/tgcsjk/zotero-md-translate/releases)

## 🛠️ 构建工作区

这是 pnpm 管理的 TypeScript 工作区。根 [package.json](../package.json) 指定 pnpm 11.23.0。本次在 Windows、Node.js 22.18.0 下验证。根工作区、Core 和 CLI 的版本号与 XPI 的发行版本分开管理。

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

插件打包脚本会重建 `build/addon` 并写入同版本的 XPI。保留待回退的原始文件和哈希。Git 默认忽略 `build/`、`dist/`、`*.xpi`、生成的 `generatedStyles.ts` 及本机交接文件。发布时另行提供安装包。

## 🧩 模块与职责

| 入口 | 职责与修改边界 |
|---|---|
| [插件引导](../packages/zotero-plugin/addon/bootstrap.js)、[主入口](../packages/zotero-plugin/src/main.ts) | 注册资源、设置页、阅读器控制器和本地端点，关闭时释放 |
| [阅读器控制器](../packages/zotero-plugin/src/readerController.ts) | 开关、任务、文档版本、选区跟随、重译、修复、撤销和跨窗口同步 |
| [分屏管理](../packages/zotero-plugin/src/splitPanelManager.ts) | 每个阅读器会话一份视图和拖动状态，独立窗口拥有自己的身份 |
| [面板](../packages/zotero-plugin/src/markdownPanelView.ts)、[样式](../packages/zotero-plugin/addon/content/panel.css) | Shadow DOM、Markdown、KaTeX、正文范围、菜单、位置读取与恢复。修改 CSS 后重新构建以更新内联样式 |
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

1. **分离导航与写回。** 搜索框、箭头、返回和错误公式栏在正文外。鼠标按下时保留正文选区，键盘激活使用原生按钮。避免在文档级拦截搜索快捷键。Ctrl+C、Cmd+C、Ctrl+Insert、Ctrl+Shift+C 的处理需要考虑焦点和输入法状态。
2. **同一面板共享命中序号。** `stepHit` 服务鼠标和键盘，搜索单位是段。使用 TeX 和可读公式两种表示，跳过内部双层渲染。全文渲染创建新节点，`updateBlock` 复用节点时调用 `refresh(article)`，使对应的 WeakMap 项失效。
3. **跳转之前只记一次起点。** `capture()` 读取首个可见段的 ID、相对偏移和滚动值。无命中及后台更新不建立记录。返回时先收起按钮，再按最终布局恢复，锚点消失时限制在当前滚动区间。
4. **隔离读稿和预览。** `beginPreview` 在第一次进入预览时保存正式导航，连续帧不能覆盖。`endPreview` 恢复正式起点。预览中的显式跳转可改变导航游标，临时页面位置不能用作正式稿的返回起点。换文件走 `reset`，销毁走 `destroy`。
5. **区分不同位置。** PDF 物理页、印刷页码、译文段 ID 和搜索序号不能互换。公式按外层包装节点及公式序号定位，不按公式字符串去重。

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

### 在独立 Zotero 实例验证

使用全新测试配置和独立空库，只加载当前交付 XPI 和经过检查的测试辅助插件。测试接收器拦截剪贴板和外部链接，服务绑定本机回环，模型使用固定响应。辅助插件不可装入日常配置。仓库中的 `pnpm test` 不会自动启动 Zotero。

| 场景 | 验收条件 |
|---|---|
| 导航 | 使用 6 段样本和 600 段长文。0、1、3、200 个命中段，键盘和按钮交替操作，正文不重建。深浅模式、286 像素宽、长标题、目录开关下控件可见 |
| 返回 | 从中段连续跳转 10 次，插删前文、修复和撤销、刷新后返回。锚点存在时误差不超过 3 CSS 像素。删除目标时检查上下边界，另测临时预览和两窗口 |
| 复制和写回 | 划选、菜单关闭、搜索和跳转无写入。明确复制一次，纯文字和 MD 均不带页码或控件。错误公式 3 → 2 → 3 → 0，真实附件保留文末笔记 |
| 文件与 Agent | 主文与附件不串稿，重复操作被拦截，冲突停止，提示词复用，未完成稿不自动接收，正式替换后旧撤销失效 |
| 请求和资源 | SSE 分片、流内错误、非流式、取消、超时、422 降级、429 限流。外部图初次打开、刷新、悬停和点击的新增请求为 0、0、0、1 |
| 生命周期 | 面板与 PDF 标签分别开关 30 次。菜单和按钮不重复，聚焦监听有效且不重复，关闭后无残留调用，独立窗口状态回收 |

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
Get-FileHash -Algorithm SHA256 -LiteralPath packages/zotero-plugin/dist/zotero-md-translate-0.3.6.xpi
```

3. 核对 [构建脚本](../packages/zotero-plugin/scripts/build.mjs) 的输出。XPI 根目录应有 `manifest.json`、`bootstrap.js` 和 `prefs.js`，检查 ZIP 的 CRC、路径、权限、XML、PNG、20 个本地 WOFF2 字体及目录逐文件一致性。
4. 启动隔离实例验证实际安装文件，核对哈希。重新打包可能改变 ZIP 时间戳，需重新验证。更新文档、发布记录和下一版清单。打包与向远端发布是独立操作。
