/**
 * QwenWork 2.0.2 T1 -> T2 MaaS Session Credential Broker:
 * - Mints per-session short-lived MaaS Bearer keys via `POST /api/desktop-sessions`
 * - Rotates near-expiry T2 keys via `POST {maasBase}/v1/access-tokens/exchange` at ttl/2
 * - Singleflight per session, identity-scope isolated, targeted 401 invalidation
 */

import crypto from 'node:crypto';
import { siteOf, type SiteId } from '../../shared/sites.js';
import { QwenError, QwenErrorCode, redactSecrets } from '../errors.js';
import { buildGatewayClientHeaders } from '../headers.js';
import { asFiniteNumber, asNonEmptyString, isRecord, readResponseText } from '../http.js';

export const DESKTOP_SESSIONS_PATH = '/api/desktop-sessions';
export const ACCESS_TOKEN_EXCHANGE_PATH = '/v1/access-tokens/exchange';

const DEFAULT_SESSION_SCOPE = '__default__';
const DEFAULT_REFRESH_LEAD_MS = 600_000;
const ROTATION_RETRY_DELAY_MS = 30_000;

export interface MaasSessionCredential {
  readonly credentialId: string;
  readonly accessToken: string;
  readonly baseUrl: string;
  readonly sessionId: string;
  readonly expiresAtMs: number;
  readonly ttlMs: number;
}

export interface MaasSessionBrokerOptions {
  readonly siteId: SiteId;
  readonly getHostToken: () => Promise<{
    readonly token: string;
    readonly endpoint: string;
    readonly identityScopeKey: string;
  }>;
  readonly fetchImpl: (endpoint: string, url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

function fingerprintToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
}

function normalizeMaasBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `/api/desktop-sessions` validates `session_id` strictly as a UUID.
 * - Valid UUIDs are preserved verbatim (lowercased).
 * - Non-UUID session IDs (such as DSH `session-<uuid>` or arbitrary IDs) are
 *   deterministically mapped to a stable RFC-4122 v5-shaped UUID so all turns
 *   in the same conversation share one MaaS session & prompt cache.
 */
export function normalizeDesktopSessionUuid(sessionId: string | undefined): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase();

  const digest = crypto.createHash('sha256').update(`dsh-qwenwork-session:${trimmed}`).digest();
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function normalizeSessionKey(sessionId: string | undefined): string {
  return normalizeDesktopSessionUuid(sessionId) ?? DEFAULT_SESSION_SCOPE;
}

function computeRefreshLeadMs(ttlMs: number): number {
  return ttlMs > 0 ? Math.floor(ttlMs / 2) : DEFAULT_REFRESH_LEAD_MS;
}

export class MaasSessionBroker {
  private readonly siteId: SiteId;
  private readonly getHostToken: MaasSessionBrokerOptions['getHostToken'];
  private readonly fetchImpl: MaasSessionBrokerOptions['fetchImpl'];
  private readonly timeoutMs: number;
  private readonly now: () => number;

  private readonly credentials = new Map<string, MaasSessionCredential>();
  private readonly inflight = new Map<string, Promise<MaasSessionCredential>>();
  private readonly rotationRetryAfter = new Map<string, number>();
  private activeIdentityScope: string | undefined;
  private lastKnownBaseUrl: string | undefined;

  constructor(options: MaasSessionBrokerOptions) {
    this.siteId = options.siteId;
    this.getHostToken = options.getHostToken;
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.now = options.now ?? Date.now;
  }

  getLastKnownBaseUrl(): string | undefined {
    return this.lastKnownBaseUrl;
  }

  async acquire(params: {
    readonly sessionId?: string;
    readonly rejectedCredentialId?: string;
    readonly signal?: AbortSignal;
  } = {}): Promise<MaasSessionCredential> {
    const host = await this.getHostToken();
    this.ensureIdentityScope(host.identityScopeKey);

    const scope = normalizeSessionKey(params.sessionId);
    if (params.rejectedCredentialId !== undefined) {
      this.invalidate(scope, params.rejectedCredentialId);
    }

    const cached = this.credentials.get(scope);
    if (cached !== undefined && this.isUsable(cached, scope)) {
      return cached;
    }

    const pending = this.inflight.get(scope);
    if (pending !== undefined) {
      return pending;
    }

    const identityAtStart = host.identityScopeKey;
    const run = this.resolveFresh(scope, params.sessionId, cached, host, params.signal)
      .then((next) => {
        if (this.activeIdentityScope === identityAtStart) {
          this.credentials.set(scope, next);
          this.lastKnownBaseUrl = next.baseUrl;
        }
        return next;
      })
      .finally(() => {
        if (this.inflight.get(scope) === run) {
          this.inflight.delete(scope);
        }
      });

    this.inflight.set(scope, run);
    return run;
  }

  invalidate(sessionId: string | undefined, credentialId?: string): void {
    const scope = normalizeSessionKey(sessionId);
    const current = this.credentials.get(scope);
    if (current === undefined) return;
    if (credentialId !== undefined && current.credentialId !== credentialId) return;
    this.credentials.delete(scope);
    this.rotationRetryAfter.delete(scope);
  }

  clear(): void {
    this.credentials.clear();
    this.inflight.clear();
    this.rotationRetryAfter.clear();
    this.activeIdentityScope = undefined;
    this.lastKnownBaseUrl = undefined;
  }

  private ensureIdentityScope(identityScopeKey: string): void {
    if (this.activeIdentityScope !== identityScopeKey) {
      this.credentials.clear();
      this.inflight.clear();
      this.rotationRetryAfter.clear();
      this.activeIdentityScope = identityScopeKey;
    }
  }

  private isExpired(cred: MaasSessionCredential): boolean {
    return cred.expiresAtMs > 0 && cred.expiresAtMs <= this.now();
  }

  private isUsable(cred: MaasSessionCredential, scope: string): boolean {
    if (cred.expiresAtMs === 0) return true;
    if (this.isExpired(cred)) return false;
    const retryAfter = this.rotationRetryAfter.get(scope) ?? 0;
    if (retryAfter > this.now()) return true;
    return cred.expiresAtMs - this.now() > computeRefreshLeadMs(cred.ttlMs);
  }

  private async resolveFresh(
    scope: string,
    requestedSessionId: string | undefined,
    existing: MaasSessionCredential | undefined,
    host: { readonly token: string; readonly endpoint: string },
    signal?: AbortSignal,
  ): Promise<MaasSessionCredential> {
    if (existing !== undefined && !this.isExpired(existing) && existing.ttlMs > 0) {
      const exchanged = await this.exchange(existing, signal);
      if (exchanged.status === 'success') {
        this.rotationRetryAfter.delete(scope);
        return exchanged.credential;
      }
      if (exchanged.status === 'unavailable') {
        this.rotationRetryAfter.set(scope, this.now() + ROTATION_RETRY_DELAY_MS);
        return existing;
      }
      this.rotationRetryAfter.delete(scope);
    }

    return this.mint(host.endpoint, host.token, requestedSessionId, signal);
  }

  private async mint(
    gatewayOrigin: string,
    hostToken: string,
    requestedSessionId: string | undefined,
    signal?: AbortSignal,
  ): Promise<MaasSessionCredential> {
    const site = siteOf(this.siteId);
    const url = `${gatewayOrigin}${DESKTOP_SESSIONS_PATH}`;
    const sessionUuid = normalizeDesktopSessionUuid(requestedSessionId);
    const requestBody = sessionUuid ? { session_id: sessionUuid } : {};

    const ac = new AbortController();
    const timer = setTimeout(
      () => ac.abort(new DOMException(`desktop-sessions timeout after ${this.timeoutMs}ms`, 'TimeoutError')),
      this.timeoutMs,
    );
    const reqSignal = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;

    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(gatewayOrigin, url, {
        method: 'POST',
        headers: {
          ...buildGatewayClientHeaders(site, { token: hostToken }),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
        signal: reqSignal,
      });
      text = await readResponseText(response, { signal: reqSignal, maxBytes: 128 * 1024 });
    } catch (error) {
      if (error instanceof QwenError) throw error;
      throw new QwenError(
        QwenErrorCode.MAAS_MINT_FAILED,
        `签发 MaaS 会话令牌失败（网络错误）：${redactSecrets(error)}`,
        { cause: error, retryable: true },
      );
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 401 || response.status === 403) {
      throw new QwenError(
        QwenErrorCode.API_UNAUTHORIZED,
        `签发 MaaS 会话令牌鉴权失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
        { status: response.status, retryable: false },
      );
    }
    if (!response.ok) {
      throw new QwenError(
        QwenErrorCode.MAAS_MINT_FAILED,
        `签发 MaaS 会话令牌失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
        {
          status: response.status,
          retryable: response.status >= 500 || response.status === 429,
        },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new QwenError(QwenErrorCode.MAAS_MINT_FAILED, 'MaaS 签发响应不是合法 JSON。', {
        cause: error,
      });
    }
    if (!isRecord(parsed)) {
      throw new QwenError(QwenErrorCode.MAAS_MINT_FAILED, 'MaaS 签发响应格式无效。');
    }

    const accessToken = asNonEmptyString(parsed.access_token);
    const sessionId = asNonEmptyString(parsed.session_id);
    const baseUrlRaw = asNonEmptyString(parsed.base_url);
    if (accessToken === null) {
      throw new QwenError(QwenErrorCode.MAAS_MINT_FAILED, 'MaaS 签发响应缺少 access_token。');
    }
    if (sessionId === null) {
      throw new QwenError(QwenErrorCode.MAAS_MINT_FAILED, 'MaaS 签发响应缺少 session_id。');
    }
    if (sessionUuid && sessionUuid !== sessionId.toLowerCase()) {
      throw new QwenError(
        QwenErrorCode.MAAS_MINT_FAILED,
        'MaaS 签发响应返回的 session_id 与请求不一致。',
      );
    }
    if (baseUrlRaw === null) {
      throw new QwenError(QwenErrorCode.MAAS_MINT_FAILED, 'MaaS 签发响应缺少 base_url。');
    }

    const expiresAtMs = asFiniteNumber(parsed.expires_at_ms) ?? 0;
    const ttlMs = asFiniteNumber(parsed.ttl_ms) ?? 0;

    return {
      credentialId: fingerprintToken(accessToken),
      accessToken,
      baseUrl: normalizeMaasBaseUrl(baseUrlRaw),
      sessionId,
      expiresAtMs,
      ttlMs,
    };
  }

  private async exchange(
    current: MaasSessionCredential,
    signal?: AbortSignal,
  ): Promise<
    | { readonly status: 'success'; readonly credential: MaasSessionCredential }
    | { readonly status: 'rejected' }
    | { readonly status: 'unavailable' }
  > {
    const url = `${current.baseUrl}${ACCESS_TOKEN_EXCHANGE_PATH}`;
    const ac = new AbortController();
    const timer = setTimeout(
      () => ac.abort(new DOMException(`access-tokens/exchange timeout after ${this.timeoutMs}ms`, 'TimeoutError')),
      this.timeoutMs,
    );
    const reqSignal = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;

    try {
      const response = await this.fetchImpl(current.baseUrl, url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${current.accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ ttl_ms: current.ttlMs }),
        signal: reqSignal,
      });
      const text = await readResponseText(response, { signal: reqSignal, maxBytes: 64 * 1024 });
      if (!response.ok) {
        return { status: response.status === 401 ? 'rejected' : 'unavailable' };
      }
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) return { status: 'unavailable' };
      const accessToken = asNonEmptyString(parsed.access_token);
      const expiresAtMs =
        asFiniteNumber(parsed.expires_at_ms) ?? asFiniteNumber(parsed.expires_at) ?? 0;
      if (accessToken === null || expiresAtMs <= 0) {
        return { status: 'unavailable' };
      }
      return {
        status: 'success',
        credential: {
          ...current,
          credentialId: fingerprintToken(accessToken),
          accessToken,
          expiresAtMs,
        },
      };
    } catch {
      return { status: 'unavailable' };
    } finally {
      clearTimeout(timer);
    }
  }
}
