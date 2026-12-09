/**
 * Bounded Web Fetch response reading and adapter envelope unwrapping helpers.
 */

import { QwenError, QwenErrorCode, redactSecrets } from './errors.js';

export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface ReadResponseTextOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export async function readResponseText(
  response: Response,
  options: ReadResponseTextOptions = {},
): Promise<string> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!response.body) return '';

  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
    timer = setTimeout(
      () => ac.abort(new DOMException(`response body timeout after ${options.timeoutMs}ms`, 'TimeoutError')),
      options.timeoutMs,
    );
  }
  const signal = options.signal ? AbortSignal.any([options.signal, ac.signal]) : ac.signal;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let out = '';

  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          throw new QwenError(
            QwenErrorCode.API_ERROR,
            `响应体超过 ${maxBytes} 字节上限，已中止读取。`,
          );
        }
        out += decoder.decode(value, { stream: true });
      }
    }
    out += decoder.decode();
    return out;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parsePositiveSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

export function normalizeTimestampIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return new Date(num > 1e12 ? num : num * 1000).toISOString();
      }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

export function futureIsoOrNull(iso: string | null, now = Date.now()): string | null {
  if (iso === null) return null;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts > now ? iso : null;
}

/**
 * Unwrap standard QwenWork `/api/v1/adapter/*` `{ code: "ok", data: { ... } }` envelope.
 */
export function unwrapAdapterData(payload: unknown, operation: string): Record<string, unknown> {
  if (!isRecord(payload)) {
    throw new QwenError(QwenErrorCode.API_ERROR, `${operation}: 响应不是 JSON 对象。`);
  }
  if (typeof payload.code === 'string' && payload.code !== 'ok') {
    const msg = asNonEmptyString(payload.message) ?? payload.code;
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `${operation} 返回错误状态 ${payload.code}: ${redactSecrets(msg, 200)}`,
    );
  }
  if (isRecord(payload.data)) {
    return payload.data;
  }
  return payload;
}

export function pickRequestId(headers: Headers): string | undefined {
  for (const name of ['x-mm-trace-id', 'x-request-id', 'x-qoder-request-id', 'request-id', 'x-trace-id']) {
    const value = headers.get(name);
    if (value !== null && value.trim() !== '') return value.trim();
  }
  return undefined;
}
