# Agent & 本地 HTTP 接口协议（AGENT_PROTOCOL）

本协议使外部 CLI 或 AI Agent 可以与 Zotero 插件共享**完全一致**的单文件 `.zh.md` 格式与条目存储路径。

## 1. 单文件 `.zh.md` 格式规范

```markdown
<!-- zt:b0 -->
# 论文标题的中文译文

<!-- zt:b1 -->
第一段译文，保留公式 $E = mc^2$。

<!-- zt-meta:v1
{"version":1,"coordSpace":"norm1000","createdAt":"2026-12-21T00:00:00.000Z","sourceFile":"paper.pdf","parser":"external-agent","blocks":[{"id":"b0","page":0,"type":"heading","level":1,"bbox":[120,85,880,140],"src":"Original Title"},{"id":"b1","page":0,"type":"text","bbox":[80,210,490,340],"src":"Original paragraph text..."}]}
-->
```

注意事项：
- 每个译文块前单独一行放置 `<!-- zt:<id> -->`。
- 文件末尾放置 `<!-- zt-meta:v1\n<JSON>\n-->`。
- 序列化 JSON 时**必须将所有 `--` 转义为 `\u002d\u002d`**，避免正文或表格中的 `-->` 提前闭合 HTML 注释。
- `bbox` 使用 `[x0, y0, x1, y1]`，坐标系为 `norm1000`（`0..1000`，左上角为原点）。

## 2. Zotero 本地 HTTP 接口（端口 23119）

需开启：
1. Zotero `设置 → 高级 → 允许此计算机上的其他应用程序与 Zotero 通信`
2. 插件 `设置 → MD 译文 → 启用本地 HTTP 接口`

若插件设置中填写了「访问令牌」，请求需携带：
`Authorization: Bearer <token>` 或 `X-ZMT-Token: <token>`。

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/zmt/status` | 返回插件状态、配置摘要以及当前阅读器正在打开的 PDF 信息 |
| `GET` | `/zmt/items?q=<关键词>&limit=20` | 搜索文献库中带 PDF 的条目及译文存在状态 |
| `GET`/`POST` | `/zmt/extract` | 提取指定或当前 PDF 的 `SourceBlock[]`（参数：`itemKey` / `pdfPath` / `parser`: `mineru` 或 `pdfjs`） |
| `POST` | `/zmt/translate` | 调用插件内置流水线翻译目标文献并保存附件（参数：`itemKey` / `pdfPath` / `force` / `createIfMissing`） |
| `POST` | `/zmt/import` | 导入外部生成好的 `markdown` 或结构化 `blocks`，自动挂载/覆盖 `.zh.md` 附件并实时刷新分屏 |

通过 Zotero 的 `/zmt/extract` 和 `/zmt/translate` 使用 MinerU 时，默认复用本地解析缓存。要重新提交 PDF，可在请求体中传入 `"refreshParse": true`，GET 提取接口可使用 `refreshParse=true`。翻译接口的 `force` 控制是否覆盖已有译文附件，解析缓存由 `refreshParse` 单独控制。

### `POST /zmt/import` 请求体示例

```json
{
  "itemKey": "ABCD1234",
  "pdfPath": "D:\\Papers\\attention.pdf",
  "createIfMissing": true,
  "title": "Attention Is All You Need",
  "replaceExisting": true,
  "openSplitView": true,
  "blocks": [
    {
      "id": "b0",
      "page": 0,
      "type": "heading",
      "level": 1,
      "bbox": [120, 85, 880, 140],
      "src": "Attention Is All You Need",
      "translated": "注意力机制就是你所需要的一切"
    }
  ]
}
```

也可以直接传递已按规范序列化的 `markdown` 字段（二选一）。

## 3. Agent 典型直译流程

1. 获取目标：`zmt status` 或 `zmt items "<关键词>"`
2. 提取段落块与坐标：`zmt extract paper.pdf --out blocks.json`
3. Agent 逐块翻译为中文，补充 `translated` 字段生成 `translated-blocks.json`
4. 组装并推回 Zotero：`zmt assemble --blocks translated-blocks.json --pdf paper.pdf --push`
5. 切回 Zotero 阅读器即可看到左右分屏与划词定位。
