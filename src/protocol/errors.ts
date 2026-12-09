/**
 * Structured QwenWork v2 error taxonomy, secret redaction, and upstream
 * Anthropic / OpenAI error classification mapped to DSH LlmFailureCode.
 */

import type { StatusErrorPayload } from '../shared/contracts.js';

export type UpstreamLlmFailureCode =
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'OVERLOADED'
  | 'CONTEXT_OVERFLOW'
  | 'INVALID_REQUEST'
  | 'STREAM_CLOSED'
  | 'SERVER_ERROR';

export const QwenErrorCode = Object.freeze({
  CREDENTIALS_MISSING: 'CREDENTIALS_MISSING',
  TOKEN_EXPIRED_NO_REFRESH: 'TOKEN_EXPIRED_NO_REFRESH',
  REFRESH_REJECTED: 'REFRESH_REJECTED',
  REFRESH_NETWORK: 'REFRESH_NETWORK',
  MAAS_MINT_FAILED: 'MAAS_MINT_FAILED',
  MAAS_EXCHANGE_FAILED: 'MAAS_EXCHANGE_FAILED',
  PAT_INVALID: 'PAT_INVALID',
  API_UNAUTHORIZED: 'API_UNAUTHORIZED',
  API_ERROR: 'API_ERROR',
  CATALOG_SCHEMA_INVALID: 'CATALOG_SCHEMA_INVALID',
  SCHEMA_INVALID: 'SCHEMA_INVALID',
  TLS_CERTIFICATE: 'TLS_CERTIFICATE',
  SSE_OVERFLOW: 'SSE_OVERFLOW',
  CREDENTIAL_UNSAFE_FILE: 'CREDENTIAL_UNSAFE_FILE',
} as const);

export type QwenErrorCodeValue = (typeof QwenErrorCode)[keyof typeof QwenErrorCode];

export interface QwenErrorOptions {
  readonly status?: number;
  readonly cause?: unknown;
  readonly retryable?: boolean;
  readonly recovery?: string;
}

export class QwenError extends Error {
  readonly code: QwenErrorCodeValue;
  readonly status?: number;
  readonly retryable: boolean;
  readonly recovery: string;

  constructor(code: QwenErrorCodeValue, message: string, options: QwenErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'QwenError';
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.recovery = options.recovery ?? defaultRecovery(code);
  }

  toJSON(): StatusErrorPayload {
    return {
      code: this.code,
      message: this.message,
      recovery: this.recovery,
      retryable: this.retryable,
    };
  }
}

function defaultRecovery(code: QwenErrorCodeValue): string {
  switch (code) {
    case QwenErrorCode.CREDENTIALS_MISSING:
      return '请在 DSH「插件 → 千问办公」卡片中点击登录，或使用 PAT / CLI 登录。';
    case QwenErrorCode.TOKEN_EXPIRED_NO_REFRESH:
    case QwenErrorCode.REFRESH_REJECTED:
    case QwenErrorCode.API_UNAUTHORIZED:
      return '登录态已失效，请重新登录。';
    case QwenErrorCode.REFRESH_NETWORK:
      return '请检查网络连接或代理设置后重试。';
    case QwenErrorCode.MAAS_MINT_FAILED:
      return '无法从 /api/desktop-sessions 签发 MaaS 会话令牌，请确认账号权限与网络连通性。';
    case QwenErrorCode.MAAS_EXCHANGE_FAILED:
      return 'MaaS 会话令牌续签失败，系统将在下次请求时重新签发。';
    case QwenErrorCode.PAT_INVALID:
      return 'Personal Access Token 无效或已过期，请重新生成后再试。';
    case QwenErrorCode.CATALOG_SCHEMA_INVALID:
      return '模型目录响应不符合 chat-modes-v2 契约，请检查网关版本或网络代理。';
    case QwenErrorCode.TLS_CERTIFICATE:
      return '请配置 vpc.caCertPath 指定企业根证书，或在受控内网显式开启 vpc.insecureTls。';
    case QwenErrorCode.SSE_OVERFLOW:
      return '上游单个 SSE 事件超过 8 MiB 上限，请减少单次图片体积或拆分请求。';
    case QwenErrorCode.CREDENTIAL_UNSAFE_FILE:
      return '凭据文件不得为符号链接或硬链接，请移除后重新登录。';
    default:
      return '请稍后重试；若持续出现，请检查网络或重新登录。';
  }
}

export function isQwenError(error: unknown): error is QwenError {
  return error instanceof QwenError;
}

export function isAuthQwenError(error: unknown): boolean {
  if (!isQwenError(error)) return false;
  return (
    error.code === QwenErrorCode.CREDENTIALS_MISSING ||
    error.code === QwenErrorCode.TOKEN_EXPIRED_NO_REFRESH ||
    error.code === QwenErrorCode.REFRESH_REJECTED ||
    error.code === QwenErrorCode.API_UNAUTHORIZED
  );
}

const TLS_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export function isTlsCertError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>;
      if (typeof rec.code === 'string' && TLS_ERROR_CODES.has(rec.code)) return true;
      current = rec.cause;
    } else {
      break;
    }
  }
  return false;
}

export function redactSecrets(input: unknown, maxLength?: number): string {
  const raw =
    input instanceof Error
      ? input.message || input.name
      : typeof input === 'string'
        ? input
        : String(input ?? '');
  let clean = raw
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<REDACTED>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '<REDACTED_JWT>')
    .replace(
      /("(?:access_token|refresh_token|device_token|personal_token|token|api_key|apiKey|authorization)"\s*:\s*")[^"]*"/gi,
      '$1<REDACTED>"',
    )
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '<REDACTED_KEY>');

  if (typeof maxLength === 'number' && maxLength > 0 && clean.length > maxLength) {
    clean = `${clean.slice(0, maxLength)}…`;
  }
  return clean;
}

export interface ParsedUpstreamFailure {
  readonly status?: number;
  readonly code?: string;
  readonly type?: string;
  readonly message: string;
  readonly retryAfterMs?: number;
}

export interface ClassifiedUpstreamFailure {
  readonly llmCode: UpstreamLlmFailureCode;
  readonly message: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
}

export function parseRetryAfterHeader(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

/**
 * Parse standard OpenAI or Anthropic JSON error envelopes.
 */
export function parseUpstreamErrorText(text: string): ParsedUpstreamFailure {
  const trimmed = text.trim();
  if (trimmed === '') {
    return { message: '上游返回了空错误响应' };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const nested =
        typeof rec.error === 'object' && rec.error !== null && !Array.isArray(rec.error)
          ? (rec.error as Record<string, unknown>)
          : rec;
      const message =
        (typeof nested.message === 'string' && nested.message.trim()) ||
        (typeof rec.message === 'string' && rec.message.trim()) ||
        redactSecrets(trimmed, 300);
      const code =
        typeof nested.code === 'string' && nested.code !== ''
          ? nested.code
          : typeof rec.code === 'string' && rec.code !== ''
            ? rec.code
            : undefined;
      const type =
        typeof nested.type === 'string' && nested.type !== ''
          ? nested.type
          : typeof rec.type === 'string' && rec.type !== ''
            ? rec.type
            : undefined;
      return {
        ...(code !== undefined ? { code } : {}),
        ...(type !== undefined ? { type } : {}),
        message: redactSecrets(message, 400),
      };
    }
  } catch {
    /* plain text error body */
  }
  return { message: redactSecrets(trimmed, 400) };
}

export function classifyUpstreamFailure(
  failure: ParsedUpstreamFailure,
  opts: { readonly afterOutput?: boolean } = {},
): ClassifiedUpstreamFailure {
  const status = failure.status;
  const combined = `${failure.type ?? ''} ${failure.code ?? ''} ${failure.message}`.toLowerCase();

  if (status === 401 || status === 403 || /authentication_error|permission_error|unauthorized|invalid_api_key/.test(combined)) {
    return {
      llmCode: 'AUTH',
      message: failure.message,
      status,
    };
  }

  if (
    status === 429 ||
    /rate_limit|too_many_requests|quota_exceeded|insufficient_quota|额度|频繁/.test(combined)
  ) {
    return {
      llmCode: 'RATE_LIMIT',
      message: failure.message,
      status,
      retryAfterMs: failure.retryAfterMs,
    };
  }

  if (
    status === 529 ||
    /overloaded_error|overloaded|capacity|busy|服务繁忙/.test(combined)
  ) {
    return {
      llmCode: 'OVERLOADED',
      message: failure.message,
      status,
      retryAfterMs: failure.retryAfterMs,
    };
  }

  if (
    /context_length_exceeded|prompt is too long|maximum context length|too many tokens|input length.*exceed/.test(
      combined,
    )
  ) {
    return {
      llmCode: 'CONTEXT_OVERFLOW',
      message: failure.message,
      status,
    };
  }

  if (status !== undefined && status >= 400 && status < 500) {
    return {
      llmCode: 'INVALID_REQUEST',
      message: failure.message,
      status,
    };
  }

  if (opts.afterOutput) {
    return {
      llmCode: 'STREAM_CLOSED',
      message: failure.message,
      status,
      retryAfterMs: failure.retryAfterMs,
    };
  }

  return {
    llmCode: 'SERVER_ERROR',
    message: failure.message,
    status,
    retryAfterMs: failure.retryAfterMs,
  };
}
