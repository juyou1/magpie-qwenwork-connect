/**
 * Pure, host-agnostic helpers for the magpie/OpenCode plugin entry.
 * Kept separate from index.ts so tests can import them without triggering
 * plugin registration (every exported function of the entry is a plugin).
 */

import {
  normalizeCredential,
  resolveGatewayOrigin,
  type StoredCredential,
} from './src/protocol/auth/credentials.js';
import type { ModelCatalogEntry, ModelCatalogSnapshot } from './src/shared/catalog.js';
import { siteOf, type SiteId } from './src/shared/sites.js';
import type { AccountOverview } from './src/protocol/account/account-api.js';

/** Auth record as saved by magpie in plugin-auth.json (OpenCode auth.json shape). */
export interface MagpieAuth {
  readonly type?: string;
  readonly access?: string;
  readonly refresh?: string;
  readonly expires?: number;
  readonly key?: string;
  readonly accountId?: string;
  readonly gatewayOrigin?: string;
  readonly accountTarget?: 'c' | 'biz';
  readonly userId?: string | null;
  readonly organizationId?: string | null;
  readonly teamId?: string | null;
  readonly username?: string | null;
  readonly email?: string | null;
  readonly loginDeviceId?: string;
  readonly loginMethod?: string;
  readonly [key: string]: unknown;
}

/** Rebuild the protocol-layer credential from a magpie auth record. */
export function authToCredential(auth: MagpieAuth | undefined, siteId: SiteId): StoredCredential | undefined {
  const token =
    typeof auth?.access === 'string' && auth.access !== ''
      ? auth.access
      : typeof auth?.key === 'string' && auth.key !== ''
        ? auth.key
        : '';
  if (token === '') return undefined;
  return normalizeCredential(
    {
      token,
      refreshToken: typeof auth.refresh === 'string' ? auth.refresh : '',
      expiresAt: typeof auth.expires === 'number' && auth.expires > 0 ? auth.expires : undefined,
      loginDeviceId: auth.loginDeviceId ?? '',
      loginMethod: auth.loginMethod === 'pat' ? 'pat' : 'device-flow',
      accountTarget: auth.accountTarget === 'biz' || auth.accountTarget === 'c' ? auth.accountTarget : undefined,
      gatewayOrigin: typeof auth.gatewayOrigin === 'string' ? auth.gatewayOrigin : undefined,
      user: {
        id: auth.userId ?? null,
        username: auth.username ?? null,
        email: auth.email ?? null,
        organizationId: auth.organizationId ?? null,
        teamId: auth.teamId ?? null,
      },
    },
    siteId,
  );
}

/** Fields to persist alongside a successful login (magpie keeps extra fields). */
export function credentialToAuthFields(cred: StoredCredential): Record<string, unknown> {
  const expiresMs = cred.expiresAt !== null ? Date.parse(cred.expiresAt) : NaN;
  return {
    access: cred.token,
    refresh: cred.refreshToken,
    ...(Number.isFinite(expiresMs) ? { expires: expiresMs } : {}),
    accountId: cred.user.email ?? cred.user.username ?? cred.user.id ?? undefined,
    accountTarget: cred.accountTarget,
    userId: cred.user.id,
    organizationId: cred.user.organizationId,
    teamId: cred.user.teamId,
    username: cred.user.username,
    email: cred.user.email,
    loginDeviceId: cred.loginDeviceId,
    loginMethod: cred.loginMethod,
  };
}

/**
 * Gateway origin with an allowlist (audit hardening): only the official site
 * gateway or enterprise `*.vpc.qwenwork.cn/.ai` hosts are honored; anything
 * else (e.g. a tampered credential file or JWT `iss`) falls back to the preset.
 */
export function safeGatewayOrigin(cred: StoredCredential, siteId: SiteId): string {
  const site = siteOf(siteId);
  const raw = resolveGatewayOrigin(cred, siteId);
  try {
    const host = new URL(raw).hostname.toLowerCase();
    const official = new URL(site.gateway).hostname.toLowerCase();
    if (host === official || host.endsWith('.vpc.qwenwork.cn') || host.endsWith('.vpc.qwenwork.ai')) {
      return raw.replace(/\/+$/, '');
    }
  } catch {
    /* malformed origin */
  }
  return site.gateway;
}

/** AI SDKs append their own paths; MaaS serves everything under /v1. */
export function normalizeV1Path(pathname: string): string {
  if (pathname === '/v1' || pathname.startsWith('/v1/')) return pathname;
  return `/v1${pathname.startsWith('/') ? '' : '/'}${pathname}`;
}

/** Rebuild the upstream URL on the minted MaaS base, keeping path + query. */
export function buildTargetUrl(maasBaseUrl: string, incomingUrl: string): string {
  const u = new URL(incomingUrl);
  return `${maasBaseUrl.replace(/\/+$/, '')}${normalizeV1Path(u.pathname)}${u.search}`;
}

const NPM_BY_FORMAT: Readonly<Record<string, string>> = Object.freeze({
  'anthropic/messages': '@ai-sdk/anthropic',
  'openai/chat-completions': '@ai-sdk/openai-compatible',
  'openai/responses': '@ai-sdk/openai',
});

/**
 * Map one chat-modes-v2 entry to a magpie/OpenCode model.
 * Gemini-native entries are skipped: the gateway's `/v1/contents` route does
 * not match @ai-sdk/google's `/v1/models/<id>:streamGenerateContent` path.
 */
export function mapCatalogModel(entry: ModelCatalogEntry): Record<string, unknown> | undefined {
  const npm = NPM_BY_FORMAT[entry.format];
  if (npm === undefined) return undefined;
  const model: Record<string, unknown> = {
    id: entry.id,
    name: entry.shortName !== '' ? entry.shortName : entry.id,
    provider: { npm },
    limit: { context: entry.contextWindow, output: entry.maxTokens ?? 32_768 },
    reasoning: entry.isReasoning,
    tool_call: true,
    modalities: { input: entry.supportsImages ? ['text', 'image'] : ['text'] },
  };
  if (entry.billingRate !== null) model.rate = entry.billingRate;
  if (entry.originalBillingRate !== undefined && entry.originalBillingRate !== null) {
    model.rateWas = entry.originalBillingRate;
  }
  const tag =
    entry.promotion?.active === true && entry.promotion.badge
      ? entry.promotion.badge
      : entry.isNew === true
        ? 'NEW'
        : undefined;
  if (tag !== undefined) model.tag = String(tag).slice(0, 16);
  if (entry.thinkingPolicy !== undefined) {
    const efforts = [...new Set(Object.values(entry.thinkingPolicy.levels).map((l) => l.effort))];
    if (efforts.length > 0) {
      model.variants = Object.fromEntries(efforts.map((effort) => [effort, {}]));
    }
  }
  return model;
}

/** Map a full catalog snapshot; returns undefined when nothing is mappable. */
export function mapCatalog(snapshot: ModelCatalogSnapshot): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const entry of snapshot.models) {
    const model = mapCatalogModel(entry);
    if (model !== undefined) out[entry.id] = model;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Pre-login fallback list; replaced by the live catalog after sign-in. */
export const FALLBACK_MODELS: Readonly<Record<string, unknown>> = Object.freeze({
  'qwen4-max': {
    name: 'Qwen4 Max',
    limit: { context: 1_000_000, output: 131_072 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ['text', 'image'] },
  },
  'ling-3.1-flash': {
    name: 'Ling 3.1 Flash',
    limit: { context: 262_144, output: 32_768 },
    reasoning: false,
    tool_call: true,
    modalities: { input: ['text'] },
  },
});

/** Map the account overview to magpie's usage/quota shape. */
export function overviewToUsage(ov: AccountOverview): Record<string, unknown> {
  const windows: Record<string, unknown>[] = [];
  const q = ov.quota;
  if (q.total !== null || q.usedPercentage !== null || q.used !== null) {
    const w: Record<string, unknown> = { name: '订阅积分', span: 30 * 24 * 3600 };
    if (q.usedPercentage !== null) w.used = q.usedPercentage;
    else if (q.used !== null && q.total !== null && q.total > 0) w.used = (q.used / q.total) * 100;
    if (q.total !== null) w.limit = q.total;
    if (q.nextResetAt !== null) w.resetsAt = q.nextResetAt;
    windows.push(w);
  }
  // 每日积分 renews every day, so it is the one wallet window routing counts:
  // magpie reads a wallet by its balance and takes a wallet with nothing left
  // as used up, so an empty 每月积分 would hold the whole account at 100% used
  // and routing would never pick it. 每月积分 (spent once a month, often empty)
  // and 长期积分 (stock, not a daily budget) stay beside it for display only.
  if (ov.wallets.dailyBalance !== null) {
    windows.push({ name: '每日积分', span: 24 * 3600, balance: ov.wallets.dailyBalance });
  }
  const asideWindows: ReadonlyArray<readonly [string, number | null]> = [
    ['每月积分', ov.wallets.monthlyBalance],
    ['长期积分', ov.wallets.longtermBalance],
  ];
  for (const [name, balance] of asideWindows) {
    if (balance !== null) windows.push({ name, balance, aside: true });
  }
  const user = ov.user.name ?? ov.user.username ?? ov.user.email;
  return {
    ...(ov.plan.name !== null ? { plan: ov.plan.name } : {}),
    ...(user !== null ? { user } : {}),
    ...(ov.plan.nextDueDate !== null ? { until: ov.plan.nextDueDate } : {}),
    windows,
  };
}