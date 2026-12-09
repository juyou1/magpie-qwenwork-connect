/**
 * QwenWork 2.0.2 account context, 3-bucket wallets, and enterprise quota reset API:
 * - GET /api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing
 * - GET /api/v1/adapter/user/wallets
 * - GET /api/v1/adapter/biz/settings/enterprise/quota (enterprise accounts only)
 */

import type { WalletBreakdown } from '../../shared/contracts.js';
import { siteOf, type SiteId } from '../../shared/sites.js';
import { QwenError, QwenErrorCode, redactSecrets } from '../errors.js';
import { buildGatewayClientHeaders } from '../headers.js';
import {
  asFiniteNumber,
  asNonEmptyString,
  isRecord,
  readResponseText,
  unwrapAdapterData,
} from '../http.js';

export const ACCOUNT_CONTEXT_PATH =
  '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing';
export const USER_WALLETS_PATH = '/api/v1/adapter/user/wallets';
export const ENTERPRISE_QUOTA_PATH = '/api/v1/adapter/biz/settings/enterprise/quota';

const ENTERPRISE_PLAN_IDS: ReadonlySet<string> = new Set(['qwen-office-enterprise']);

export interface AccountOverview {
  readonly user: {
    readonly id: string | null;
    readonly name: string | null;
    readonly username: string | null;
    readonly email: string | null;
    readonly isBiz: boolean;
    readonly organizationId: string | null;
    readonly organizationName: string | null;
    readonly teamId: string | null;
  };
  readonly plan: {
    readonly pid: string | null;
    readonly name: string | null;
    readonly isPersonalVersion: boolean;
    readonly nextDueDate: string | null;
  };
  readonly quota: {
    readonly remaining: number | null;
    readonly total: number | null;
    readonly used: number | null;
    readonly usedPercentage: number | null;
    readonly nextResetAt: string | null;
  };
  readonly wallets: WalletBreakdown;
}

async function adapterGet(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly pathname: string;
  readonly token: string;
  readonly fetchImpl: (endpoint: string, url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<unknown> {
  const { siteId, endpoint, pathname, token, fetchImpl, timeoutMs = 15_000 } = options;
  const site = siteOf(siteId);
  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new DOMException(`GET ${pathname} timeout after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  const signal = options.signal ? AbortSignal.any([options.signal, ac.signal]) : ac.signal;

  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(endpoint, `${endpoint}${pathname}`, {
      method: 'GET',
      headers: buildGatewayClientHeaders(site, { token }),
      signal,
    });
    text = await readResponseText(response, { signal });
  } catch (error) {
    if (error instanceof QwenError) throw error;
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `请求 ${pathname} 失败（网络错误）：${redactSecrets(error)}`,
      { cause: error, retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 || response.status === 403) {
    throw new QwenError(
      QwenErrorCode.API_UNAUTHORIZED,
      `请求 ${pathname} 鉴权失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status, retryable: false },
    );
  }
  if (!response.ok) {
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `请求 ${pathname} 失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status, retryable: response.status >= 500 || response.status === 429 },
    );
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, `响应 ${pathname} 不是合法 JSON。`, {
      cause: error,
    });
  }
}

export function parseWalletsPayload(payload: unknown): WalletBreakdown {
  const data = unwrapAdapterData(payload, 'account.wallets');
  const readBalance = (key: string): number | null => {
    const bucket = data[key];
    if (!isRecord(bucket)) return null;
    return asFiniteNumber(bucket.total_balance ?? bucket.totalBalance);
  };
  return {
    dailyBalance: readBalance('daily_credits'),
    monthlyBalance: readBalance('monthly_credits'),
    longtermBalance: readBalance('longterm_credits'),
  };
}

export function parseAccountContextPayload(
  contextPayload: unknown,
  wallets: WalletBreakdown,
  nextResetAt: string | null = null,
): AccountOverview {
  const data = unwrapAdapterData(contextPayload, 'account.context');
  const userRec = isRecord(data.user) ? data.user : {};
  const orgRec = isRecord(userRec.organization) ? userRec.organization : null;
  const planRec = isRecord(data.plan) ? data.plan : {};
  const quotaRec = isRecord(data.quota) ? data.quota : {};

  const pid = asNonEmptyString(planRec.pid ?? planRec.id);
  const isBiz = userRec.is_biz === true || userRec.isBiz === true;
  const isPersonalVersion =
    typeof planRec.is_personal_version === 'boolean'
      ? planRec.is_personal_version
      : typeof planRec.isPersonalVersion === 'boolean'
        ? planRec.isPersonalVersion
        : pid !== null && ENTERPRISE_PLAN_IDS.has(pid)
          ? false
          : !isBiz;

  const total = asFiniteNumber(quotaRec.total);
  const used = asFiniteNumber(quotaRec.used);
  let remaining = asFiniteNumber(quotaRec.remaining);

  if (remaining === null) {
    const bucketTotal =
      (wallets.dailyBalance ?? 0) +
      (wallets.monthlyBalance ?? 0) +
      (wallets.longtermBalance ?? 0);
    if (
      wallets.dailyBalance !== null ||
      wallets.monthlyBalance !== null ||
      wallets.longtermBalance !== null
    ) {
      remaining = bucketTotal;
    }
  }

  let usedPercentage = asFiniteNumber(
    quotaRec.used_percentage ?? quotaRec.usedPercentage,
  );
  if (usedPercentage === null && total !== null && total > 0 && used !== null) {
    usedPercentage = Number(((used / total) * 100).toFixed(2));
  }

  return {
    user: {
      id: asNonEmptyString(userRec.id),
      name: asNonEmptyString(userRec.name),
      username: asNonEmptyString(userRec.username),
      email: asNonEmptyString(userRec.email),
      isBiz,
      organizationId: asNonEmptyString(orgRec?.id),
      organizationName: asNonEmptyString(orgRec?.name),
      teamId: asNonEmptyString(orgRec?.team_id ?? orgRec?.teamId),
    },
    plan: {
      pid,
      name: asNonEmptyString(planRec.name),
      isPersonalVersion,
      nextDueDate: asNonEmptyString(planRec.next_due_date ?? planRec.nextDueDate),
    },
    quota: {
      remaining,
      total,
      used,
      usedPercentage,
      nextResetAt,
    },
    wallets,
  };
}

export async function fetchAccountOverview(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly token: string;
  readonly fetchImpl: (endpoint: string, url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<AccountOverview> {
  const [contextPayload, walletsPayload] = await Promise.all([
    adapterGet({ ...options, pathname: ACCOUNT_CONTEXT_PATH }),
    adapterGet({ ...options, pathname: USER_WALLETS_PATH }),
  ]);

  const wallets = parseWalletsPayload(walletsPayload);
  const base = parseAccountContextPayload(contextPayload, wallets);

  if (base.plan.isPersonalVersion) {
    return base;
  }

  const enterprisePayload = await adapterGet({ ...options, pathname: ENTERPRISE_QUOTA_PATH });
  const enterpriseData = unwrapAdapterData(enterprisePayload, 'account.enterpriseQuota');
  const nextResetAt = asNonEmptyString(
    enterpriseData.next_used_reset_at ?? enterpriseData.nextUsedResetAt,
  );

  return {
    ...base,
    quota: {
      ...base.quota,
      nextResetAt,
    },
  };
}
