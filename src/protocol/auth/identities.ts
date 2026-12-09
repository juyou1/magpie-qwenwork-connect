/**
 * QwenWork 2.0.2 multi-identity directory and hot identity switch:
 * - GET  /api/v1/adapter/auth/identities
 * - POST /api/v1/adapter/auth/switch
 */

import type { IdentityItem } from '../../shared/contracts.js';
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
  unwrapAdapterData,
} from '../http.js';
import {
  decodeJwtPayload,
  normalizeCredential,
  type AccountTarget,
  type StoredCredential,
} from './credentials.js';

export const AUTH_IDENTITIES_PATH = '/api/v1/adapter/auth/identities';
export const AUTH_SWITCH_PATH = '/api/v1/adapter/auth/switch';

export function parseIdentitiesPayload(
  payload: unknown,
  currentCredential: StoredCredential,
): IdentityItem[] {
  const root = isRecord(payload) ? payload : {};
  const data = isRecord(root.data) ? root.data : root;
  const rawList = Array.isArray(data.identities) ? data.identities : [];

  const out: IdentityItem[] = [];
  for (const raw of rawList) {
    if (!isRecord(raw)) continue;
    const userId = asNonEmptyString(raw.user_id) ?? asNonEmptyString(raw.userId);
    if (userId === null) continue;
    const orgId = asNonEmptyString(raw.org_id) ?? asNonEmptyString(raw.orgId);
    const teamId = asNonEmptyString(raw.team_id) ?? asNonEmptyString(raw.teamId);
    const orgType = asNonEmptyString(raw.org_type) ?? asNonEmptyString(raw.orgType);
    const target: AccountTarget =
      raw.target === 'c' || orgType === 'personal' || (orgId === null && teamId === null)
        ? 'c'
        : 'biz';

    const current =
      currentCredential.user.id === userId &&
      currentCredential.accountTarget === target &&
      (target === 'c' ||
        currentCredential.user.organizationId === orgId ||
        (teamId !== null && currentCredential.user.teamId === teamId));

    out.push({
      target,
      userId,
      username: asNonEmptyString(raw.username) ?? asNonEmptyString(raw.name) ?? userId,
      orgId,
      orgName: asNonEmptyString(raw.org_name) ?? asNonEmptyString(raw.orgName),
      teamId,
      teamName: asNonEmptyString(raw.team_name) ?? asNonEmptyString(raw.teamName),
      role: asNonEmptyString(raw.role),
      status: asNonEmptyString(raw.status) ?? 'active',
      hasActivePlan: raw.has_active_plan === true || raw.hasActivePlan === true,
      current,
    });
  }
  return out;
}

export async function fetchAuthIdentities(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly credential: StoredCredential;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<IdentityItem[]> {
  const { siteId, endpoint, credential, fetchImpl, timeoutMs = 15_000 } = options;
  const site = siteOf(siteId);
  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new DOMException(`auth/identities timeout after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  const signal = options.signal ? AbortSignal.any([options.signal, ac.signal]) : ac.signal;

  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(`${endpoint}${AUTH_IDENTITIES_PATH}`, {
      method: 'GET',
      headers: buildGatewayClientHeaders(site, { token: credential.token }),
      signal,
    });
    text = await readResponseText(response, { signal, maxBytes: 512 * 1024 });
  } catch (error) {
    if (error instanceof QwenError) throw error;
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `查询账号身份列表失败（网络错误）：${redactSecrets(error)}`,
      { cause: error, retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 || response.status === 403) {
    throw new QwenError(
      QwenErrorCode.API_UNAUTHORIZED,
      `查询账号身份列表鉴权失败（HTTP ${response.status}）`,
      { status: response.status },
    );
  }
  if (!response.ok) {
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `查询账号身份列表失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status, retryable: response.status >= 500 || response.status === 429 },
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '身份列表响应不是合法 JSON。', { cause: error });
  }

  return parseIdentitiesPayload(json, credential);
}

export interface SwitchIdentityTarget {
  readonly target: AccountTarget;
  readonly teamId?: string;
  readonly orgId?: string;
}

export async function switchAuthIdentity(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly credential: StoredCredential;
  readonly target: SwitchIdentityTarget;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: number;
}): Promise<StoredCredential> {
  const { siteId, endpoint, credential, target, fetchImpl, timeoutMs = 15_000, now = Date.now() } =
    options;
  if (target.target === 'biz' && (!target.teamId || target.teamId.trim() === '')) {
    throw new QwenError(QwenErrorCode.API_ERROR, '切换企业身份必须提供 teamId。');
  }

  const site = siteOf(siteId);
  const body =
    target.target === 'c'
      ? { target: 'c' }
      : { target: 'biz', team_id: target.teamId!.trim() };

  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new DOMException(`auth/switch timeout after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  const signal = options.signal ? AbortSignal.any([options.signal, ac.signal]) : ac.signal;

  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(`${endpoint}${AUTH_SWITCH_PATH}`, {
      method: 'POST',
      headers: {
        ...buildGatewayClientHeaders(site, { token: credential.token }),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });
    text = await readResponseText(response, { signal, maxBytes: 256 * 1024 });
  } catch (error) {
    if (error instanceof QwenError) throw error;
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `切换身份失败（网络错误）：${redactSecrets(error)}`,
      { cause: error, retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 || response.status === 403) {
    throw new QwenError(
      QwenErrorCode.API_UNAUTHORIZED,
      `切换身份鉴权失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status },
    );
  }
  if (!response.ok) {
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `切换身份失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status, retryable: response.status >= 500 || response.status === 429 },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '切换身份响应不是合法 JSON。', { cause: error });
  }

  const data = unwrapAdapterData(parsed, 'auth.switch');
  const nextToken = asNonEmptyString(data.access_token) ?? asNonEmptyString(data.token);
  if (nextToken === null) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '切换身份响应缺少 access_token。');
  }

  const identityRec = isRecord(data.identity) ? data.identity : null;
  const claims = decodeJwtPayload(nextToken) ?? {};
  const expiresInSec = parsePositiveSeconds(data.expires_in ?? data.expiresIn);
  const expiresAt =
    futureIsoOrNull(normalizeTimestampIso(data.expires_at ?? data.expiresAt), now) ??
    (expiresInSec !== null ? new Date(now + expiresInSec * 1000).toISOString() : null) ??
    futureIsoOrNull(normalizeTimestampIso(claims.exp), now);

  const nextRefreshToken =
    asNonEmptyString(data.refresh_token) ??
    asNonEmptyString(data.refreshToken) ??
    credential.refreshToken;

  const orgId =
    target.target === 'c'
      ? null
      : asNonEmptyString(identityRec?.org_id) ??
        asNonEmptyString(claims.biz_org_id) ??
        target.orgId ??
        null;
  const teamId =
    target.target === 'c'
      ? null
      : asNonEmptyString(identityRec?.team_id) ??
        asNonEmptyString(claims.team_id) ??
        target.teamId ??
        null;

  return normalizeCredential(
    {
      schemaVersion: 3,
      token: nextToken,
      refreshToken: nextRefreshToken,
      expiresAt,
      refreshTokenExpiresAt: credential.refreshTokenExpiresAt,
      loginDeviceId: credential.loginDeviceId,
      loginMethod: 'identity-switch',
      accountTarget: target.target,
      gatewayOrigin: credential.gatewayOrigin,
      user: {
        id:
          asNonEmptyString(claims.user_id) ??
          asNonEmptyString(claims.sub) ??
          credential.user.id,
        name: asNonEmptyString(claims.username) ?? credential.user.name,
        username: asNonEmptyString(claims.username) ?? credential.user.username,
        email: asNonEmptyString(claims.email) ?? credential.user.email,
        organizationId: orgId,
        teamId,
        dataPolicyAgreed: credential.user.dataPolicyAgreed,
      },
    },
    siteId,
  );
}
