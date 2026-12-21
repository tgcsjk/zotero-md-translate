export interface CompatAbortSignal {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

export interface CompatAbortController {
  readonly signal: AbortSignal;
  abort(): void;
}

interface HostWindowExtras {
  AbortController?: new () => AbortController;
  AbortSignal?: { new (): AbortSignal; prototype: object };
  Headers?: new () => Headers;
  Uint8Array?: typeof Uint8Array;
  fetch?: typeof fetch;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  Event?: typeof Event;
}

export function getHostWindow(): (Window & HostWindowExtras) | undefined {
  try {
    const win = Zotero.getMainWindow?.() ?? Zotero.getMainWindows?.()?.[0];
    return win as (Window & HostWindowExtras) | undefined;
  } catch {
    return undefined;
  }
}

export function safeSetTimeout(fn: () => void, ms: number): unknown {
  if (typeof globalThis.setTimeout === 'function') {
    return globalThis.setTimeout(fn, ms);
  }
  const win = getHostWindow();
  if (win && typeof win.setTimeout === 'function') {
    return win.setTimeout(fn, ms);
  }
  // Last-resort synchronous guard (should never hit inside Zotero desktop)
  return 0;
}

export function safeClearTimeout(id: unknown): void {
  if (id === null || id === undefined) return;
  if (typeof globalThis.clearTimeout === 'function') {
    globalThis.clearTimeout(id as ReturnType<typeof setTimeout>);
    return;
  }
  const win = getHostWindow();
  if (win && typeof win.clearTimeout === 'function') {
    win.clearTimeout(id as ReturnType<typeof setTimeout>);
  }
}

/**
 * Creates an AbortController compatible with Zotero 10's bootstrap sandbox
 * where globalThis.AbortController may be undefined.
 * Prefers the main window's AbortController so its signal is native to mainWin.fetch.
 */
export function createAbortController(): CompatAbortController {
  const win = getHostWindow();
  if (win && typeof win.AbortController === 'function') {
    try {
      return new win.AbortController();
    } catch {
      // fall through
    }
  }
  if (typeof globalThis.AbortController === 'function') {
    try {
      return new globalThis.AbortController();
    } catch {
      // fall through
    }
  }

  // Pure-JS fallback AbortController
  let aborted = false;
  const listeners = new Set<() => void>();
  const onceListeners = new Set<() => void>();

  const signal: CompatAbortSignal = {
    get aborted() {
      return aborted;
    },
    addEventListener(type, listener, options) {
      if (type !== 'abort') return;
      if (aborted) {
        listener();
        return;
      }
      listeners.add(listener);
      if (options?.once) onceListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type !== 'abort') return;
      listeners.delete(listener);
      onceListeners.delete(listener);
    },
  };

  return {
    signal: signal as unknown as AbortSignal,
    abort() {
      if (aborted) return;
      aborted = true;
      for (const fn of Array.from(listeners)) {
        if (onceListeners.has(fn)) {
          listeners.delete(fn);
          onceListeners.delete(fn);
        }
        try {
          fn();
        } catch {
          // ignore listener errors
        }
      }
    },
  };
}

export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Operation aborted'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export function safeSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Operation aborted'));
      return;
    }
    const timer = safeSetTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      safeClearTimeout(timer);
      reject(new Error('Operation aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Safely copies binary data (Uint8Array, ArrayBuffer, or TypedArray view) from ANY
 * JS realm/compartment (such as Zotero's IOUtils.read() or Response.arrayBuffer())
 * into a pure local-realm Uint8Array without relying on `instanceof`.
 */
export function toLocalUint8Array(data: unknown): Uint8Array | null {
  if (!data || typeof data !== 'object') return null;

  const tag = Object.prototype.toString.call(data);
  if (tag === '[object ArrayBuffer]') {
    const ab = data as ArrayBuffer;
    const len = ab.byteLength;
    if (typeof len !== 'number' || len < 0) return null;
    const src = new Uint8Array(ab);
    const out = new Uint8Array(len);
    try {
      out.set(src);
    } catch {
      for (let i = 0; i < len; i++) out[i] = src[i];
    }
    return out;
  }

  let isView = false;
  try {
    isView = ArrayBuffer.isView(data);
  } catch {
    isView = false;
  }

  if (
    isView ||
    tag === '[object Uint8Array]' ||
    tag === '[object Int8Array]' ||
    tag === '[object Uint8ClampedArray]'
  ) {
    const view = data as { buffer?: ArrayBuffer; byteOffset?: number; byteLength?: number; length?: number; [i: number]: number };
    const byteLength = typeof view.byteLength === 'number' ? view.byteLength : typeof view.length === 'number' ? view.length : -1;
    if (byteLength < 0) return null;

    const out = new Uint8Array(byteLength);
    if (byteLength === 0) return out;

    try {
      if (tag === '[object Uint8Array]') {
        out.set(view as unknown as Uint8Array);
        return out;
      }
      if (view.buffer) {
        const src = new Uint8Array(view.buffer, view.byteOffset ?? 0, byteLength);
        out.set(src);
        return out;
      }
    } catch {
      // Fall back to byte-by-byte copy for strict Gecko Xray wrappers
    }

    for (let i = 0; i < byteLength; i++) {
      out[i] = view[i] ?? 0;
    }
    return out;
  }

  return null;
}

/**
 * Pure-JS query string parser (avoids bare URLSearchParams in bootstrap sandboxes).
 */
export function safeParseQueryString(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const cleaned = raw.trim().replace(/^\?/, '');
  if (!cleaned) return out;
  for (const part of cleaned.split('&')) {
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : '';
    try {
      const key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      const val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
      if (key) out[key] = val;
    } catch {
      if (rawKey) out[rawKey] = rawVal;
    }
  }
  return out;
}
