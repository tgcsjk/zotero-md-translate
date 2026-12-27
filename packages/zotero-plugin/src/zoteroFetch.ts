import { strFromU8 } from 'fflate';
import type { HttpFetch, HttpResponseLike } from '@zmt/core';
import { getHostWindow, raceWithAbort, toLocalUint8Array } from './runtimeCompat';

const DEFAULT_TIMEOUT_MS = 180_000;

function sanitizeUrl(url: string): string {
  const qIdx = url.indexOf('?');
  return qIdx >= 0 ? url.slice(0, qIdx) + '?...' : url;
}

function copyToHostUint8Array(
  localBytes: Uint8Array,
  HostUint8Array: typeof Uint8Array
): Uint8Array {
  const cloned = new HostUint8Array(localBytes.byteLength);
  try {
    cloned.set(localBytes);
  } catch {
    for (let i = 0; i < localBytes.byteLength; i++) {
      cloned[i] = localBytes[i];
    }
  }
  return cloned;
}

function wrapFetchResponse(res: Response, signal?: AbortSignal): HttpResponseLike {
  const rawBody = res.body;
  const body =
    rawBody && typeof rawBody.getReader === 'function'
      ? {
          getReader() {
            const reader = rawBody.getReader();
            return {
              async read(): Promise<{ done: boolean; value?: Uint8Array }> {
                const resChunk = await raceWithAbort(reader.read(), signal);
                if (resChunk.done) return { done: true };
                const local = resChunk.value ? toLocalUint8Array(resChunk.value) : null;
                return { done: false, value: local ?? new Uint8Array(0) };
              },
            releaseLock: () => reader.releaseLock(),
              async cancel(reason?: unknown): Promise<void> {
                try {
                  await reader.cancel(reason);
                } catch {
                  // ignore cancel errors
                }
              },
            };
          },
        }
      : null;

  return {
    ok: Boolean(res.ok),
    status: Number(res.status),
    statusText: String(res.statusText ?? ''),
    headers: {
      get(name: string): string | null {
        try {
          return res.headers?.get(name) ?? null;
        } catch {
          return null;
        }
      },
    },
    body,
    async text(): Promise<string> {
      return raceWithAbort(res.text(), signal);
    },
    async json(): Promise<unknown> {
      const text = await raceWithAbort(res.text(), signal);
      return JSON.parse(text);
    },
    async arrayBuffer(): Promise<ArrayBuffer> {
      const ab = await raceWithAbort(res.arrayBuffer(), signal);
      const local = toLocalUint8Array(ab);
      if (!local) {
        throw new Error('Failed to decode binary HTTP response into local Uint8Array.');
      }
      return local.buffer as ArrayBuffer;
    },
  };
}

/**
 * Privileged XHR request via Zotero.HTTP.request — completely bypasses CORS restrictions
 * (required for MinerU CDN ZIP downloads and OpenAI-compatible/local LLM endpoints).
 */
async function requestViaZoteroHTTP(
  method: string,
  url: string,
  init: Parameters<HttpFetch>[1]
): Promise<HttpResponseLike> {
  if (!Zotero.HTTP || typeof Zotero.HTTP.request !== 'function') {
    throw new Error('Zotero.HTTP.request is not available.');
  }

  let body: string | Uint8Array | null = null;
  if (init?.body !== undefined) {
    if (typeof init.body === 'string') {
      body = init.body;
    } else {
      const localBytes = toLocalUint8Array(init.body);
      if (!localBytes) {
        throw new Error(`无法序列化请求体（类型：${Object.prototype.toString.call(init.body)}），已中止请求。`);
      }
      const mainWin = getHostWindow();
      body = mainWin?.Uint8Array
        ? copyToHostUint8Array(localBytes, mainWin.Uint8Array)
        : localBytes;
    }
  }

  const customTimeout = Number(init?.timeoutMs);
  const timeout =
    Number.isFinite(customTimeout) && customTimeout >= 1000
      ? Math.round(customTimeout)
      : method === 'POST' && /\/chat\/completions(?:[?#]|$)/i.test(url)
        ? 600_000
        : DEFAULT_TIMEOUT_MS;

  const options: {
    body?: string | Uint8Array | null;
    headers?: Record<string, string>;
    responseType: string;
    successCodes: false;
    timeout: number;
  } = {
    responseType: 'arraybuffer',
    successCodes: false,
    timeout,
  };
  if (init?.headers && Object.keys(init.headers).length > 0) {
    options.headers = { ...init.headers };
  }
  if (body !== null) {
    options.body = body;
  }

  if (init?.signal?.aborted) throw new Error('Operation aborted');
  let xhr;
  let cancel: (() => void) | undefined;
  const onAbort = () => { try { cancel?.(); } catch { /* already settled */ } };
  init?.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const request = { ...options, cancellerReceiver: (fn: () => void) => {
      cancel = fn;
      if (init?.signal?.aborted) onAbort();
    }};
    xhr = await raceWithAbort(Zotero.HTTP.request(method, url, request), init?.signal);
  } catch (err) {
    if (init?.signal?.aborted) {
      throw new Error('Operation aborted');
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`网络请求失败 [${method} ${sanitizeUrl(url)}]：${rawMsg}`);
  } finally {
    init?.signal?.removeEventListener('abort', onAbort);
  }

  const status = Number(xhr.status ?? 0);
  if (status === 0) {
    throw new Error(`网络请求失败 [${method} ${sanitizeUrl(url)}]：无法连接到服务器或连接被中断`);
  }

  const localBytes = toLocalUint8Array(xhr.response) ?? new Uint8Array(0);
  const statusText = String(xhr.statusText ?? '');

  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: {
      get(name: string): string | null {
        try {
          return typeof xhr.getResponseHeader === 'function' ? xhr.getResponseHeader(name) ?? null : null;
        } catch {
          return null;
        }
      },
    },
    async arrayBuffer(): Promise<ArrayBuffer> {
      return localBytes.buffer as ArrayBuffer;
    },
    async text(): Promise<string> {
      if (localBytes.byteLength > 0) {
        return strFromU8(localBytes);
      }
      return typeof xhr.responseText === 'string' ? xhr.responseText : '';
    },
    async json(): Promise<unknown> {
      const text = localBytes.byteLength > 0
        ? strFromU8(localBytes)
        : typeof xhr.responseText === 'string'
          ? xhr.responseText
          : '';
      return JSON.parse(text);
    },
  };
}

async function requestViaFetch(
  method: string,
  url: string,
  init: Parameters<HttpFetch>[1]
): Promise<HttpResponseLike> {
  const mainWin = getHostWindow();
  const useMainWinFetch = typeof globalThis.fetch !== 'function' && typeof mainWin?.fetch === 'function';
  const fetchFn = useMainWinFetch
    ? mainWin!.fetch!.bind(mainWin)
    : typeof globalThis.fetch === 'function'
      ? globalThis.fetch.bind(globalThis)
      : undefined;

  if (!fetchFn) {
    throw new Error('当前 Zotero 运行环境中未找到 fetch API，无法发起网络请求。');
  }

  let body: BodyInit | undefined;
  if (init?.body !== undefined) {
    if (typeof init.body === 'string') {
      body = init.body;
    } else {
      const localBytes = toLocalUint8Array(init.body);
      if (!localBytes) {
        throw new Error(`无法序列化请求体（类型：${Object.prototype.toString.call(init.body)}），已中止请求以避免上传空文件。`);
      }
      if (useMainWinFetch && mainWin?.Uint8Array) {
        body = copyToHostUint8Array(localBytes, mainWin.Uint8Array) as unknown as BodyInit;
      } else {
        body = localBytes as unknown as BodyInit;
      }
    }
  }

  let headers: HeadersInit | undefined;
  if (init?.headers && Object.keys(init.headers).length > 0) {
    if (useMainWinFetch && typeof mainWin?.Headers === 'function') {
      const winHeaders = new mainWin.Headers();
      for (const [k, v] of Object.entries(init.headers)) {
        winHeaders.set(k, v);
      }
      headers = winHeaders;
    } else {
      headers = init.headers;
    }
  }

  const rawSignal = init?.signal;
  // The plugin sandbox can expose fetch without exposing AbortSignal.
  // A native signal created by the host window must still reach Gecko's fetch,
  // otherwise a timeout only stops the caller and the request can be retried.
  const isNativeSignal = rawSignal && (
    (typeof globalThis.AbortSignal === 'function' && rawSignal instanceof globalThis.AbortSignal) ||
    (typeof mainWin?.AbortSignal === 'function' && rawSignal instanceof mainWin.AbortSignal)
  );

  if (rawSignal?.aborted) {
    throw new Error('Operation aborted');
  }

  const runFetch = () => {
    const reqInit: RequestInit = { method };
    if (headers !== undefined) reqInit.headers = headers;
    if (body !== undefined) reqInit.body = body;
    if (isNativeSignal) reqInit.signal = rawSignal;
    return fetchFn(url, reqInit);
  };

  try {
    const res = rawSignal && !isNativeSignal
      ? await raceWithAbort(runFetch(), rawSignal)
      : await runFetch();
    return wrapFetchResponse(res, rawSignal);
  } catch (err) {
    if (rawSignal?.aborted) {
      throw new Error('Operation aborted');
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`网络请求失败 [${method} ${sanitizeUrl(url)}]：${rawMsg}`);
  }
}

/**
 * Unified HTTP adapter for Zotero 7-11:
 * - PUT binary uploads (e.g. Aliyun OSS presigned URLs): use fetch first to avoid
 *   injected headers breaking signatures; fall back to Zotero.HTTP.request on network error.
 * - GET/POST/etc. (MinerU API, CDN ZIP downloads, LLM APIs): use privileged
 *   Zotero.HTTP.request first to completely bypass browser CORS restrictions.
 */
export const zoteroFetch: HttpFetch = async (url, init) => {
  const method = (init?.method ?? 'GET').toUpperCase();
  const hasZoteroHTTP = typeof Zotero?.HTTP?.request === 'function';

  if (method === 'PUT' || init?.stream === true) {
    try {
      return await requestViaFetch(method, url, init);
    } catch (err) {
      if (init?.signal?.aborted || !hasZoteroHTTP) throw err;
      return await requestViaZoteroHTTP(method, url, init);
    }
  }

  if (hasZoteroHTTP) {
    return await requestViaZoteroHTTP(method, url, init);
  }

  return await requestViaFetch(method, url, init);
};
