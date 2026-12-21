import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMinerUParser, createZipRetry } from '../src/mineruDownload';
import { getPluginConfig } from '../src/prefs';

const resultURL = 'https://cdn-mineru.openxlab.org.cn/pdf/2026-12-21/id.zip?sig=private';
const archive = zipSync({
  'paper_content_list.json': strToU8(JSON.stringify([{ type: 'text', text: 'sample', page_idx: 1 }])),
  'images/other.jpg': new Uint8Array(16),
});

function setup() {
  const proc = {
    stdin: { write: vi.fn(async (_data: string) => {}), close: vi.fn() },
    stderr: { readString: vi.fn(async () => '') },
    stdout: {
      read: vi.fn<() => Promise<ArrayBuffer>>()
        .mockResolvedValueOnce(archive.slice(0, 1).buffer)
        .mockResolvedValueOnce(archive.slice(1).buffer)
        .mockResolvedValue(new ArrayBuffer(0)),
    },
    wait: vi.fn(async () => ({ exitCode: 0 })),
    kill: vi.fn(async () => {}),
  };
  const call = vi.fn(async (_options: { command: string; arguments: string[]; stderr?: string }) => proc);
  const confirmCheck = vi.fn(() => true);
  const set = vi.fn();
  const request = vi.fn();
  vi.stubGlobal('Zotero', { isWin: true, Prefs: { get: vi.fn(), set }, HTTP: { request } });
  vi.stubGlobal('Services', { dirsvc: { get: () => ({ path: 'C:\\Windows\\System32' }) }, prompt: { confirmCheck } });
  vi.stubGlobal('Components', { interfaces: {} });
  vi.stubGlobal('ChromeUtils', { importESModule: () => ({ Subprocess: { call } }) });
  vi.stubGlobal('PathUtils', { join: (...parts: string[]) => parts.join('\\') });
  return { call, proc, confirmCheck, set, request };
}

afterEach(() => vi.unstubAllGlobals());

describe('MinerU result-only recovery', () => {
  it('recovers a status-0 CDN request once, without submitting or uploading the document again', async () => {
    const { request, call, proc, confirmCheck } = setup();
    const json = (data: unknown) => ({ status: 200, response: strToU8(JSON.stringify({ code: 0, data })) });
    request
      .mockResolvedValueOnce(json({ batch_id: 'id', file_urls: ['https://upload.example/put'] }))
      .mockResolvedValueOnce(json({ extract_result: [{ state: 'done', full_zip_url: resultURL }] }))
      .mockResolvedValueOnce({ status: 0 });
    const put = vi.fn(async () => ({ status: 200, ok: true }));
    vi.stubGlobal('fetch', put);
    const cfg = { ...getPluginConfig(), mineruApiToken: 'test-token' };
    const parser = createMinerUParser(cfg, true);
    const blocks = await parser.parse({ pdfBytes: new Uint8Array([1]), fileName: 'test.pdf' });
    expect(blocks).toMatchObject([{ page: 1, src: 'sample' }]);
    expect(put).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.map(([method]) => method)).toEqual(['POST', 'GET', 'GET']);
    expect(request.mock.calls[2][2].headers).toBeUndefined();
    expect(confirmCheck).toHaveBeenCalledOnce();
    expect(call).toHaveBeenCalledOnce();
    const options = call.mock.calls[0][0];
    expect(options.command).toBe('C:\\Windows\\System32\\curl.exe');
    expect(options.stderr).toBe('pipe');
    expect(options.arguments[0]).toBe('-q');
    expect(options.arguments).toEqual(expect.arrayContaining(['--noproxy', '*', '--doh-url', '--config', '-', '--show-error']));
    expect(options.arguments.join(' ')).not.toMatch(/private|test-token|insecure|--location/);
    expect(proc.stdin.write).toHaveBeenCalledWith('url = "' + resultURL + '"\n');
    expect(proc.stdin.close).toHaveBeenCalledOnce();
  });

  it.each([
    'http://cdn-mineru.openxlab.org.cn/pdf/id.zip',
    'https://cdn-mineru.openxlab.org.cn.evil.example/pdf/id.zip',
    'https://cdn-mineru.openxlab.org.cn@evil.example/pdf/id.zip',
    'https://cdn-mineru.openxlab.org.cn/api/v4/file-urls/batch',
    'https://cdn-mineru.openxlab.org.cn/pdf/a.zip?foo="\nurl=https://evil.example/',
  ])('never starts a direct request for %s', async (url) => {
    const { call } = setup();
    await expect(createZipRetry('auto', true)(url, new Error('original'), {})).rejects.toThrow('original');
    expect(call).not.toHaveBeenCalled();
  });

  it('respects deny, non-interactive mode, and non-Windows platforms', async () => {
    const { call, confirmCheck, set } = setup();
    confirmCheck.mockReturnValue(false);
    const original = new Error('failed');
    await expect(createZipRetry('ask', true)(resultURL, original, {})).rejects.toBe(original);
    await expect(createZipRetry('ask', false)(resultURL, original, {})).rejects.toThrow('设置');
    await expect(createZipRetry('zotero', true)(resultURL, original, {})).rejects.toBe(original);
    vi.stubGlobal('Zotero', { isWin: false });
    await expect(createZipRetry('auto', true)(resultURL, original, {})).rejects.toBe(original);
    expect(confirmCheck).toHaveBeenCalledOnce();
    expect(call).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('terminates curl when cancelled and never returns the partial payload', async () => {
    const { proc } = setup();
    const control = new AbortController();
    proc.stdout.read.mockImplementationOnce(async () => {
      control.abort();
      return new ArrayBuffer(0);
    });
    await expect(createZipRetry('auto', false)(resultURL, new Error(), { signal: control.signal })).rejects.toThrow('aborted');
    expect(proc.kill).toHaveBeenCalled();
  });

  it('rejects curl failure even when partial data looks like a ZIP', async () => {
    const { proc } = setup();
    proc.wait.mockResolvedValueOnce({ exitCode: 35 });
    await expect(createZipRetry('auto', false)(resultURL, new Error(), {})).rejects.toThrow('35');
  });

  it('drains stderr separately from binary data when Zotero has no console', async () => {
    const { proc, call } = setup();
    // Emulate the closed stdin pipe of a GUI process lacking an inherited stderr handle.
    proc.stdin.write.mockImplementationOnce(async () => {
      if (call.mock.calls[0][0].stderr !== 'pipe') throw { message: 'File closed', errorCode: 4286185473 };
    });
    proc.stderr.readString.mockResolvedValueOnce('warning\n').mockResolvedValueOnce('more\n');
    const data = await createZipRetry('auto', true)(resultURL, new Error('status 0'), {});
    expect(data).toEqual(archive);
    expect(proc.stderr.readString).toHaveBeenCalledTimes(3);
  });

  it('preserves the message, operation and code from a Gecko worker error', async () => {
    const { proc } = setup();
    proc.stdin.write.mockRejectedValueOnce({ message: 'File closed', errorCode: 4286185473 });
    const err = await createZipRetry('auto', true)(resultURL, new Error('GET ' + resultURL), {})
      .catch((error: Error) => error.message);
    expect(err).toContain('写入下载地址');
    expect(err).toContain('File closed');
    expect(err).toContain('4286185473');
    expect(err).not.toContain('[object Object]');
    expect(err).not.toContain('private');
    expect(proc.kill).toHaveBeenCalledOnce();
  });

  it('reports the actual curl failure with the result link removed', async () => {
    const { proc } = setup();
    proc.wait.mockResolvedValueOnce({ exitCode: 22 });
    proc.stderr.readString.mockResolvedValueOnce('curl: (22) HTTP 403 for ' + resultURL);
    const err = await createZipRetry('auto', true)(resultURL, new Error('status 0'), {})
      .catch((error: Error) => error.message);
    expect(err).toContain('退出码 22');
    expect(err).toContain('HTTP 403');
    expect(err).not.toContain('private');
  });
});
