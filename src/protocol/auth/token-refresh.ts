/**
 * T1 device token refresh aligned with QwenWork 2.0.2:
 * POST /api/v1/deviceToken/refresh
 * Sends { refresh_token, target: "c" | "biz", team_id?, client_id, redirect_uri }.
 */

import { siteOf, type SiteId } from '../../shared/sites.js';
import { QwenError, QwenErrorCode, redactSecrets } from '../errors.js';
import { buildGatewayClientHeaders } from '../headers.js';
import {
  asNonEmptyString,
  futureIsoOrNull,
  isRecord,
  normalizeTimestampIso,
  parsePositiveSeconds,
  readResponseText,
} from '../http.js';
import { decodeJwtPayload, type StoredCredential } from './credentials.js';

export const REFRESH_PATH = '/api/v1/deviceToken/refresh';

export interface ParsedRefreshResponse {
  readonly token: string;
  readonly refreshToken: string | null;
  readonly expiresAt: string | null;
  readonly refreshTokenExpiresAt: string | null;
}

export function buildRefreshRequestBody(
  credential: Pick<StoredCredential, 'refreshToken' | 'accountTarget' | 'user'>,
  siteId: SiteId,
): Record<string, unknown> {
  const site = siteOf(siteId);
  const base: Record<string, unknown> =
    credential.accountTarget === 'biz' && credential.user.teamId
      ? {
          refresh_token: credential.refreshToken,
          target: 'biz',
          team_id: credential.user.teamId,
        }
      : {
          refresh_token: credential.refreshToken,
          target: credential.accountTarget,
        };

  return {
    ...base,
    client_id: site.clientId,
    redirect_uri: site.redirectUri,
  };
}

export function parseRefreshResponse(json: unknown, now = Date.now()): ParsedRefreshResponse {
  const root = isRecord(json) ? json : {};
  const inner = isRecord(root.data) ? root.data : null;

  const pickString = (...keys: string[]): string | null => {
    for (const src of inner ? [inner, root] : [root]) {
      for (const key of keys) {
        const value = asNonEmptyString(src[key]);
        if (value !== null) return value;
      }
    }
    return null;
  };

  const pickRaw = (...keys: string[]): unknown => {
    for (const src of inner ? [inner, root] : [root]) {
      for (const key of keys) {
        if (src[key] !== undefined && src[key] !== null) return src[key];
      }
    }
    return undefined;
  };

  const token = pickString('device_token', 'deviceToken', 'token', 'access_token', 'accessToken');
  if (token === null) {
    throw new QwenError(QwenErrorCode.REFRESH_REJECTED, 'Token 续期响应缺少有效访问令牌。');
  }

  const refreshToken = pickString('refresh_token', 'refreshToken');
  const explicitExpiresAt = normalizeTimestampIso(pickRaw('expires_at', 'expiresAt'));
  const expiresInSec = parsePositiveSeconds(pickRaw('expires_in', 'expiresIn'));
  const relativeExpiresAt =
    expiresInSec !== null ? new Date(now + expiresInSec * 1000).toISOString() : null;
  const jwtClaims = decodeJwtPayload(token);
  const jwtExpiresAt = normalizeTimestampIso(jwtClaims?.exp);

  const expiresAt =
    futureIsoOrNull(explicitExpiresAt, now) ??
    futureIsoOrNull(relativeExpiresAt, now) ??
    futureIsoOrNull(jwtExpiresAt, now);

  const explicitRefreshExpiresAt = normalizeTimestampIso(
    pickRaw('refresh_token_expires_at', 'refreshTokenExpiresAt'),
  );
  const refreshExpiresInSec = parsePositiveSeconds(
    pickRaw('refresh_token_expires_in', 'refreshTokenExpiresIn'),
  );
  const relativeRefreshExpiresAt =
    refreshExpiresInSec !== null ? new Date(now + refreshExpiresInSec * 1000).toISOString() : null;

  const refreshTokenExpiresAt =
    futureIsoOrNull(explicitRefreshExpiresAt, now) ??
    futureIsoOrNull(relativeRefreshExpiresAt, now);

  return {
    token,
    refreshToken,
    expiresAt,
    refreshTokenExpiresAt,
  };
}

export async function refreshDeviceToken(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly credential: StoredCredential;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: number;
}): Promise<ParsedRefreshResponse> {
  const { siteId, endpoint, credential, fetchImpl, timeoutMs = 15_000, now = Date.now() } = options;
  const site = siteOf(siteId);
  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new DOMException(`refresh timeout after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  const signal = options.signal ? AbortSignal.any([options.signal, ac.signal]) : ac.signal;

  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(`${endpoint}${REFRESH_PATH}`, {
      method: 'POST',
      headers: {
        ...buildGatewayClientHeaders(site),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildRefreshRequestBody(credential, siteId)),
      signal,
    });
    text = await readResponseText(response, { signal, maxBytes: 256 * 1024 });
  } catch (error) {
    if (error instanceof QwenError) throw error;
    throw new QwenError(
      QwenErrorCode.REFRESH_NETWORK,
      `Token 续期网络失败：${redactSecrets(error)}`,
      { cause: error, retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const rejected = response.status === 400 || response.status === 401 || response.status === 403;
    throw new QwenError(
      rejected ? QwenErrorCode.REFRESH_REJECTED : QwenErrorCode.REFRESH_NETWORK,
      `Token 续期失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status, retryable: !rejected },
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new QwenError(QwenErrorCode.REFRESH_REJECTED, 'Token 续期响应不是合法 JSON。', {
      cause: error,
    });
  }
  return parseRefreshResponse(json, now);
}
