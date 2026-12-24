import {
  redactDiagnostic,
  assembleZmtFromTranslatedBlocks,
  isReasoningEffort,
  MinerUCloudParser,
  OpenAITranslator,
  parseZmtMarkdown,
  translatePdfToZmtDocument,
  type ReasoningEffort,
  type SourceBlock,
  type TranslatedBlock,
} from '@zmt/core';
import fs from 'node:fs';
import path from 'node:path';

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  return {
    command: positionals.shift() ?? 'help',
    positionals,
    flags,
  };
}

function flagStr(flags: Record<string, string | boolean>, key: string, envKey?: string, fallback = ''): string {
  const val = flags[key];
  if (typeof val === 'string') return val;
  if (envKey && process.env[envKey]) return process.env[envKey]!;
  return fallback;
}

function flagBool(flags: Record<string, string | boolean>, key: string): boolean {
  const val = flags[key];
  if (val === true) return true;
  if (typeof val === 'string') return val === 'true' || val === '1';
  return false;
}

function printHelp(): void {
  console.log(`zmt — Zotero MD Translate CLI & Agent 工具

用法:
  zmt <command> [options]

命令:
  status                         检查 Zotero 本地接口状态及当前打开的文献
  items <query>                  搜索 Zotero 文献库中有 PDF 的条目
  extract <source>               提取 PDF 的结构化段落块与 norm1000 坐标
  translate <pdfPath>            使用 MinerU v4 + OpenAI 兼容 API 翻译 PDF 为 .zh.md
  assemble --blocks <jsonPath>   将已翻译的 blocks JSON 组装为标准单文件 .zh.md
  import <mdPath>                将 .zh.md 导入 Zotero 对应条目并刷新分屏

常用参数:
  --url <url>                    Zotero 本地地址 (默认: ZMT_ZOTERO_URL 或 http://127.0.0.1:23119)
  --token <token>                Zotero 本地接口访问令牌 (默认: ZMT_LOCAL_TOKEN)
  --item-key <key>               目标 Zotero 条目 key
  --pdf <path>                   目标本地 PDF 路径
  --create-if-missing            若 Zotero 中尚无该 PDF，自动导入并挂载
  --out <path>                   输出文件路径
  --push                         完成 translate/assemble 后自动推送回 Zotero
  --parser <mineru|zotero-pdfjs> extract 使用的解析器 (默认: mineru)
  --mineru-token <token>         MinerU API Token (默认: MINERU_API_TOKEN)
  --mineru-url <url>             MinerU Base URL (默认: https://mineru.net)
  --model-version <vlm|pipeline> MinerU 模型版本 (默认: vlm)
  --llm-url <url>                OpenAI 兼容 Base URL (默认: OPENAI_BASE_URL)
  --llm-key <key>                OpenAI 兼容 API Key (默认: OPENAI_API_KEY)
  --llm-model <model>            翻译模型名 (默认: OPENAI_MODEL 或 gpt-4o-mini)
  --reasoning-effort <level>     思考强度 auto|minimal|low|medium|high (默认: minimal)
  --timeout <seconds>            响应空闲超时秒数 15-1800 (默认: 120)
  --target-lang <lang>           目标语言 (默认: 简体中文)
  --title <title>                文献标题（用于翻译上下文、元数据或新建条目）
  --journal <name>               文献的期刊或出版物名称
  --prompt <text>                补充术语和文风要求
  --small-batches                用小批量翻译，适合输出较短的模型
  --no-content-filter            翻译包括作者和参考文献在内的所有文本
  --no-cover-filter              不过滤 IOPscience / ResearchGate 等下载封面页
  --no-open                      导入后不自动打开阅读器分屏
  --help                         显示本帮助信息
`);
}

function buildHeaders(token: string, hasJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (hasJsonBody) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function zoteroRequest(
  baseUrl: string,
  route: string,
  options: { method?: string; token?: string; body?: unknown }
): Promise<unknown> {
  const url = `${baseUrl.replace(/\/+$/, '')}${route}`;
  const hasBody = options.body !== undefined;
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers: buildHeaders(options.token ?? '', hasBody),
    body: hasBody ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep raw text
  }
  if (!res.ok) {
    throw new Error(`Zotero API ${route} failed (${res.status}): ${typeof parsed === 'string' ? parsed : JSON.stringify(parsed)}`);
  }
  return parsed;
}

async function pushMarkdownToZotero(params: {
  baseUrl: string;
  token: string;
  markdown: string;
  itemKey?: string;
  pdfPath?: string;
  createIfMissing?: boolean;
  title?: string;
  fileName?: string;
  openSplitView?: boolean;
}): Promise<unknown> {
  return zoteroRequest(params.baseUrl, '/zmt/import', {
    method: 'POST',
    token: params.token,
    body: {
      itemKey: params.itemKey || undefined,
      pdfPath: params.pdfPath ? path.resolve(params.pdfPath) : undefined,
      createIfMissing: params.createIfMissing,
      title: params.title || undefined,
      fileName: params.fileName || undefined,
      markdown: params.markdown,
      openSplitView: params.openSplitView !== false,
    },
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.help || args.flags.h || args.command === 'help' || args.command === '--help') {
    printHelp();
    return;
  }

  const zoteroUrl = flagStr(args.flags, 'url', 'ZMT_ZOTERO_URL', 'http://127.0.0.1:23119');
  const zoteroToken = flagStr(args.flags, 'token', 'ZMT_LOCAL_TOKEN', '');

  switch (args.command) {
    case 'status': {
      const data = await zoteroRequest(zoteroUrl, '/zmt/status', { token: zoteroToken });
      console.log(JSON.stringify(data, null, 2));
      return;
    }

    case 'items': {
      const q = args.positionals.join(' ').trim();
      const limit = flagStr(args.flags, 'limit', undefined, '20');
      const sp = new URLSearchParams();
      if (q) sp.set('q', q);
      sp.set('limit', limit);
      const data = await zoteroRequest(zoteroUrl, `/zmt/items?${sp.toString()}`, { token: zoteroToken });
      console.log(JSON.stringify(data, null, 2));
      return;
    }

    case 'extract': {
      const source = args.positionals[0] || '';
      const parserChoice = flagStr(args.flags, 'parser', undefined, 'mineru').toLowerCase();
      const outPath = flagStr(args.flags, 'out');
      const itemKey = flagStr(args.flags, 'item-key');

      let result: unknown;
      if (parserChoice === 'zotero-pdfjs' || parserChoice === 'pdfjs') {
        result = await zoteroRequest(zoteroUrl, '/zmt/extract', {
          method: 'POST',
          token: zoteroToken,
          body: {
            parser: 'pdfjs',
            itemKey: itemKey || undefined,
            pdfPath: source && fs.existsSync(source) ? path.resolve(source) : undefined,
          },
        });
      } else {
        if (!source) {
          throw new Error('extract requires a PDF file path (or use --parser zotero-pdfjs).');
        }
        const absPdf = path.resolve(source);
        const mineruToken = flagStr(args.flags, 'mineru-token', 'MINERU_API_TOKEN');
        if (!mineruToken) {
          // Delegate to Zotero plugin's configured MinerU token if none passed to CLI
          result = await zoteroRequest(zoteroUrl, '/zmt/extract', {
            method: 'POST',
            token: zoteroToken,
            body: { parser: 'mineru', pdfPath: absPdf, itemKey: itemKey || undefined },
          });
        } else {
          const pdfBytes = new Uint8Array(fs.readFileSync(absPdf));
          const parser = new MinerUCloudParser({
            apiToken: mineruToken,
            baseUrl: flagStr(args.flags, 'mineru-url', 'MINERU_BASE_URL', 'https://mineru.net'),
            modelVersion: flagStr(args.flags, 'model-version', undefined, 'vlm'),
          });
          const blocks: SourceBlock[] = await parser.parse({
            pdfBytes,
            fileName: path.basename(absPdf),
            onProgress: (ev) => console.error(redactDiagnostic(`[extract] ${ev.message}`, [mineruToken, zoteroToken])),
          });
          result = {
            ok: true,
            parser: parser.name,
            sourceFile: path.basename(absPdf),
            pdfPath: absPdf,
            blockCount: blocks.length,
            blocks,
          };
        }
      }

      const json = JSON.stringify(result, null, 2);
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), json, 'utf8');
        console.error(`[extract] Wrote ${path.resolve(outPath)}`);
      } else {
        console.log(json);
      }
      return;
    }

    case 'translate': {
      const pdfInput = args.positionals[0];
      if (!pdfInput) throw new Error('translate requires a PDF path.');
      const absPdf = path.resolve(pdfInput);
      const mineruToken = flagStr(args.flags, 'mineru-token', 'MINERU_API_TOKEN');
      const llmUrl = flagStr(args.flags, 'llm-url', 'OPENAI_BASE_URL', 'https://api.openai.com/v1');
      const llmKey = flagStr(args.flags, 'llm-key', 'OPENAI_API_KEY');
      const llmModel = flagStr(args.flags, 'llm-model', 'OPENAI_MODEL', 'gpt-4o-mini');
      const targetLang = flagStr(args.flags, 'target-lang', undefined, '简体中文');
      const title = flagStr(args.flags, 'title');
      const outPath =
        flagStr(args.flags, 'out') || absPdf.replace(/\.pdf$/i, '') + '.zh.md';

      if (!mineruToken) {
        throw new Error('MINERU_API_TOKEN (or --mineru-token) is required for CLI translate.');
      }

      const pdfBytes = new Uint8Array(fs.readFileSync(absPdf));
      const parser = new MinerUCloudParser({
        apiToken: mineruToken,
        baseUrl: flagStr(args.flags, 'mineru-url', 'MINERU_BASE_URL', 'https://mineru.net'),
        modelVersion: flagStr(args.flags, 'model-version', undefined, 'vlm'),
      });
      const rawEffort = flagStr(args.flags, 'reasoning-effort', undefined, 'minimal').trim();
      const reasoningEffort: ReasoningEffort = isReasoningEffort(rawEffort) ? rawEffort : 'minimal';
      const rawTimeout = Number(flagStr(args.flags, 'timeout', undefined, '120'));
      const timeoutSec = Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(1800, Math.max(15, Math.round(rawTimeout)))
        : 120;
      const translator = new OpenAITranslator({
        baseUrl: llmUrl,
        apiKey: llmKey,
        model: llmModel,
        targetLang,
        reasoningEffort,
        timeoutMs: timeoutSec * 1000,
        translationMode: flagBool(args.flags, 'small-batches') ? 'small' : 'auto',
        translationPrompt: flagStr(args.flags, 'prompt'),
        filterNonContent: !flagBool(args.flags, 'no-content-filter'),
        filterCoverPage: !flagBool(args.flags, 'no-cover-filter'),
      });

      const doc = await translatePdfToZmtDocument({
        pdfBytes,
        fileName: path.basename(absPdf),
        parser,
        translator,
        paper: { title, journal: flagStr(args.flags, 'journal') },
        meta: {
          title: title || undefined,
          model: llmModel,
          targetLang,
        },
        onProgress: (ev) => console.error(redactDiagnostic(`[translate] ${ev.message}`, [mineruToken, zoteroToken])),
      });

      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(path.resolve(outPath), doc.markdown, 'utf8');
      console.error(`[translate] Wrote ${path.resolve(outPath)} (${doc.blocks.length} blocks)`);

      if (flagBool(args.flags, 'push')) {
        const res = await pushMarkdownToZotero({
          baseUrl: zoteroUrl,
          token: zoteroToken,
          markdown: doc.markdown,
          itemKey: flagStr(args.flags, 'item-key'),
          pdfPath: flagStr(args.flags, 'pdf') || absPdf,
          createIfMissing: flagBool(args.flags, 'create-if-missing'),
          title,
          openSplitView: !flagBool(args.flags, 'no-open'),
        });
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(JSON.stringify({ ok: true, outPath: path.resolve(outPath), blockCount: doc.blocks.length }, null, 2));
      }
      return;
    }

    case 'assemble': {
      const blocksPath = flagStr(args.flags, 'blocks');
      if (!blocksPath) throw new Error('assemble requires --blocks <jsonPath>.');
      const raw = JSON.parse(fs.readFileSync(path.resolve(blocksPath), 'utf8')) as
        | TranslatedBlock[]
        | { blocks: TranslatedBlock[]; meta?: Record<string, unknown>; title?: string; sourceFile?: string; parser?: string };

      const blocks = Array.isArray(raw) ? raw : raw.blocks;
      if (!Array.isArray(blocks) || blocks.length === 0) {
        throw new Error('Blocks JSON must be a non-empty array or an object with a "blocks" array.');
      }
      const metaObj = Array.isArray(raw) ? {} : (raw.meta ?? {});
      const pdfPath = flagStr(args.flags, 'pdf') || (typeof metaObj.pdfPath === 'string' ? metaObj.pdfPath : '');
      const title =
        flagStr(args.flags, 'title') ||
        (!Array.isArray(raw) && raw.title ? raw.title : undefined) ||
        (typeof metaObj.title === 'string' ? metaObj.title : undefined);
      const sourceFile =
        (!Array.isArray(raw) && raw.sourceFile ? raw.sourceFile : undefined) ||
        (typeof metaObj.sourceFile === 'string' ? metaObj.sourceFile : undefined) ||
        (pdfPath ? path.basename(pdfPath) : undefined);

      const doc = assembleZmtFromTranslatedBlocks(blocks, {
        title,
        sourceFile,
        parser: (!Array.isArray(raw) && raw.parser ? raw.parser : undefined) || (typeof metaObj.parser === 'string' ? metaObj.parser : 'external-agent'),
        model: typeof metaObj.model === 'string' ? metaObj.model : undefined,
        targetLang: flagStr(args.flags, 'target-lang', undefined, typeof metaObj.targetLang === 'string' ? metaObj.targetLang : '简体中文'),
      });

      const outPath = flagStr(args.flags, 'out');
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), doc.markdown, 'utf8');
        console.error(`[assemble] Wrote ${path.resolve(outPath)} (${doc.blocks.length} blocks)`);
      }

      if (flagBool(args.flags, 'push')) {
        const res = await pushMarkdownToZotero({
          baseUrl: zoteroUrl,
          token: zoteroToken,
          markdown: doc.markdown,
          itemKey: flagStr(args.flags, 'item-key'),
          pdfPath: pdfPath || undefined,
          createIfMissing: flagBool(args.flags, 'create-if-missing'),
          title,
          fileName: outPath ? path.basename(outPath) : undefined,
          openSplitView: !flagBool(args.flags, 'no-open'),
        });
        console.log(JSON.stringify(res, null, 2));
      } else if (!outPath) {
        process.stdout.write(doc.markdown);
      } else {
        console.log(JSON.stringify({ ok: true, outPath: path.resolve(outPath), blockCount: doc.blocks.length }, null, 2));
      }
      return;
    }

    case 'import': {
      const mdPath = args.positionals[0];
      if (!mdPath) throw new Error('import requires a .zh.md file path.');
      const absMd = path.resolve(mdPath);
      const markdown = fs.readFileSync(absMd, 'utf8');
      const parsed = parseZmtMarkdown(markdown);
      const pdfPath = flagStr(args.flags, 'pdf');
      const itemKey = flagStr(args.flags, 'item-key');
      const title = flagStr(args.flags, 'title') || parsed.meta.title;

      const res = await pushMarkdownToZotero({
        baseUrl: zoteroUrl,
        token: zoteroToken,
        markdown,
        itemKey: itemKey || undefined,
        pdfPath: pdfPath || undefined,
        createIfMissing: flagBool(args.flags, 'create-if-missing'),
        title,
        fileName: path.basename(absMd),
        openSplitView: !flagBool(args.flags, 'no-open'),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    default:
      throw new Error(`Unknown command: ${args.command}. Run "zmt --help" for usage.`);
  }
}

main().catch((err) => {
  const { flags } = parseArgs(process.argv.slice(2));
  console.error('[zmt error] ' + redactDiagnostic(err, [
    flagStr(flags, 'llm-key', 'OPENAI_API_KEY'), flagStr(flags, 'mineru-token', 'MINERU_API_TOKEN'),
    flagStr(flags, 'token', 'ZMT_LOCAL_TOKEN'),
  ]));
  process.exit(1);
});
