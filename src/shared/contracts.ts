/**
 * Shared HTTP route paths and DTO contracts between host routes and browser client.
 */

import type { ApiProtocol } from './catalog.js';
import { SITE_CN, normalizeSiteId, type SiteId } from './sites.js';

export const PLUGIN_PACKAGE_NAME = 'dsh-qwenwork-connect';
export const PLUGIN_CORDIS_NAME = 'llm-qwenwork';

export const ROUTE_PREFIX = '/plugins/dsh-qwenwork-connect';
export const STATUS_PATH = `${ROUTE_PREFIX}/status`;
export const LOGIN_START_PATH = `${ROUTE_PREFIX}/login/start`;
export const LOGIN_STATUS_PATH = `${ROUTE_PREFIX}/login/status`;
export const LOGIN_PAT_PATH = `${ROUTE_PREFIX}/login/pat`;
export const LOGOUT_PATH = `${ROUTE_PREFIX}/logout`;
export const IDENTITIES_PATH = `${ROUTE_PREFIX}/identities`;
export const IDENTITIES_SWITCH_PATH = `${ROUTE_PREFIX}/identities/switch`;
export const MODELS_TOGGLE_PATH = `${ROUTE_PREFIX}/models/toggle`;
export const SETTINGS_PATH = `${ROUTE_PREFIX}/settings`;
export const PING_PATH = `${ROUTE_PREFIX}/ping`;

export const STATUS_POLL_INTERVAL_MS = 60_000;
export const LOGIN_POLL_INTERVAL_MS = 2_000;
export const LOGIN_WAIT_TIMEOUT_MS = 180_000;

export function pathForSite(basePath: string, siteId: SiteId): string {
  return siteId === SITE_CN
    ? basePath
    : `${basePath}?site=${encodeURIComponent(siteId)}`;
}

export function siteFromRequestUrl(rawUrl: string | undefined): SiteId {
  if (typeof rawUrl !== 'string' || rawUrl === '') return SITE_CN;
  const qIndex = rawUrl.indexOf('?');
  if (qIndex === -1) return SITE_CN;
  try {
    const params = new URLSearchParams(rawUrl.slice(qIndex + 1));
    return normalizeSiteId(params.get('site'), SITE_CN);
  } catch {
    return SITE_CN;
  }
}

export interface StatusErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly recovery?: string;
  readonly retryable?: boolean;
}

export interface WalletBreakdown {
  readonly dailyBalance: number | null;
  readonly monthlyBalance: number | null;
  readonly longtermBalance: number | null;
}

export interface IdentityItem {
  readonly target: 'c' | 'biz';
  readonly userId: string;
  readonly username: string;
  readonly orgId: string | null;
  readonly orgName: string | null;
  readonly teamId: string | null;
  readonly teamName: string | null;
  readonly role: string | null;
  readonly status: string;
  readonly hasActivePlan: boolean;
  readonly current: boolean;
}

export interface CardModelItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly format: ApiProtocol;
  readonly contextWindow: number;
  readonly supportsImages: boolean;
  readonly rate: number | null;
  readonly originalRate?: number | null;
  readonly promotionBadge?: string;
  readonly enabled: boolean;
  readonly isDefault?: boolean;
  readonly isFrontier?: boolean;
  readonly isNew?: boolean;
}

export interface PerfSummary {
  readonly samples: number;
  readonly ttftMs: number;
  readonly charsPerSec: number;
  readonly totalMs: number;
  readonly lastTtftMs: number;
  readonly lastCharsPerSec: number;
}

export interface PluginSettingsSnapshot {
  /** 0 = omit output token limit and defer to upstream model default. */
  readonly maxOutputTokens: number;
  readonly stallGuardEnabled: boolean;
  readonly stallGuardMaxContinues: number;
  readonly headerTimeoutSec: number;
  readonly firstContentTimeoutSec: number;
  readonly idleTimeoutSec: number;
  readonly imageMaxTotalMiB: number;
  readonly imageMaxPerImageMiB: number;
  readonly imageMaxCount: number;
  readonly imageMaxPixels: number;
  readonly debugTraceEnabled: boolean;
}

export type PluginSettingsPatch = Partial<PluginSettingsSnapshot>;

export interface SettingsResponse {
  readonly ok: true;
  readonly settings: PluginSettingsSnapshot;
}

export interface SiteStatusResponse {
  readonly status: 'signed-in' | 'signed-out' | 'unavailable';
  readonly provider: string;
  readonly siteId: SiteId;
  readonly siteLabel: string;
  readonly gateway: string;
  readonly maasBaseUrl?: string;
  readonly nickname?: string;
  readonly account?: string;
  readonly organizationName?: string;
  readonly remaining?: number;
  readonly used?: number;
  readonly total?: number;
  readonly usedPercentage?: number;
  readonly tierName?: string;
  readonly tier?: string;
  readonly isPersonal?: boolean;
  readonly nextDueDate?: string;
  readonly nextResetAt?: string;
  readonly wallets?: WalletBreakdown;
  readonly creditBaseline?: number;
  readonly models?: readonly CardModelItem[];
  readonly perf?: PerfSummary;
  readonly settings?: PluginSettingsSnapshot;
  readonly error?: StatusErrorPayload;
}

export interface IdentitiesResponse {
  readonly siteId: SiteId;
  readonly identities: readonly IdentityItem[];
}

export interface PingResponse {
  readonly ok: boolean;
  readonly siteId: SiteId;
  readonly gateway: string;
  readonly gatewayLatencyMs: number;
  readonly maasBaseUrl?: string;
  readonly maasSessionReady: boolean;
  readonly error?: string;
}

export type LoginPhase = 'idle' | 'pending' | 'ready' | 'failed';

export interface LoginAccountSummary {
  readonly id: string | null;
  readonly name: string | null;
  readonly organizationId: string | null;
  readonly email: string | null;
}

export interface LoginStatusResponse {
  readonly phase: LoginPhase;
  readonly url: string | null;
  readonly error: string | null;
  readonly account: LoginAccountSummary | null;
  readonly siteId: SiteId;
  readonly siteLabel: string;
}

export interface LoginStartResponse {
  readonly phase: LoginPhase;
  readonly url: string;
  readonly siteId: SiteId;
}
