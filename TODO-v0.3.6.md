# zotero-md-translate · v0.3.6 开发清单

**已归档，2026-12-24。** C5、C6 已完成。Windows 版 Zotero 10.0.11 独立测试库的 42 项联测与全仓 275 项自动化测试均通过。交付包 SHA-256 为 `ce38142395cf28e12165754de6355bb9459f9b53aec4abac070a43d8ea548606`。后续从 [v0.3.7 清单](TODO-v0.3.7.md) 开始。

阅读位置实测采用 600 段、1,200 个公式的合成文档。中段返回误差约 0.52 CSS 像素，原段删除后滚动值正确限制在边界。键盘用 Gecko 测试键盘，组合输入由事件模拟，剪贴板写入由测试接收器计数。下列勾选只覆盖本地具备条件的测试。

## 0　基线和范围

- [x] 先读 [README](README.md)、[上一版验收项](TODO-v0.3.5.md)、[文件与 Agent 协议](AGENT_PROTOCOL.md)。运行 `git status -sb`。当前本地工作区保留了前几版未提交的文件，包含 `readingNavigation.ts`、`sourceLookup.ts`、`diagnostics.ts` 及相关测试。保留这些改动。
- [x] 确认 [插件版本](packages/zotero-plugin/package.json) 与 [manifest](packages/zotero-plugin/addon/manifest.json) 均为 `0.3.5`。先保留 `packages/zotero-plugin/dist/zotero-md-translate-0.3.5.xpi` 原件。其 SHA-256 为 `0d4ff1f515e7bb202d1b10971af35f72770812a75baa5285f9e4f30771d0e0bf`。同版本重新构建会覆盖同名包，时间戳也可能改变哈希。
- [x] 运行类型检查和全仓测试。基线为 31 个测试文件、267 项用例。CLI 集成测试需要本机回环连接。先验证现有功能，再为下述交互编写能复现缺口的用例。
- [x] 使用独立测试库、虚构密钥、合成 PDF、离线公式与模拟接口。保留现有附件读写、解析、翻译、模型选择、候选稿协议、缓存、CLI 和插件 ID，避免新增全局快捷键。日常文献库和系统剪贴板不作为自动测试目标。

## C5　鼠标也能在搜索结果间跳转

入口为 [readingNavigation.ts](packages/zotero-plugin/src/readingNavigation.ts) 的 `selectHit`、`keydown` 和 `destroy`，[markdownPanelView.ts](packages/zotero-plugin/src/markdownPanelView.ts) 的 `searchBox`，以及 [panel.css](packages/zotero-plugin/addon/content/panel.css) 的 `.zmt-search-box`。用 [readingNavigation.test.ts](packages/zotero-plugin/test/readingNavigation.test.ts) 的 6 段样本扩展测试。

- [x] 把 Enter 与 Shift+Enter 的循环逻辑提取成面板内共用方法，已有输入法及焦点判断留在键盘入口。按钮和键盘维护同一个当前序号。
- [x] 在搜索框旁增加有明确名称的「上一段」「下一段」按钮或箭头。空查询时隐藏，无结果时禁用，有一个结果时允许再次定位。支持键盘聚焦和可见焦点，鼠标点击不破坏正文选区。
- [x] 控件始终在正文外。286 像素窄栏、深浅两种主题、目录开合、长标题、公式报错栏可见时，仍能看清计数和搜索文本。需要换行时保持可读，避免遮住关闭按钮。
- [x] 验证 0、1、3、200 个命中段。点击下一段、Shift+Enter、点击上一段和 Enter 交替操作，首尾循环正确。中文组合输入、Esc 清空、局部重译、撤销和同路径刷新后同步计数。按钮每次点击只移动一次。
- [x] 验证搜索框 Ctrl+C、正文 Ctrl+C、Ctrl+Insert、Ctrl+Shift+C 和右键双格式复制的归属。按段高亮、上下标、公式、图片按需加载保持不变。

## C6　从搜索或错误公式返回原阅读位置

入口为 [markdownPanelView.ts](packages/zotero-plugin/src/markdownPanelView.ts) 的 `readingPosition`、`findBlockArticle`、`showDocument`、`showPartialBlocks` 和 [readingNavigation.ts](packages/zotero-plugin/src/readingNavigation.ts) 中的跳转回调。当前回调在滚动之后执行，保存起点需在第一次滚动之前获取位置。

- [x] 保存一份面板内的临时位置，沿用 `{ id, offset, scroll }`。首次有效搜索或公式跳转前记录原位置，随后连续输入、上下切换和公式定位不覆盖起点。无命中和后台更新不建立记录。
- [x] 有记录时才显示「返回阅读处」按钮。主动点击后按段 ID 和偏移恢复，原段已删除时把旧滚动值限制在当前可滚动范围。成功后清除记录。保留查询与高亮，清空搜索不得自动滚回。
- [x] 同路径刷新保留起点。切换 PDF、关闭面板、销毁独立窗口时清除。明确区分临时预览和已保存文稿，取消预览后不得把临时段 ID 套到正式文档。沿用当前预览取消恢复规则，避免返回动作被延迟刷新覆盖。
- [x] 不新增全局 Esc、Alt+方向键或鼠标侧键拦截。返回只改变译文滚动位置，不更改 PDF 页码、选区、附件、偏好设置或 Agent 状态。
- [x] 测试用 600 段文档从中段出发，连续跳转 10 次，期间插入或删除上方段落、修复公式、撤销并刷新。原段仍在时回到原段，偏移误差不超过 3 CSS 像素。验证首尾边界、目标被删、无结果、不同窗口及重复关闭。

## 共同回归

| 范围 | 验收条件 |
|---|---|
| D0 复制 | 划选、跨段、选公式、打开再关闭菜单、所有导航操作均为 0 次主动复制。明确复制操作各写入一次，内容不带控制栏。 |
| A1–A4 文件和 Agent | 主文与补充材料隔离。批量写回遇冲突整组停止，异段外部编辑与索引后笔记保留。重入拦截、撤销、未完成候选稿拒收、整篇替换后旧撤销失效。 |
| A5–A9 与 C1–C2 | 单位、数字、DOI/PACS、凭据隔离、API 参数与路径检查、刷新失败不重译、提示词原样复用和阅读位置恢复。 |
| B1–B4 | 长原文恢复、三页连续正文、封面、混栏、旋转、无文本页。PDF 标签与面板各开关 30 次，聚焦回读一次，关闭后零次，独立窗口互不影响。 |
| B5–B8 | 流式与非流式、超时取消、限流拒参、待补译、脱敏继续通过。外部图打开、刷新、悬停、点击请求增量为 0、0、0、1。 |
| C3–C4 | 三处错误经修复、撤销、批量处理为 3 → 2 → 3 → 0。相同错误逐个定位。搜索 6 段命中 3 段，支持 TeX、希腊符号、上下标、表格和多行公式。600 段样本分别记录首查和后续查询耗时。 |
| C5–C6 | 两窗口各自输入、点击、返回，不串状态。跳转期间模型请求、外部图片请求、剪贴板写入和附件提交均为零。 |

## 构建与交付

- [x] 更新插件包和 manifest 到 `0.3.6`，保留根工作区版本。更新 README 和本清单，生成 `TODO-v0.3.7.md`。
- [x] 在根目录执行下列命令。记录任何失败原因，修复后重新验证。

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
Get-FileHash -Algorithm SHA256 -LiteralPath packages/zotero-plugin/dist/zotero-md-translate-0.3.6.xpi
```

- [x] 核对 ZIP 的 CRC、条目路径、插件 ID、版本、图标、偏好页和 20 个离线字体。逐个比对构建目录文件。测试辅助插件、日志、密钥和文献不进入安装包。
- [x] 用交付 XPI 在独立 Zotero 配置联测并核对哈希。v0.3.5 通过 36 项宿主检查，使用 Windows 版 Zotero 10.0.11。报告中区分自动化、实机和未测项目。保留上一版原包，不向远端发布。

## 待有测试条件时补充

- [ ] 用脱敏的真实多语言 Letter、双栏混排、四方向旋转 PDF 和扫描件补充定位对照。记录文本、页码和框各自是否正确。
- [ ] 在可用的 macOS、Zotero 7–9 和实际中文输入法下验证快捷键与焦点。系统剪贴板、划词扩展、同步盘竞争和长时间内存曲线另行记录。
- [ ] 在线厂商验证只使用获准的测试地址与预算。使用无敏感信息的样例，不更改已有档案。
