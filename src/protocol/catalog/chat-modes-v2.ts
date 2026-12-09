/**
 * QwenWork 2.0.2 `chat-modes-v2` model catalog client and strict parser:
 * GET {gateway}/api/desktop/chat-modes
 */

import {
  isApiProtocol,
  normalizeReasoningEffort,
  type ApiProtocol,
  type ModelCatalogEntry,
  type ModelCatalogSnapshot,
  type PromotionMeta,
  type ReasoningEffort,
  type SubtaskRouteEntry,
  type ThinkingPolicy,
} from '../../shared/catalog.js';
import { DEFAULT_CONTEXT_WINDOW, siteOf, type SiteId } from '../../shared/sites.js';
import { QwenError, QwenErrorCode, redactSecrets } from '../errors.js';
import { buildGatewayClientHeaders } from '../headers.js';
import { asFiniteNumber, asNonEmptyString, isRecord, readResponseText } from '../http.js';

export const CHAT_MODES_V2_PATH = '/api/desktop/chat-modes';
export const CHAT_MODES_V2_SCHEMA_VERSION = 2;

function pickLocalizedText(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return (
    asNonEmptyString(value.zh) ??
    asNonEmptyString(value.en) ??
    Object.values(value).map(asNonEmptyString).find((v): v is string => v !== null) ??
    undefined
  );
}

function parsePositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function parseNonNegNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseContextConfig(raw: unknown): {
  readonly defaultWindow?: number;
  readonly available: readonly number[];
} {
  if (!isRecord(raw)) return { available: [] };
  let defaultWindow: number | undefined;
  const available = new Set<number>();

  for (const tier of Object.values(raw)) {
    if (!isRecord(tier)) continue;
    const count = parsePositiveInt(tier.token_count ?? tier.tokenCount);
    if (count === undefined) continue;
    available.add(count);
    if (tier.is_default === true || tier.isDefault === true) {
      defaultWindow = count;
    }
  }

  return {
    ...(defaultWindow !== undefined ? { defaultWindow } : {}),
    available: [...available].sort((a, b) => a - b),
  };
}

function parseThinkingPolicy(raw: unknown): ThinkingPolicy | undefined {
  if (!isRecord(raw)) return undefined;
  const rawLevels = isRecord(raw.levels) ? raw.levels : null;
  if (rawLevels === null) return undefined;

  const levels: Record<string, { readonly effort: ReasoningEffort }> = {};
  for (const [levelKey, spec] of Object.entries(rawLevels)) {
    if (!isRecord(spec)) continue;
    const effort = normalizeReasoningEffort(spec.effort);
    if (effort !== undefined) {
      levels[levelKey] = { effort };
    }
  }
  if (Object.keys(levels).length === 0) return undefined;

  const defaultLevel =
    asNonEmptyString(raw.default_level ?? raw.defaultLevel) ?? Object.keys(levels)[0]!;
  return { defaultLevel, levels };
}

function parsePromotion(item: Record<string, unknown>): PromotionMeta | undefined {
  const promo = isRecord(item.promotion) ? item.promotion : null;
  if (promo === null) return undefined;

  const badge =
    pickLocalizedText(promo.badge) ??
    asNonEmptyString(promo.badge) ??
    asNonEmptyString(promo.label) ??
    undefined;
  const beforePriceFactor = parseNonNegNumber(
    promo.beforePromotionPriceFactor ?? promo.before_promotion_price_factor,
  );

  return {
    active: promo.active === true,
    ...(badge !== undefined ? { badge } : {}),
    ...(asNonEmptyString(promo.ruleId ?? promo.rule_id)
      ? { ruleId: asNonEmptyString(promo.ruleId ?? promo.rule_id)! }
      : {}),
    ...(asNonEmptyString(promo.windowStart ?? promo.window_start)
      ? { windowStart: asNonEmptyString(promo.windowStart ?? promo.window_start)! }
      : {}),
    ...(asNonEmptyString(promo.windowEnd ?? promo.window_end)
      ? { windowEnd: asNonEmptyString(promo.windowEnd ?? promo.window_end)! }
      : {}),
    ...(asNonEmptyString(promo.timezone) ? { timezone: asNonEmptyString(promo.timezone)! } : {}),
    ...(beforePriceFactor !== undefined ? { beforePriceFactor } : {}),
  };
}

function declaresGeminiProtocol(raw: Record<string, unknown>): boolean {
  const declared =
    asNonEmptyString(raw.protocol) ??
    asNonEmptyString(raw.default_protocol ?? raw.defaultProtocol) ??
    asNonEmptyString(raw.format);
  return declared === 'gemini' || declared === 'gemini-generate-content';
}

function resolveModelProtocol(raw: Record<string, unknown>): ApiProtocol | undefined {
  if (declaresGeminiProtocol(raw)) return 'gemini';
  return isApiProtocol(raw.format) ? raw.format : undefined;
}

function parseModelEntry(raw: unknown): ModelCatalogEntry | null {
  if (!isRecord(raw)) return null;
  if (raw.enable === false || raw.enabled === false) return null;

  const id = asNonEmptyString(raw.key);
  if (id === null) return null;

  const format = resolveModelProtocol(raw);
  if (format === undefined) {
    throw new QwenError(
      QwenErrorCode.CATALOG_SCHEMA_INVALID,
      `chat-modes-v2 模型 "${id}" 包含不支持的协议格式: ${JSON.stringify(raw.protocol ?? raw.default_protocol ?? raw.format)}`,
    );
  }

  const i18n = isRecord(raw.i18n) ? raw.i18n : null;
  const shortName =
    pickLocalizedText(i18n?.display_name) ??
    asNonEmptyString(raw.display_name ?? raw.displayName) ??
    id;
  const description =
    pickLocalizedText(i18n?.description) ??
    asNonEmptyString(raw.description) ??
    undefined;

  const ctxCfg = parseContextConfig(raw.context_config ?? raw.contextConfig);
  const maxInputTokens = parsePositiveInt(raw.max_input_tokens ?? raw.maxInputTokens);
  const contextWindow = ctxCfg.defaultWindow ?? maxInputTokens ?? DEFAULT_CONTEXT_WINDOW;
  const availableContextWindows =
    ctxCfg.available.length > 0 ? ctxCfg.available : [contextWindow];
  const maxTokens = parsePositiveInt(raw.max_output_tokens ?? raw.maxOutputTokens);

  const thinkingPolicy = parseThinkingPolicy(raw.thinking_policy ?? raw.thinkingPolicy);
  const thinkingConfig = isRecord(raw.thinking_config ?? raw.thinkingConfig)
    ? ((raw.thinking_config ?? raw.thinkingConfig) as Record<string, unknown>)
    : null;
  const defaultReasoningEffort = normalizeReasoningEffort(thinkingConfig?.effort);

  const modelParams = isRecord(raw.model_params ?? raw.modelParams)
    ? ({ ...(raw.model_params ?? raw.modelParams as Record<string, unknown>) } as Readonly<
        Record<string, unknown>
      >)
    : undefined;

  const billingRate = parseNonNegNumber(raw.price_factor ?? raw.priceFactor) ?? null;
  const promotion = parsePromotion(raw);
  const originalBillingRate =
    parseNonNegNumber(raw.original_price_factor ?? raw.originalPriceFactor) ??
    promotion?.beforePriceFactor ??
    null;

  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t): t is string => typeof t === 'string' && t.trim() !== '')
    : [];

  return {
    id,
    shortName,
    ...(description !== undefined ? { description } : {}),
    format,
    billingRate,
    ...(originalBillingRate !== null && originalBillingRate !== billingRate
      ? { originalBillingRate }
      : {}),
    ...(promotion !== undefined ? { promotion } : {}),
    supportsImages: raw.is_vl === true || raw.isVl === true,
    isReasoning: raw.is_reasoning === true || raw.isReasoning === true,
    contextWindow,
    availableContextWindows,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(thinkingPolicy !== undefined ? { thinkingPolicy } : {}),
    ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
    ...(modelParams !== undefined ? { modelParams } : {}),
    ...(raw.is_default === true || raw.isDefault === true ? { isDefault: true } : {}),
    ...(raw.frontier === true ? { isFrontier: true } : {}),
    ...(raw.is_new === true || raw.isNew === true ? { isNew: true } : {}),
    tags,
  };
}

function parseSubtaskRouting(raw: unknown): Readonly<Record<string, SubtaskRouteEntry>> {
  if (!isRecord(raw)) return {};
  const routes: Record<string, SubtaskRouteEntry> = {};
  for (const [purpose, item] of Object.entries(raw)) {
    if (!isRecord(item)) continue;
    const key = asNonEmptyString(item.key);
    if (declaresGeminiProtocol(item)) continue;
    const format = item.format;
    if (key === null || !isApiProtocol(format)) continue;
    const overrides = isRecord(item.request_overrides ?? item.requestOverrides)
      ? ({ ...(item.request_overrides ?? item.requestOverrides as Record<string, unknown>) } as Readonly<
          Record<string, unknown>
        >)
      : undefined;
    routes[purpose] = {
      key,
      format: format as ApiProtocol,
      ...(overrides !== undefined ? { requestOverrides: overrides } : {}),
    };
  }
  return routes;
}

export function parseChatModesV2Payload(
  payload: unknown,
  opts: { readonly fetchedAt?: number; readonly etag?: string } = {},
): ModelCatalogSnapshot {
  if (!isRecord(payload)) {
    throw new QwenError(
      QwenErrorCode.CATALOG_SCHEMA_INVALID,
      'chat-modes-v2 响应不是 JSON 对象。',
    );
  }
  const schemaVersion = asFiniteNumber(payload.schema_version ?? payload.schemaVersion);
  if (schemaVersion !== CHAT_MODES_V2_SCHEMA_VERSION) {
    throw new QwenError(
      QwenErrorCode.CATALOG_SCHEMA_INVALID,
      `chat-modes-v2 响应 schema_version 不匹配：期望 ${CHAT_MODES_V2_SCHEMA_VERSION}，实际 ${String(schemaVersion)}`,
    );
  }
  if (!Array.isArray(payload.catalog)) {
    throw new QwenError(
      QwenErrorCode.CATALOG_SCHEMA_INVALID,
      'chat-modes-v2 响应缺少 catalog 数组。',
    );
  }

  const seen = new Set<string>();
  const models: ModelCatalogEntry[] = [];
  for (const item of payload.catalog) {
    const entry = parseModelEntry(item);
    if (entry === null || seen.has(entry.id)) continue;
    seen.add(entry.id);
    models.push(entry);
  }
  if (models.length === 0) {
    throw new QwenError(
      QwenErrorCode.CATALOG_SCHEMA_INVALID,
      'chat-modes-v2 未返回任何可用模型。',
    );
  }

  return {
    schemaVersion,
    models,
    subtaskRouting: parseSubtaskRouting(payload.subtask_routing ?? payload.subtaskRouting),
    fetchedAt: opts.fetchedAt ?? Date.now(),
    ...(opts.etag ? { etag: opts.etag } : {}),
  };
}

export async function fetchChatModesV2(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly token: string;
  readonly fetchImpl: (endpoint: string, url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<ModelCatalogSnapshot> {
  const { siteId, endpoint, token, fetchImpl, timeoutMs = 15_000 } = options;
  const site = siteOf(siteId);
  const url = `${endpoint}${CHAT_MODES_V2_PATH}`;

  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new DOMException(`chat-modes timeout after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  const signal = options.signal ? AbortSignal.any([options.signal, ac.signal]) : ac.signal;

  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(endpoint, url, {
      method: 'GET',
      headers: buildGatewayClientHeaders(site, { token }),
      signal,
    });
    text = await readResponseText(response, { signal });
  } catch (error) {
    if (error instanceof QwenError) throw error;
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `拉取 chat-modes-v2 模型目录失败（网络错误）：${redactSecrets(error)}`,
      { cause: error, retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 || response.status === 403) {
    throw new QwenError(
      QwenErrorCode.API_UNAUTHORIZED,
      `拉取模型目录鉴权失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status, retryable: false },
    );
  }
  if (!response.ok) {
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `拉取模型目录失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status, retryable: response.status >= 500 || response.status === 429 },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new QwenError(
      QwenErrorCode.CATALOG_SCHEMA_INVALID,
      'chat-modes-v2 响应不是合法 JSON。',
      { cause: error },
    );
  }

  const etag = response.headers.get('etag') ?? response.headers.get('x-catalog-version') ?? undefined;
  return parseChatModesV2Payload(parsed, { etag });
}
