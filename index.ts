/**
 * magpie / OpenCode provider plugin for QwenWork (千问办公), ported from
 * AlaIchhe/dsh-qwenwork-connect v2.0.0 (DSH plugin).
 *
 * Two providers are exported:
 *   - QwenWorkAuthPlugin     → `qwenwork`      (国内版, gateway.qwenwork.cn)
 *   - QwenWorkIntlAuthPlugin → `qwenwork-intl` (国际版, gateway.qwenwork.ai)
 *
 * Auth: official OAuth device flow (PKCE) or PAT exchange → T1 device token.
 * Requests: T1 → per-session T2 MaaS Bearer via MaasSessionBroker, then the
 * AI SDK talks to the MaaS gateway in each model's native protocol
 * (Anthropic Messages / OpenAI Chat Completions / OpenAI Responses).
 *
 * Only the two plugin functions are exported from this entry — magpie treats
 * every exported function as a plugin. Pure helpers live in ./lib.ts.
 */

import {
  buildAuthUrl,
  createPkce,
  credentialFromPollPayload,
  pollDeviceToken,
} from './src/protocol/auth/device-flow.js';
import {
  deriveIdentityScopeKey,
  isTokenExpired,
  normalizeCredential,
  type StoredCredential,
} from './src/protocol/auth/credentials.js';
import { exchangePersonalAccessToken } from './src/protocol/auth/pat-exchange.js';
import { refreshDeviceToken } from './src/protocol/auth/token-refresh.js';
import { MaasSessionBroker, normalizeDesktopSessionUuid } from './src/protocol/maas/session-broker.js';
import { fetchChatModesV2 } from './src/protocol/catalog/chat-modes-v2.js';
import { fetchAccountOverview } from './src/protocol/account/account-api.js';
import { buildMaasRequestHeaders } from './src/protocol/headers.js';
import { QwenError, QwenErrorCode, redactSecrets } from './src/protocol/errors.js';
import { SITE_CN, SITE_INTL, siteOf, type SiteId } from './src/shared/sites.js';
import {
  authToCredential,
  buildTargetUrl,
  credentialToAuthFields,
  FALLBACK_MODELS,
  mapCatalog,
  overviewToUsage,
  safeGatewayOrigin,
  type MagpieAuth,
} from './lib.js';

const ICON =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzNiIgaGVpZ2h0PSIzNiIgdmlld0JveD0iMCAwIDM2IDM2IiBmaWxsPSJub25lIj4NCiAgPGRlZnM+DQogICAgPGxpbmVhckdyYWRpZW50IGlkPSJxdy1yaW5nLWdyYWQiIHgxPSI3IiB5MT0iNiIgeDI9IjI5IiB5Mj0iMzAiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj4NCiAgICAgIDxzdG9wIG9mZnNldD0iMCUiIHN0b3AtY29sb3I9IiM0RjZFRjciIC8+DQogICAgICA8c3RvcCBvZmZzZXQ9IjEwMCUiIHN0b3AtY29sb3I9IiM3QjUyRUMiIC8+DQogICAgPC9saW5lYXJHcmFkaWVudD4NCiAgICA8bWFzayBpZD0icXctY3V0b3V0Ij4NCiAgICAgIDxyZWN0IHdpZHRoPSIzNiIgaGVpZ2h0PSIzNiIgZmlsbD0iI0ZGRkZGRiIgLz4NCiAgICAgIDxjaXJjbGUgY3g9IjE3LjUiIGN5PSIxNy41IiByPSI1LjUiIGZpbGw9IiMwMDAwMDAiIC8+DQogICAgPC9tYXNrPg0KICA8L2RlZnM+DQogIDxjaXJjbGUgY3g9IjE3LjUiIGN5PSIxNy41IiByPSIxMC41IiBmaWxsPSJ1cmwoI3F3LXJpbmctZ3JhZCkiIG1hc2s9InVybCgjcXctY3V0b3V0KSIgLz4NCiAgPHBhdGggZD0iTTIyLjIgMjIuMkwyNy44IDI3LjgiIHN0cm9rZT0iIzdCNTJFQyIgc3Ryb2tlLXdpZHRoPSIzLjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgLz4NCiAgPGNpcmNsZSBjeD0iMjYuNSIgY3k9IjkuNSIgcj0iMi4yIiBmaWxsPSIjNEY2RUY3IiAvPg0KPC9zdmc+DQo=';

const plainFetch = (_endpoint: string, url: string, init: RequestInit): Promise<Response> =>
  fetch(url, init);

function expiredError(message: string): Error {
  return Object.assign(new Error(message), { signIn: 'expired' });
}

function isAuthFailure(error: unknown): boolean {
  return (
    error instanceof QwenError &&
    (error.code === QwenErrorCode.API_UNAUTHORIZED || error.code === QwenErrorCode.REFRESH_REJECTED)
  );
}

/** Refresh T1 and persist the merged record into the current account scope. */
async function renewT1(
  client: any,
  providerId: string,
  auth: MagpieAuth,
  cred: StoredCredential,
  siteId: SiteId,
): Promise<StoredCredential> {
  const parsed = await refreshDeviceToken({
    siteId,
    endpoint: safeGatewayOrigin(cred, siteId),
    credential: cred,
    fetchImpl: globalThis.fetch,
  });
  const next: StoredCredential = {
    ...cred,
    token: parsed.token,
    refreshToken: parsed.refreshToken ?? cred.refreshToken,
    expiresAt: parsed.expiresAt,
    refreshTokenExpiresAt: parsed.refreshTokenExpiresAt ?? cred.refreshTokenExpiresAt,
  };
  try {
    await client?.auth?.set({
      path: { id: providerId },
      body: { ...auth, ...credentialToAuthFields(next) },
    });
  } catch {
    /* persistence is best-effort; the refreshed token still serves this request */
  }
  return next;
}

function createSitePlugin(siteId: SiteId) {
  const site = siteOf(siteId);
  const providerId = site.provider;

  return async (input: any) => {
    const client = input?.client;

    /** Current account credential, or undefined when signed out. */
    const currentCredential = async (getAuth: () => Promise<MagpieAuth | undefined>) => {
      const auth = await getAuth();
      return { auth, cred: authToCredential(auth, siteId) };
    };

    return {
      // ---- provider & pre-login models ------------------------------------
      config: async (cfg: any) => {
        cfg.provider ??= {};
        cfg.provider[providerId] ??= {
          name: site.label,
          npm: '@ai-sdk/openai-compatible',
          api: site.gateway,
          models: { ...FALLBACK_MODELS },
        };
      },

      // ---- login -----------------------------------------------------------
      auth: {
        provider: providerId,
        icon: ICON,
        refreshLead: 5 * 60 * 1000,
        methods: [
          {
            type: 'oauth',
            label: `Sign in with QwenWork (${siteId === SITE_CN ? '国内版' : '国际版'})`,
            async authorize(_inputs: unknown, opts?: { signal?: AbortSignal }) {
              // magpie's plugin host may block writes outside its own dirs, so
              // the device id is generated per login and persisted in the auth
              // record (loginDeviceId) instead of ~/.dsh/qwenwork-machine-id.
              const machineId = crypto.randomUUID();
              const { verifier, challenge } = createPkce();
              const nonce = crypto.randomUUID();
              const url = buildAuthUrl({ siteId, challenge, nonce, machineId });
              return {
                url,
                instructions:
                  '在打开的页面中登录并授权此设备；完成后此处会自动继续。',
                method: 'auto',
                async callback() {
                  const payload = await pollDeviceToken({
                    siteId,
                    nonce,
                    verifier,
                    signal: opts?.signal,
                  });
                  const cred = credentialFromPollPayload(payload, { siteId, machineId });
                  return {
                    type: 'success',
                    ...credentialToAuthFields(cred),
                    gatewayOrigin: site.gateway,
                  };
                },
              };
            },
          },
          {
            type: 'api',
            label: 'Personal Access Token (PAT)',
            prompts: [
              {
                type: 'password',
                key: 'pat',
                message: 'QwenWork Personal Access Token',
                placeholder: '在千问办公客户端「设置 → 个人访问令牌」创建',
              },
            ],
            async authorize(inputs: any, opts?: { signal?: AbortSignal }) {
              const pat = typeof inputs?.pat === 'string' ? inputs.pat.trim() : '';
              if (pat === '') return { type: 'failed', error: 'PAT 不能为空' };
              try {
                const cred = await exchangePersonalAccessToken({
                  siteId,
                  personalToken: pat,
                  machineId: crypto.randomUUID(),
                  signal: opts?.signal,
                });
                return {
                  type: 'success',
                  ...credentialToAuthFields(cred),
                  gatewayOrigin: site.gateway,
                };
              } catch (error) {
                return { type: 'failed', error: redactSecrets(error, 400) };
              }
            },
          },
          {
            type: 'api',
            label: '导入 Access / Refresh Token',
            prompts: [
              {
                type: 'password',
                key: 'access',
                message: 'Access Token (T1)',
                placeholder: 'eyJ…（从客户端或已有登录态导出）',
              },
              {
                type: 'password',
                key: 'refresh',
                message: 'Refresh Token（可选，用于自动续期）',
                placeholder: '留空则跳过',
              },
            ],
            async authorize(inputs: any, opts?: { signal?: AbortSignal }) {
              const access = typeof inputs?.access === 'string' ? inputs.access.trim() : '';
              const refresh = typeof inputs?.refresh === 'string' ? inputs.refresh.trim() : '';
              if (access === '') return { type: 'failed', error: 'Access Token 不能为空' };
              let cred: StoredCredential;
              try {
                cred = normalizeCredential(
                  { token: access, refreshToken: refresh, loginMethod: 'device-flow' },
                  siteId,
                );
              } catch (error) {
                return { type: 'failed', error: redactSecrets(error, 300) };
              }
              // Expired access token: renew immediately when a refresh token is given.
              if (isTokenExpired(cred)) {
                if (cred.refreshToken === '') {
                  return { type: 'failed', error: 'Access Token 已过期，且未提供 Refresh Token' };
                }
                try {
                  const parsed = await refreshDeviceToken({
                    siteId,
                    endpoint: site.gateway,
                    credential: cred,
                    fetchImpl: globalThis.fetch,
                    signal: opts?.signal,
                  });
                  cred = {
                    ...cred,
                    token: parsed.token,
                    refreshToken: parsed.refreshToken ?? cred.refreshToken,
                    expiresAt: parsed.expiresAt,
                    refreshTokenExpiresAt: parsed.refreshTokenExpiresAt ?? cred.refreshTokenExpiresAt,
                  };
                } catch (error) {
                  return {
                    type: 'failed',
                    error: `Refresh Token 续期失败：${redactSecrets(error, 200)}`,
                  };
                }
              }
              // Live verification against the official gateway; also fills identity.
              try {
                const ov = await fetchAccountOverview({
                  siteId,
                  endpoint: site.gateway,
                  token: cred.token,
                  fetchImpl: plainFetch,
                  signal: opts?.signal,
                });
                cred = normalizeCredential(
                  {
                    token: cred.token,
                    refreshToken: cred.refreshToken,
                    expiresAt: cred.expiresAt,
                    refreshTokenExpiresAt: cred.refreshTokenExpiresAt,
                    loginDeviceId: cred.loginDeviceId,
                    loginMethod: cred.loginMethod,
                    user: {
                      id: ov.user.id ?? cred.user.id,
                      name: ov.user.name ?? cred.user.name,
                      username: ov.user.username ?? cred.user.username,
                      email: ov.user.email ?? cred.user.email,
                      organizationId: ov.user.organizationId ?? cred.user.organizationId,
                      teamId: ov.user.teamId ?? cred.user.teamId,
                    },
                  },
                  siteId,
                );
              } catch (error) {
                return {
                  type: 'failed',
                  error: `Token 校验失败（无效或已过期）：${redactSecrets(error, 200)}`,
                };
              }
              return {
                type: 'success',
                ...credentialToAuthFields(cred),
                gatewayOrigin: site.gateway,
              };
            },
          },
        ],

        // ---- per-request transport -----------------------------------------
        async loader(getAuth: () => Promise<MagpieAuth | undefined>) {
          const { cred } = await currentCredential(getAuth);
          if (cred === undefined) return {};

          // Account-scoped broker: never share T2 state across accounts.
          const broker = new MaasSessionBroker({
            siteId,
            getHostToken: async () => {
              const live = await currentCredential(getAuth);
              if (live.cred === undefined) throw expiredError('QwenWork 登录已失效');
              const endpoint = safeGatewayOrigin(live.cred, siteId);
              return {
                token: live.cred.token,
                endpoint,
                identityScopeKey: deriveIdentityScopeKey(live.cred, endpoint),
              };
            },
            fetchImpl: plainFetch,
          });

          // Discover the MaaS base URL up front; fall back to the gateway and
          // let fetch() rewrite origins once a session is minted.
          let baseURL = safeGatewayOrigin(cred, siteId);
          try {
            const session = await broker.acquire({});
            baseURL = session.baseUrl;
          } catch {
            /* lazy mint inside fetch */
          }

          return {
            baseURL,
            async fetch(requestUrl: string, init?: RequestInit) {
              const headers = new Headers(init?.headers);
              const sessionId =
                headers.get('x-session-id') ??
                normalizeDesktopSessionUuid('magpie-default-session')!;

              let live = await currentCredential(getAuth);
              if (live.cred === undefined) throw expiredError('QwenWork 登录已失效');
              // OpenCode compatibility: magpie's refresh hook normally handles
              // this, but keep an in-fetch expiry check as well.
              if (isTokenExpired(live.cred) && live.cred.refreshToken !== '') {
                try {
                  const next = await renewT1(client, providerId, live.auth!, live.cred, siteId);
                  live = { auth: live.auth, cred: next };
                } catch (error) {
                  if (isAuthFailure(error)) throw expiredError(redactSecrets(error, 300));
                }
              }

              let usedCredentialId: string | undefined;
              const doFetch = async (rejectedCredentialId?: string) => {
                const session = await broker.acquire({ sessionId, rejectedCredentialId });
                usedCredentialId = session.credentialId;
                const url = buildTargetUrl(session.baseUrl, requestUrl);
                const maasHeaders = buildMaasRequestHeaders({
                  token: session.accessToken,
                  sessionId: session.sessionId,
                });
                for (const [key, value] of Object.entries(maasHeaders)) headers.set(key, value);
                return fetch(url, { ...init, headers });
              };

              const response = await doFetch();
              if (response.status !== 401) return response;
              // T2 rejected: invalidate precisely and retry once with a fresh mint.
              await response.body?.cancel().catch(() => undefined);
              return doFetch(usedCredentialId);
            },
          };
        },

        // ---- T1 renewal (magpie refresh hook) -------------------------------
        async refresh(auth: MagpieAuth) {
          const cred = authToCredential(auth, siteId);
          if (cred === undefined || cred.refreshToken === '') return undefined;
          try {
            const parsed = await refreshDeviceToken({
              siteId,
              endpoint: safeGatewayOrigin(cred, siteId),
              credential: cred,
              fetchImpl: globalThis.fetch,
            });
            const expiresMs = parsed.expiresAt !== null ? Date.parse(parsed.expiresAt) : NaN;
            return {
              access: parsed.token,
              refresh: parsed.refreshToken ?? cred.refreshToken,
              ...(Number.isFinite(expiresMs) ? { expires: expiresMs } : {}),
            };
          } catch (error) {
            if (isAuthFailure(error)) throw expiredError(redactSecrets(error, 300));
            throw error;
          }
        },

        // ---- quota / plan ----------------------------------------------------
        async usage(getAuth: () => Promise<MagpieAuth | undefined>) {
          const { cred } = await currentCredential(getAuth);
          if (cred === undefined) return { windows: [] };
          try {
            const overview = await fetchAccountOverview({
              siteId,
              endpoint: safeGatewayOrigin(cred, siteId),
              token: cred.token,
              fetchImpl: plainFetch,
            });
            return overviewToUsage(overview);
          } catch (error) {
            if (isAuthFailure(error)) {
              return { error: redactSecrets(error, 300), signIn: 'expired', windows: [] };
            }
            return { error: redactSecrets(error, 300), windows: [] };
          }
        },
      },

      // ---- live model catalog ------------------------------------------------
      provider: {
        id: providerId,
        async models(provider: any, ctx?: { auth?: MagpieAuth }) {
          const cred = authToCredential(ctx?.auth, siteId);
          if (cred === undefined) return provider.models;
          try {
            const snapshot = await fetchChatModesV2({
              siteId,
              endpoint: safeGatewayOrigin(cred, siteId),
              token: cred.token,
              fetchImpl: plainFetch,
            });
            const mapped = mapCatalog(snapshot);
            return mapped ?? provider.models;
          } catch (error) {
            if (isAuthFailure(error)) throw expiredError(redactSecrets(error, 300));
            return provider.models;
          }
        },
      },

      // ---- per-conversation session header (prompt cache affinity) ----------
      'chat.headers': async (chatInput: any, output: any) => {
        if (chatInput?.model?.providerID !== providerId) return;
        const uuid = normalizeDesktopSessionUuid(
          typeof chatInput?.sessionID === 'string' ? chatInput.sessionID : undefined,
        );
        if (uuid !== undefined) output.headers['x-session-id'] = uuid;
      },
    };
  };
}

export const QwenWorkAuthPlugin = createSitePlugin(SITE_CN);
export const QwenWorkIntlAuthPlugin = createSitePlugin(SITE_INTL);