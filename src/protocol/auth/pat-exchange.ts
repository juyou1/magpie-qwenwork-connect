/**
 * Headless Personal Access Token (PAT) exchange aligned with QwenWork 2.0.2:
 * POST /api/v1/jobToken/exchange { personal_token }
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
import {
  decodeJwtPayload,
  getOrCreateMachineId,
  normalizeCredential,
  type StoredCredential,
} from './credentials.js';

export const PAT_EXCHANGE_PATH = '/api/v1/jobToken/exchange';

export interface ExchangePatOptions {
  readonly siteId: SiteId;
  readonly personalToken: string;
  readonly gatewayOrigin?: string;
  readonly machineId?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: number;
}

export async function exchangePersonalAccessToken(
  options: ExchangePatOptions,
): Promise<StoredCredential> {
  const pat = options.personalToken.trim();
  if (pat === '') {
    throw new QwenError(QwenErrorCode.PAT_INVALID, 'Personal Access Token 不能为空。');
  }

  const site = siteOf(options.siteId);
  const endpoint = (options.gatewayOrigin ?? site.gateway).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const now = options.now ?? Date.now();

  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new DOMException(`jobToken/exchange timeout after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  const signal = options.signal ? AbortSignal.any([options.signal, ac.signal]) : ac.signal;

  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(`${endpoint}${PAT_EXCHANGE_PATH}`, {
      method: 'POST',
      headers: {
        ...buildGatewayClientHeaders(site),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ personal_token: pat }),
      signal,
    });
    text = await readResponseText(response, { signal, maxBytes: 256 * 1024 });
  } catch (error) {
    if (error instanceof QwenError) throw error;
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `PAT 换取登录态失败（网络错误）：${redactSecrets(error)}`,
      { cause: error, retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const rejected = response.status >= 400 && response.status < 500;
    throw new QwenError(
      rejected ? QwenErrorCode.PAT_INVALID : QwenErrorCode.API_ERROR,
      `PAT 换取登录态失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status, retryable: !rejected },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, 'PAT 响应不是合法 JSON。', { cause: error });
  }

  const root = isRecord(parsed) ? parsed : {};
  const data = isRecord(root.data) ? root.data : root;
  const token = asNonEmptyString(data.token) ?? asNonEmptyString(data.access_token);
  if (token === null) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, 'PAT 响应缺少有效的 token。');
  }

  const refreshToken = asNonEmptyString(data.refresh_token) ?? '';
  const claims = decodeJwtPayload(token) ?? {};
  const expiresInSec = parsePositiveSeconds(data.expires_in ?? data.expiresIn);
  const expiresAt =
    futureIsoOrNull(normalizeTimestampIso(data.expires_at ?? data.expiresAt), now) ??
    (expiresInSec !== null ? new Date(now + expiresInSec * 1000).toISOString() : null) ??
    futureIsoOrNull(normalizeTimestampIso(claims.exp), now);

  const refreshExpiresInSec = parsePositiveSeconds(
    data.refresh_token_expires_in ?? data.refreshTokenExpiresIn,
  );
  const refreshTokenExpiresAt =
    futureIsoOrNull(
      normalizeTimestampIso(data.refresh_token_expires_at ?? data.refreshTokenExpiresAt),
      now,
    ) ??
    (refreshExpiresInSec !== null
      ? new Date(now + refreshExpiresInSec * 1000).toISOString()
      : null);

  const machineId = options.machineId ?? (await getOrCreateMachineId());
  return normalizeCredential(
    {
      schemaVersion: 3,
      token,
      refreshToken,
      expiresAt,
      refreshTokenExpiresAt,
      loginDeviceId: machineId,
      loginMethod: 'pat',
      gatewayOrigin: options.gatewayOrigin,
      user: {
        id: asNonEmptyString(claims.user_id) ?? asNonEmptyString(claims.sub),
        name: asNonEmptyString(claims.username),
        username: asNonEmptyString(claims.username),
        email: asNonEmptyString(claims.email),
        organizationId: asNonEmptyString(claims.biz_org_id) ?? asNonEmptyString(claims.org_id),
        teamId: asNonEmptyString(claims.team_id),
        dataPolicyAgreed: true,
      },
    },
    options.siteId,
  );
}
