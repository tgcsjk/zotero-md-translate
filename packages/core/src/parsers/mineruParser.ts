import { redactDiagnostic } from '../diagnostics.js';
import { strFromU8, unzipSync } from 'fflate';
import type { BBox, BlockType, HttpFetch, ParsePdfInput, PdfParser, SourceBlock } from '../types.js';

export interface MinerUContentItem {
  type?: string;
  sub_type?: string;
  text?: string;
  text_level?: number;
  page_idx?: number;
  bbox?: number[];
  table_body?: string;
  table_caption?: string[];
  table_footnote?: string[];
  img_caption?: string[];
  image_caption?: string[];
  img_footnote?: string[];
  image_footnote?: string[];
  chart_caption?: string[];
  chart_footnote?: string[];
  list_items?: string[];
}

export interface MinerUCloudParserOptions {
  apiToken: string;
  baseUrl?: string;
  modelVersion?: 'vlm' | 'pipeline' | string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  fetchImpl?: HttpFetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Retry only the result download. No PDF bytes, upload URL or API headers are passed. */
  retryZipDownload?: (
    url: string,
    cause: unknown,
    context: Pick<ParsePdfInput, 'signal' | 'onProgress'>
  ) => Promise<Uint8Array>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Operation aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Operation aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeBBox(raw: unknown): BBox | undefined {
  if (!Array.isArray(raw) || raw.length !== 4) return undefined;
  const nums = raw.map((v) => Number(v));
  if (nums.some((n) => !Number.isFinite(n))) return undefined;
  return [
    Math.max(0, Math.min(1000, Math.round(nums[0]))),
    Math.max(0, Math.min(1000, Math.round(nums[1]))),
    Math.max(0, Math.min(1000, Math.round(nums[2]))),
    Math.max(0, Math.min(1000, Math.round(nums[3]))),
  ];
}

function joinParts(arr: unknown): string {
  if (!Array.isArray(arr)) return '';
  return arr.map((s) => String(s ?? '').trim()).filter(Boolean).join('\n');
}

function contentRole(type: string): SourceBlock['role'] {
  switch (type.toLowerCase()) {
    case 'header': case 'footer': case 'page_header': case 'page_footer':
    case 'page_number': case 'page_no': case 'page_num': return 'running';
    case 'ref_text': case 'reference': case 'references': case 'bibliography': return 'reference';
    case 'author': case 'authors': return 'author';
    case 'affiliation': case 'affiliations': return 'affiliation';
    case 'doi': case 'email': return 'metadata';
  }
}

export function mineruContentListToBlocks(items: MinerUContentItem[]): SourceBlock[] {
  const blocks: SourceBlock[] = [];
  let idx = 0;

  for (const item of items) {
    const rawType = (item.type ?? 'text').toLowerCase();
    const role = contentRole(rawType) ?? (typeof item.sub_type === 'string' ? contentRole(item.sub_type) : undefined);
    const knownPage = Number.isSafeInteger(item.page_idx) && item.page_idx! >= 0;
    const page = knownPage ? item.page_idx! : 0;
    // A fallback page is not evidence that an unknown box sits on the first page.
    const bbox = knownPage ? normalizeBBox(item.bbox) : undefined;

    let type: BlockType = 'text';
    let src = '';
    let level: number | undefined;

    if (rawType === 'text' || rawType === 'title') {
      const text = (item.text ?? '').trim();
      if (!text) continue;
      if (rawType === 'title' || (typeof item.text_level === 'number' && item.text_level > 0)) {
        type = 'heading';
        level = Math.min(Math.max(Math.round(item.text_level ?? 2), 1), 6);
      } else {
        type = 'text';
      }
      src = text;
    } else if (rawType === 'equation' || rawType === 'formula' || rawType === 'interline_equation') {
      const eq = (item.text ?? '').trim();
      if (!eq) continue;
      type = 'equation';
      // Ensure block math delimiters for Markdown rendering
      src = /^\$\$[\s\S]*\$\$$/.test(eq) ? eq : `$$\n${eq}\n$$`;
    } else if (rawType === 'table') {
      const parts: string[] = [];
      const caption = joinParts(item.table_caption);
      if (caption) parts.push(caption);
      if (item.table_body?.trim()) parts.push(item.table_body.trim());
      else if (item.text?.trim()) parts.push(item.text.trim());
      const footnote = joinParts(item.table_footnote);
      if (footnote) parts.push(footnote);
      src = parts.join('\n\n').trim();
      if (!src) continue;
      type = 'table';
    } else if (rawType === 'image' || rawType === 'figure' || rawType === 'chart') {
      // Single-file MD mode: preserve captions and footnotes without binary image links
      const parts: string[] = [];
      const caption = joinParts(item.chart_caption ?? item.img_caption ?? item.image_caption);
      if (caption) parts.push(caption);
      const footnote = joinParts(item.chart_footnote ?? item.img_footnote ?? item.image_footnote);
      if (footnote) parts.push(footnote);
      if (parts.length === 0 && item.text?.trim()) parts.push(item.text.trim());
      src = parts.join('\n').trim();
      if (!src) continue;
      type = 'figure_caption';
    } else if (rawType === 'list') {
      if (Array.isArray(item.list_items) && item.list_items.length > 0) {
        src = item.list_items.map((l) => `- ${String(l).trim()}`).join('\n');
      } else {
        src = (item.text ?? '').trim();
      }
      if (!src) continue;
      type = 'list';
    } else if (rawType === 'code') {
      src = (item.text ?? '').trim();
      if (!src) continue;
      type = 'code';
    } else {
      const text = (item.text ?? '').trim();
      if (!text) continue;
      type = 'other';
      src = text;
    }

    blocks.push({
      id: `b${idx++}`,
      page,
      type,
      ...(role ? { role } : {}),
      ...(bbox ? { bbox } : {}),
      ...(level !== undefined ? { level } : {}),
      src,
    });
  }

  return blocks;
}

export function markdownToSourceBlocks(markdown: string): SourceBlock[] {
  const lines = markdown.trim().split(/\r?\n/);
  const chunks: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  let inMath = false;

  const flush = () => {
    const t = buf.join('\n').trim();
    if (t) chunks.push(t);
    buf = [];
  };

  for (const line of lines) {
    if (!inFence && !inMath && /^#{1,6}\s+/.test(line)) {
      flush();
      chunks.push(line.trim());
      continue;
    }
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      buf.push(line);
      continue;
    }
    if (!inFence && /^\s*\$\$\s*$/.test(line)) {
      inMath = !inMath;
      buf.push(line);
      continue;
    }
    if (!inFence && !inMath && line.trim() === '') {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();

  return chunks.map((src, i) => {
    const headingMatch = src.match(/^(#{1,6})\s+([\s\S]*)$/);
    if (headingMatch) {
      return {
        id: `b${i}`,
        page: 0,
        type: 'heading' as BlockType,
        level: headingMatch[1].length,
        src: headingMatch[2].trim(),
      };
    }
    if (/^\$\$[\s\S]*\$\$$/.test(src)) {
      return { id: `b${i}`, page: 0, type: 'equation' as BlockType, src };
    }
    if (/^```[\s\S]*```$/.test(src)) {
      return { id: `b${i}`, page: 0, type: 'code' as BlockType, src };
    }
    return { id: `b${i}`, page: 0, type: 'text' as BlockType, src };
  });
}

interface MinerUFileUrlsResponse {
  code: number;
  msg?: string;
  data?: {
    batch_id?: string;
    file_urls?: string[];
  };
}

interface MinerUExtractResultItem {
  file_name?: string;
  data_id?: string;
  state?: string;
  full_zip_url?: string;
  err_msg?: string;
  extract_progress?: {
    extracted_pages?: number;
    total_pages?: number;
  } | null;
}

interface MinerUExtractResultsResponse {
  code: number;
  msg?: string;
  data?: {
    batch_id?: string;
    extract_result?: MinerUExtractResultItem[];
  };
}

export function normalizeMinerUBaseUrl(rawBaseUrl?: string): string {
  let cleaned = (rawBaseUrl ?? 'https://mineru.net').trim().replace(/\/+$/, '');
  if (!cleaned) cleaned = 'https://mineru.net';
  cleaned = cleaned.replace(/\/api\/v4(\/.*)?$/i, '').replace(/\/+$/, '');
  return cleaned || 'https://mineru.net';
}

export function sanitizeUploadFileName(fileName: string): string {
  const withoutExt = fileName.replace(/\.pdf$/i, '');
  const ascii = withoutExt.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  return `${ascii || 'document'}.pdf`;
}

export const MINERU_PARSER_NAME = 'mineru-cloud-v4';

export class MinerUCloudParser implements PdfParser {
  public readonly name = MINERU_PARSER_NAME;
  private readonly apiToken: string;
  private readonly baseUrl: string;
  private readonly modelVersion: string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: HttpFetch;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly retryZipDownload: MinerUCloudParserOptions['retryZipDownload'];

  constructor(options: MinerUCloudParserOptions) {
    if (!options.apiToken?.trim()) {
      throw new Error('MinerU API token is required.');
    }
    this.apiToken = options.apiToken.trim();
    this.baseUrl = normalizeMinerUBaseUrl(options.baseUrl);
    this.modelVersion = options.modelVersion ?? 'vlm';
    this.pollIntervalMs = options.pollIntervalMs ?? 2500;
    this.timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch.bind(globalThis) as unknown as HttpFetch);
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
    this.retryZipDownload = options.retryZipDownload;
  }

  private async downloadResult(
    url: string,
    { signal, onProgress }: ParsePdfInput
  ): Promise<Uint8Array> {
    if (signal?.aborted) throw new Error('Operation aborted');
    let status = 0;
    try {
      const response = await this.fetchImpl(url, { method: 'GET', signal });
      status = response.status;
      if (!response.ok) {
        throw new Error(redactDiagnostic(`MinerU ZIP download failed (${status}): ${response.statusText}`, [this.apiToken]));
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
        throw new Error('MinerU 返回的内容不是 ZIP 文件，请检查网络或代理。');
      }
      return bytes;
    } catch (error) {
      // A definitive client-side HTTP error (e.g. an expired URL) won't benefit from rerouting.
      if (signal?.aborted || !this.retryZipDownload || (status >= 400 && status < 500)) throw error;
      return this.retryZipDownload(url, error, { signal, onProgress });
    }
  }

  public async parse(input: ParsePdfInput): Promise<SourceBlock[]> {
    const { pdfBytes, fileName, onProgress, signal } = input;
    if (!pdfBytes || pdfBytes.byteLength === 0) {
      throw new Error('PDF file is empty (0 bytes).');
    }
    const authHeaders = {
      Authorization: `Bearer ${this.apiToken}`,
    };

    // Step 1: Request presigned upload URL
    const createUrl = `${this.baseUrl}/api/v4/file-urls/batch`;
    const uploadFileName = sanitizeUploadFileName(fileName);
    onProgress?.({ stage: 'parsing', message: `正在向 MinerU 申请上传地址 (${createUrl})...` });
    const createRes = await this.fetchImpl(createUrl, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        files: [{ name: uploadFileName, data_id: 'zmt-1' }],
        model_version: this.modelVersion,
      }),
      signal,
    });
    if (!createRes.ok) {
      const detail = await createRes.text().catch(() => '');
      throw new Error(redactDiagnostic(`MinerU create upload URL failed (${createRes.status}) [POST ${createUrl}]: ${detail || createRes.statusText}`, [this.apiToken]));
    }
    const createJson = (await createRes.json()) as MinerUFileUrlsResponse;
    if (createJson.code !== 0 || !createJson.data?.batch_id || !createJson.data.file_urls?.[0]) {
      throw new Error(redactDiagnostic(`MinerU API error (code=${createJson.code}): ${createJson.msg ?? 'missing batch_id/file_urls'}`, [this.apiToken]));
    }
    const batchId = createJson.data.batch_id;
    const uploadUrl = createJson.data.file_urls[0];

    // Step 2: Upload PDF bytes via PUT WITHOUT Authorization header (presigned OSS rejects extra signed headers)
    onProgress?.({
      stage: 'parsing',
      message: `正在上传 PDF 到 MinerU (${(pdfBytes.byteLength / 1024).toFixed(1)} KB)...`,
    });
    const uploadRes = await this.fetchImpl(uploadUrl, {
      method: 'PUT',
      body: pdfBytes,
      signal,
    });
    if (!uploadRes.ok) {
      const detail = await uploadRes.text().catch(() => '');
      throw new Error(redactDiagnostic(`MinerU PDF upload failed (${uploadRes.status}): ${detail || uploadRes.statusText}`, [this.apiToken]));
    }

    // Step 3: Poll extraction status until done
    const deadline = Date.now() + this.timeoutMs;
    let zipUrl: string | undefined;

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Operation aborted');
      const pollUrl = `${this.baseUrl}/api/v4/extract-results/batch/${encodeURIComponent(batchId)}`;
      const pollRes = await this.fetchImpl(pollUrl, {
        method: 'GET',
        headers: authHeaders,
        signal,
      });
      if (!pollRes.ok) {
        const detail = await pollRes.text().catch(() => '');
        throw new Error(redactDiagnostic(`MinerU poll failed (${pollRes.status}) [GET ${pollUrl}]: ${detail || pollRes.statusText}`, [this.apiToken]));
      }
      const pollJson = (await pollRes.json()) as MinerUExtractResultsResponse;
      if (pollJson.code !== 0) {
        throw new Error(redactDiagnostic(`MinerU poll API error (code=${pollJson.code}): ${pollJson.msg ?? 'unknown'}`, [this.apiToken]));
      }
      const item = pollJson.data?.extract_result?.[0];
      if (!item) {
        throw new Error('MinerU poll returned empty extract_result.');
      }

      const state = (item.state ?? '').toLowerCase();
      if (state === 'done') {
        if (!item.full_zip_url) {
          throw new Error('MinerU task finished without full_zip_url.');
        }
        zipUrl = item.full_zip_url;
        break;
      }
      if (state === 'failed' || state === 'error') {
        throw new Error(redactDiagnostic(`MinerU parse failed: ${item.err_msg || state}`, [this.apiToken]));
      }

      const progress = item.extract_progress;
      if (progress?.extracted_pages !== undefined && progress?.total_pages) {
        onProgress?.({
          stage: 'parsing',
          message: `MinerU 解析中 (${progress.extracted_pages}/${progress.total_pages} 页)...`,
          current: progress.extracted_pages,
          total: progress.total_pages,
        });
      } else {
        onProgress?.({ stage: 'parsing', message: `MinerU 解析中 (${state || 'pending'})...` });
      }

      await this.sleepImpl(this.pollIntervalMs, signal);
    }

    if (!zipUrl) {
      throw new Error(redactDiagnostic(`MinerU parsing timed out after ${this.timeoutMs}ms.`, [this.apiToken]));
    }

    // Step 4: Download result ZIP and extract content_list.json (or fallback *.md)
    onProgress?.({ stage: 'parsing', message: '正在下载并解压 MinerU 解析结果...' });
    const zipBytes = await this.downloadResult(zipUrl, input);
    if (signal?.aborted) throw new Error('Operation aborted');
    const entries = unzipSync(zipBytes, {
      // Images and the original PDF can account for most of a large result archive.
      filter: ({ name }) => /(?:content_list\.json|\.md)$/i.test(name),
    });
    const entryNames = Object.keys(entries);

    // Prefer content_list.json (normalized 0..1000 bbox + page_idx + reading order)
    const contentListKey =
      entryNames.find((n) => /(?:^|\/)[^/]*content_list\.json$/i.test(n) && !/content_list_v2/i.test(n)) ??
      entryNames.find((n) => /content_list\.json$/i.test(n));

    if (contentListKey) {
      const jsonText = strFromU8(entries[contentListKey]);
      const items = JSON.parse(jsonText) as MinerUContentItem[];
      const blocks = mineruContentListToBlocks(items);
      if (blocks.length > 0) {
        const indexed = items.filter(i => Number.isSafeInteger(i.page_idx) && i.page_idx! >= 0);
        if (indexed.length !== items.length) {
          onProgress?.({stage:'parsing', message:'MinerU 部分内容缺少有效物理页码，无法确认其精确位置。'});
        }
        const pages = new Set(blocks.map(b => b.page));
        const empty = [...new Set(indexed.map(i => i.page_idx!))].filter(page => !pages.has(page));
        if (empty.length && indexed.length === items.length) {
          onProgress?.({stage:'parsing', message:`MinerU 第 ${empty.map(p => p + 1).join('、')} 页未提取到可用文本，可能只有图片或空白。`});
        }
        return blocks;
      }
    }

    const mdKey = entryNames.find((n) => /\.md$/i.test(n));
    if (mdKey) {
      const mdText = strFromU8(entries[mdKey]);
      const blocks = markdownToSourceBlocks(mdText);
      if (blocks.length > 0) {
        onProgress?.({stage:'parsing', message:'MinerU 仅提供 Markdown，原始物理页码及段落坐标未知。'});
        return blocks;
      }
    }

    throw new Error('MinerU 结果包中未找到可用的 content_list.json 或 Markdown 文件。');
  }
}
