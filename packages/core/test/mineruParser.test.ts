import { strToU8, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import {
  MinerUCloudParser,
  mineruContentListToBlocks,
  normalizeMinerUBaseUrl,
  sanitizeUploadFileName,
  type HttpFetch,
  type HttpResponseLike,
} from '../src/index.js';

function makeResponse(status: number, body: unknown, isBinary = false): HttpResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { get: () => null },
    async json() {
      return body;
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
    async arrayBuffer() {
      if (isBinary && body instanceof Uint8Array) {
        const copy = new Uint8Array(body.byteLength);
        copy.set(body);
        return copy.buffer;
      }
      const enc = strToU8(typeof body === 'string' ? body : JSON.stringify(body));
      const copy = new Uint8Array(enc.byteLength);
      copy.set(enc);
      return copy.buffer;
    },
  };
}

describe('MinerUCloudParser', () => {
  it.each(['first','image','unknown','markdown'])('distinguishes MinerU page evidence (%s)',async scenario=>{
    const list = [
      {type:'text',text:'First text.',page_idx:scenario==='unknown'?undefined:0,bbox:[30,50,80,100]},
      ...(scenario==='image' ? [{type:'image',page_idx:1},{type:'text',page_idx:2,text:'Last text.'}]:[]),
    ];
    const archive=zipSync(scenario==='markdown'?{'full.md':strToU8('# Title\n\nBody')}
      :{'content_list.json':strToU8(JSON.stringify(list))});
    const fetchImpl = vi.fn<HttpFetch>()
      .mockResolvedValueOnce(makeResponse(200,{code:0,data:{batch_id:'abc',file_urls:['https://oss.example.org/upload']}}))
      .mockResolvedValueOnce(makeResponse(200,''))
      .mockResolvedValueOnce(makeResponse(200,{code:0,data:{extract_result:[{state:'done',full_zip_url:'https://cdn.example.org/zip'}]}}))
      .mockResolvedValueOnce(makeResponse(200,archive,true));
    const log:string[]=[];
    const parser=new MinerUCloudParser({apiToken:'test-token',fetchImpl,sleepImpl:async()=>{}});
    const blocks=await parser.parse({pdfBytes:new Uint8Array([1]),fileName:'test.pdf',onProgress:e=>log.push(e.message)});
    if (scenario==='first') expect(log.join('')).not.toMatch(/缺少有效物理页码|未提取到可用文本/);
    if (scenario==='image') {
      expect(blocks.map(b=>b.page)).toEqual([0,2]);
      expect(log.join('')).toContain('第 2 页未提取');
    }
    if(scenario==='unknown'){
      expect(log.join('')).toContain('缺少有效物理页码');
      expect(blocks[0].bbox).toBeUndefined();
    }
    if(scenario==='markdown') expect(log.join('')).toContain('段落坐标未知');
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it.each([403, 404, 429, 502, 200])('handles a failed ZIP response (%i) without re-uploading', async (status) => {
    const resultUrl = 'https://cdn.example.org/result.zip';
    const fetchImpl = vi.fn<HttpFetch>()
      .mockResolvedValueOnce(makeResponse(200, {
        code: 0, data: { batch_id: '123', file_urls: ['https://upload.example.org/'] },
      }))
      .mockResolvedValueOnce(makeResponse(200, ''))
      .mockResolvedValueOnce(makeResponse(200, {
        code: 0, data: { extract_result: [{ state: 'done', full_zip_url: resultUrl }] },
      }))
      .mockResolvedValueOnce(makeResponse(status, '<html>gateway</html>'));
    const retryZipDownload = vi.fn(async () => zipSync({ 'full.md': strToU8('# Markdown') }));
    const parser = new MinerUCloudParser({ apiToken: 'private', fetchImpl, retryZipDownload });
    const result = parser.parse({ pdfBytes: new Uint8Array([1]), fileName: 'paper.pdf' });
    if (status >= 400 && status < 500) {
      await expect(result).rejects.toThrow(String(status));
      expect(retryZipDownload).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toMatchObject([{ src: 'Markdown' }]);
      expect(retryZipDownload).toHaveBeenCalledExactlyOnceWith(
        resultUrl, expect.any(Error), { signal: undefined, onProgress: undefined }
      );
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('never routes a cancelled download to the fallback transport', async () => {
    const ctrl = new AbortController();
    const fetchImpl = vi.fn<HttpFetch>()
      .mockResolvedValueOnce(makeResponse(200, {
        code: 0, data: { batch_id: '123', file_urls: ['https://upload.example.org/'] },
      }))
      .mockResolvedValueOnce(makeResponse(200, ''))
      .mockResolvedValueOnce(makeResponse(200, {
        code: 0, data: { extract_result: [{ state: 'done', full_zip_url: 'https://example.org/result.zip' }] },
      }))
      .mockImplementationOnce(async () => { ctrl.abort(); throw new Error('cancelled'); });
    const retryZipDownload = vi.fn();
    const parser = new MinerUCloudParser({ apiToken: 'private', fetchImpl, retryZipDownload });
    await expect(parser.parse({
      pdfBytes: new Uint8Array([1]), fileName: 'paper.pdf', signal: ctrl.signal,
    })).rejects.toThrow('cancelled');
    expect(retryZipDownload).not.toHaveBeenCalled();
  });

  it('converts content_list.json items into normalized SourceBlock[]', () => {
    const blocks = mineruContentListToBlocks([
      { type: 'text', text: 'Introduction', text_level: 1, page_idx: 0, bbox: [80, 100, 400, 130] },
      { type: 'text', text: 'Body paragraph.', page_idx: 0, bbox: [80, 150, 900, 220] },
      { type: 'equation', text: 'E = mc^2', page_idx: 0, bbox: [300, 260, 700, 310] },
      {
        type: 'table',
        table_caption: ['Table 1: Results'],
        table_body: '| A | B |\n|---|---|\n| 1 | 2 |',
        page_idx: 1,
        bbox: [100, 100, 900, 300],
      },
      {
        type: 'image',
        img_caption: ['Figure 1: System architecture.'],
        page_idx: 1,
        bbox: [100, 400, 900, 700],
      },
      { type: 'image', page_idx: 1, bbox: [100, 710, 900, 800] }, // no caption -> skipped in single-file MD mode
    ]);

    expect(blocks).toHaveLength(5);
    expect(blocks[0].type).toBe('heading');
    expect(blocks[0].level).toBe(1);
    expect(blocks[2].type).toBe('equation');
    expect(blocks[2].src).toContain('$$');
    expect(blocks[3].type).toBe('table');
    expect(blocks[3].src).toContain('Table 1');
    expect(blocks[4].type).toBe('figure_caption');
    expect(blocks[4].src).toBe('Figure 1: System architecture.');
  });

  it('executes the full 4-step MinerU v4 workflow without Authorization on OSS PUT', async () => {
    const contentList = [
      { type: 'text', text: 'Sample Heading', text_level: 1, page_idx: 0, bbox: [100, 80, 800, 120] },
      { type: 'text', text: 'Hello MinerU v4!', page_idx: 0, bbox: [100, 150, 800, 210] },
    ];
    const zipBytes = zipSync({
      'result/auto_content_list.json': strToU8(JSON.stringify(contentList)),
      'result/full.md': strToU8('# Sample Heading\n\nHello MinerU v4!'),
    });

    let pollCount = 0;
    const calls: Array<{ url: string; method?: string; headers?: Record<string, string> }> = [];

    const mockFetch: HttpFetch = vi.fn(async (url, init) => {
      calls.push({ url, method: init?.method, headers: init?.headers });
      if (url.endsWith('/api/v4/file-urls/batch')) {
        return makeResponse(200, {
          code: 0,
          data: {
            batch_id: 'batch-123',
            file_urls: ['https://oss.example.com/upload/signed-url?sig=abc'],
          },
        });
      }
      if (url.startsWith('https://oss.example.com/')) {
        // Ensure no Authorization header is sent to presigned OSS PUT
        expect(init?.headers?.Authorization).toBeUndefined();
        return makeResponse(200, '');
      }
      if (url.includes('/api/v4/extract-results/batch/batch-123')) {
        pollCount++;
        if (pollCount === 1) {
          return makeResponse(200, {
            code: 0,
            data: {
              extract_result: [{ state: 'running', extract_progress: { extracted_pages: 1, total_pages: 2 } }],
            },
          });
        }
        return makeResponse(200, {
          code: 0,
          data: {
            extract_result: [{ state: 'done', full_zip_url: 'https://cdn.example.com/result.zip' }],
          },
        });
      }
      if (url === 'https://cdn.example.com/result.zip') {
        return makeResponse(200, zipBytes, true);
      }
      return makeResponse(404, 'Not found');
    });

    const parser = new MinerUCloudParser({
      apiToken: 'test-token',
      baseUrl: 'https://mineru.net',
      pollIntervalMs: 1,
      fetchImpl: mockFetch,
      sleepImpl: async () => undefined,
    });

    const blocks = await parser.parse({
      pdfBytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      fileName: 'paper.pdf',
    });

    expect(calls).toHaveLength(5);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].type).toBe('heading');
    expect(blocks[1].src).toBe('Hello MinerU v4!');
  });

  it('normalizes MinerU base URLs, sanitizes upload names, and includes target URL in 404 errors', async () => {
    expect(normalizeMinerUBaseUrl('https://mineru.net')).toBe('https://mineru.net');
    expect(normalizeMinerUBaseUrl('https://mineru.net/api/v4')).toBe('https://mineru.net');
    expect(normalizeMinerUBaseUrl('https://mineru.net/api/v4/extract/task')).toBe('https://mineru.net');
    expect(normalizeMinerUBaseUrl('https://mineru.net/api/v4/file-urls/batch/')).toBe('https://mineru.net');
    expect(sanitizeUploadFileName('Julku 等 - 2016 - 6.Geometric.pdf')).toBe('Julku_-_2016_-_6.Geometric.pdf');

    const mockFetch: HttpFetch = vi.fn(async () => makeResponse(404, '404 page not found'));
    const parser = new MinerUCloudParser({
      apiToken: 'test-token',
      baseUrl: 'https://mineru.net/api/v4/extract/task',
      fetchImpl: mockFetch,
    });

    await expect(
      parser.parse({ pdfBytes: new Uint8Array([1, 2, 3]), fileName: '中文 论文.pdf' })
    ).rejects.toThrow('[POST https://mineru.net/api/v4/file-urls/batch]');
  });
});
