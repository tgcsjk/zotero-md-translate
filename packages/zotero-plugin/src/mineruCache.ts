import { MINERU_PARSER_NAME, normalizeMinerUBaseUrl, type ParsePdfInput, type SourceBlock } from '@zmt/core';
import { strToU8 } from 'fflate';
import { getHostWindow } from './runtimeCompat';
import type { PluginConfig } from './prefs';

// Bump when the normalized SourceBlock format or extraction rules become incompatible.
const VERSION = 1;
const CACHE_FILE = /^mineru-v\d+-[0-9a-f]{64}\.json$/;
const BLOCK_TYPES = new Set(['heading', 'text', 'equation', 'table', 'figure_caption', 'list', 'code', 'footnote', 'other']);
const ROLES = new Set(['running', 'author', 'affiliation', 'reference', 'metadata']);

function cacheDirectory(): string {
  const profile = PathUtils.profileDir || Services.dirsvc.get('ProfD', Components.interfaces.nsIFile).path;
  return PathUtils.join(profile, 'zmt-mineru-cache');
}

export async function clearMinerUCache(): Promise<number> {
  const dir = cacheDirectory();
  if (!(await IOUtils.exists(dir))) return 0;
  let count = 0;
  for (const file of await IOUtils.getChildren(dir)) {
    if (!CACHE_FILE.test(PathUtils.filename(file))) continue;
    await IOUtils.remove(file, { ignoreAbsent: true });
    count++;
  }
  return count;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle ?? getHostWindow()?.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto unavailable');
  const digest = await subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
}

async function cacheKey(pdf: Uint8Array, cfg: PluginConfig): Promise<string> {
  // Use the same bytes as the upload, not a path, timestamp, attachment ID or model key.
  const inputs = [
    VERSION, MINERU_PARSER_NAME, normalizeMinerUBaseUrl(cfg.mineruBaseUrl),
    cfg.mineruModelVersion, await sha256(pdf),
  ];
  return sha256(strToU8(JSON.stringify(inputs)));
}

function validBlocks(blocks: unknown): blocks is SourceBlock[] {
  return Array.isArray(blocks) && blocks.length > 0 && blocks.every((b, index) =>
    b && b.id === 'b' + index && typeof b.src === 'string' && b.src.trim() &&
    Number.isInteger(b.page) && b.page >= 0 && BLOCK_TYPES.has(b.type) &&
    (b.role === undefined || ROLES.has(b.role)) &&
    (b.level === undefined || (Number.isInteger(b.level) && b.level >= 1 && b.level <= 6)) &&
    (b.bbox === undefined || (Array.isArray(b.bbox) && b.bbox.length === 4 &&
      b.bbox.every((n: unknown) => typeof n === 'number' && n >= 0 && n <= 1000)))
  );
}

export async function readCachedMinerUBlocks(
  cfg: PluginConfig,
  pdfBytes: Uint8Array
): Promise<SourceBlock[] | null> {
  if (!cfg.cacheMinerU || !pdfBytes || pdfBytes.byteLength === 0) return null;
  try {
    const key = await cacheKey(pdfBytes, cfg);
    const file = PathUtils.join(cacheDirectory(), 'mineru-v' + VERSION + '-' + key + '.json');
    if (!(await IOUtils.exists(file))) return null;
    const entry = JSON.parse(await IOUtils.readUTF8(file));
    if (entry?.version === VERSION && entry.key === key && validBlocks(entry.blocks)) {
      return entry.blocks;
    }
    return null;
  } catch {
    return null;
  }
}

export async function parseWithMinerUCache(
  cfg: PluginConfig,
  input: ParsePdfInput,
  refresh: boolean,
  parse: () => Promise<SourceBlock[]>
): Promise<SourceBlock[]> {
  const report = (message: string) => input.onProgress?.({ stage: 'parsing', message });
  const checkActive = () => {
    if (input.signal?.aborted) throw new Error('Operation aborted');
  };
  checkActive();
  if (!cfg.cacheMinerU) return parse();

  let key: string;
  let file: string;
  try {
    key = await cacheKey(input.pdfBytes, cfg);
    file = PathUtils.join(cacheDirectory(), 'mineru-v' + VERSION + '-' + key + '.json');
  } catch {
    checkActive();
    report('本地解析缓存不可用，本次将直接使用 MinerU。');
    return parse();
  }
  checkActive();
  if (refresh) {
    report('已选择强制重新解析，跳过本地 MinerU 缓存。');
  } else {
    let hit: SourceBlock[] | undefined;
    try {
      if (await IOUtils.exists(file)) {
        const entry = JSON.parse(await IOUtils.readUTF8(file));
        if (entry?.version === VERSION && entry.key === key && validBlocks(entry.blocks)) {
          hit = entry.blocks;
        } else {
          report('本地解析缓存格式不匹配，将重新解析。');
        }
      }
    } catch {
      report('本地解析缓存读取失败，将重新解析。');
    }
    checkActive();
    if (hit) {
      report('已复用本地 MinerU 解析缓存（' + hit.length + ' 块），跳过 PDF 上传和云端解析。');
      return hit;
    }
  }

  checkActive();
  const blocks = await parse();
  checkActive();
  if (!validBlocks(blocks)) return blocks;
  // Commit before invoking the LLM so a failed translation can reuse the complete,
  // unfiltered source. A failed refresh leaves an existing good entry intact.
  try {
    await IOUtils.makeDirectory(cacheDirectory(), { ignoreExisting: true, createAncestors: true });
    checkActive();
    const tmpPath = file + '.' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.tmp';
    await IOUtils.writeUTF8(file, JSON.stringify({ version: VERSION, key, blocks }), { tmpPath });
  } catch {
    checkActive();
    report('无法写入本地解析缓存，本次翻译将继续。');
    return blocks;
  }
  checkActive();
  report('已保存本地 MinerU 解析缓存（' + blocks.length + ' 块），重译时可直接复用。');
  return blocks;
}
