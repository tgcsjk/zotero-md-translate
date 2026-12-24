import { MINERU_PARSER_NAME, MinerUCloudParser, type MinerUCloudParserOptions, type PdfParser } from '@zmt/core';
import { parseWithMinerUCache } from './mineruCache';
import { setPref, type PluginConfig } from './prefs';
import { getHostWindow, safeSleep, toLocalUint8Array } from './runtimeCompat';
import { zoteroFetch } from './zoteroFetch';

// Only the official result endpoint may use the alternative route. Restrict the URL
// to a single, quoted curl config value (no control characters, quotes or escapes).
const RESULT_URL = /^https:\/\/cdn-mineru\.openxlab\.org\.cn\/pdf\/[a-z0-9_/-]+\.zip(?:\?[a-z0-9_.~%&=+:/-]*)?$/i;

function diagnostic(error: unknown): string {
  // Gecko forwards subprocess failures as plain objects, not sandbox Error instances.
  const info = error as { message?: unknown; name?: unknown; errorCode?: unknown; result?: unknown } | null;
  const message = [info?.message, info?.name, error].find(
    (s): s is string => typeof s === 'string' && !!s.trim() && s !== '[object Object]'
  ) ?? '未提供错误信息';
  const code = info?.errorCode ?? info?.result;
  const detail = message.replace(/https?:\/\/[^\s"<>]+|\/pdf\/[^\s"<>]+/gi, '[链接]')
    .replace(/\s+/g, ' ').trim().slice(0, 350);
  return typeof code === 'number' || typeof code === 'string' ? detail + '（错误码 ' + code + '）' : detail;
}

async function readCurlErrors(pipe: { readString(): Promise<string> }): Promise<string> {
  // Drain independently of the binary stdout stream even if the diagnostic is long.
  let text = '';
  for (;;) {
    const chunk = await pipe.readString();
    if (!chunk) return text.trim();
    if (text.length < 1024) text += chunk.slice(0, 1024 - text.length);
  }
}

async function downloadDirect(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  if (signal?.aborted) throw new Error('Operation aborted');
  const { Subprocess } = ChromeUtils.importESModule('resource://gre/modules/Subprocess.sys.mjs');
  const systemDir = Services.dirsvc.get('SysD', Components.interfaces.nsIFile).path;
  const proc = await Subprocess.call({
    command: PathUtils.join(systemDir, 'curl.exe'),
    // A GUI-launched Zotero can lack an inheritable stderr handle on Windows.
    // Give curl all three pipes explicitly. Never merge diagnostics into the ZIP.
    stderr: 'pipe',
    // Never load .curlrc, follow redirects, invoke a shell or pass an API token.
    arguments: [
      '-q', '--silent', '--show-error', '--fail', '--globoff', '--proto', '=https',
      '--noproxy', '*', '--doh-url', 'https://223.5.5.5/dns-query',
      '--connect-timeout', '12', '--max-time', '180', '--config', '-',
    ],
  });
  const stderr = readCurlErrors(proc.stderr).catch(() => '');
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    void proc.kill().catch(() => undefined);
  };
  signal?.addEventListener('abort', stop, { once: true });
  let stage = '向 Windows curl 写入下载地址';
  try {
    if (signal?.aborted) throw new Error('Operation aborted');
    // Keep the private result URL out of the process command line. No temporary file.
    await proc.stdin.write('url = "' + url + '"\n');
    await proc.stdin.close();

    stage = '读取 Windows curl 下载结果';
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      if (signal?.aborted) throw new Error('Operation aborted');
      const chunk = toLocalUint8Array(await proc.stdout.read());
      if (!chunk) throw new Error('无法读取 Windows curl 的二进制响应。');
      if (!chunk.byteLength) break;
      size += chunk.byteLength;
      chunks.push(chunk);
    }
    const { exitCode } = await proc.wait();
    stopped = true;
    const detail = await stderr;
    if (signal?.aborted) throw new Error('Operation aborted');
    if (exitCode !== 0) {
      throw new Error('curl 退出码 ' + exitCode + (detail ? '，' + diagnostic(detail) : ''));
    }
    stage = '校验 MinerU 结果包';
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (size < 4 || result[0] !== 0x50 || result[1] !== 0x4b) throw new Error('直连响应不是 ZIP 文件');
    return result;
  } catch (error) {
    stop();
    if (signal?.aborted) throw new Error('Operation aborted');
    throw new Error(stage + '失败，' + diagnostic(error), { cause: error });
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

export function createZipRetry(
  mode: PluginConfig['mineruDownloadMode'],
  interactive: boolean
): NonNullable<MinerUCloudParserOptions['retryZipDownload']> {
  return async (url, cause, { signal, onProgress }) => {
    if (signal?.aborted || !Zotero.isWin || !RESULT_URL.test(url) || mode === 'zotero') throw cause;
    if (mode === 'ask') {
      if (!interactive) {
        throw new Error('MinerU 结果下载失败。可在「设置 → MD 译文 → MinerU 结果下载」选择「下载失败后自动直连（Windows）」。', { cause });
      }
      const remember = { value: false };
      const allowed = Services.prompt.confirmCheck(
        getHostWindow() ?? null,
        'MinerU 结果下载失败',
        'PDF 已解析完成。是否跳过代理，直接下载本次结果包？\n\n' +
        'Windows 系统 curl 会通过阿里公共 DNS 查询下载域名，再从 MinerU 下载结果。不会重新上传 PDF 或修改系统设置。',
        '记住选择，可在「设置 → MD 译文」更改',
        remember
      );
      if (remember.value) setPref('mineruDownloadMode', allowed ? 'auto' : 'zotero');
      if (!allowed) throw cause;
    }

    onProgress?.({ stage: 'parsing', message: 'Zotero 下载失败，正在直连 MinerU 下载已解析的结果包…' });
    try {
      const bytes = await downloadDirect(url, signal);
      onProgress?.({ stage: 'parsing', message: 'MinerU 直连下载成功（' + bytes.byteLength + ' 字节），正在解压…' });
      return bytes;
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error('MinerU 已完成解析，结果包下载失败。\nZotero 网络：' + diagnostic(cause) +
        '\nWindows 直连：' + diagnostic(error), { cause: error });
    }
  };
}

export class MissingMinerUTokenError extends Error {}

export function createMinerUParser(cfg: PluginConfig, interactive: boolean, refresh = false): PdfParser {
  return {
    name: MINERU_PARSER_NAME,
    parse: input => parseWithMinerUCache(cfg, input, refresh, async () => {
      // Delay token validation until we know a network request is needed.
      if (!/^https?:\/\//i.test(cfg.mineruBaseUrl)) throw new Error('请填写完整的 MinerU 服务地址。');
      if (!cfg.mineruApiToken) {
        throw new MissingMinerUTokenError('本次需要重新解析 PDF。请在插件设置中填写 MinerU API Token，或切换为 Zotero 内置 PDF.js。');
      }
      return new MinerUCloudParser({
        apiToken: cfg.mineruApiToken,
        baseUrl: cfg.mineruBaseUrl,
        modelVersion: cfg.mineruModelVersion,
        fetchImpl: zoteroFetch,
        sleepImpl: safeSleep,
        retryZipDownload: createZipRetry(cfg.mineruDownloadMode, interactive),
      }).parse(input);
    }),
  };
}
