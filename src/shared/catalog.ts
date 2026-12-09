/**
 * Shared model catalog domain types and pure formatting helpers for QwenWork chat-modes-v2.
 */

export const API_PROTOCOLS = [
  'anthropic/messages',
  'openai/chat-completions',
  'openai/responses',
  'gemini',
] as const;

export type ApiProtocol = (typeof API_PROTOCOLS)[number];

export const REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

const REASONING_EFFORT_ORDER: Readonly<Record<ReasoningEffort, number>> = Object.freeze({
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
});

const REASONING_EFFORT_SET: ReadonlySet<string> = new Set(REASONING_EFFORTS);

export const DEFAULT_REASONING_TIERS: readonly ReasoningEffort[] = Object.freeze([
  'low',
  'medium',
  'high',
  'xhigh',
]);

export interface ThinkingPolicy {
  readonly defaultLevel: string;
  readonly levels: Readonly<Record<string, { readonly effort: ReasoningEffort }>>;
}

export interface PromotionMeta {
  readonly active: boolean;
  readonly badge?: string;
  readonly ruleId?: string;
  readonly windowStart?: string;
  readonly windowEnd?: string;
  readonly timezone?: string;
  readonly beforePriceFactor?: number;
}

export interface ModelCatalogEntry {
  readonly id: string;
  readonly shortName: string;
  readonly description?: string;
  readonly format: ApiProtocol;
  readonly billingRate: number | null;
  readonly originalBillingRate?: number | null;
  readonly promotion?: PromotionMeta;
  readonly supportsImages: boolean;
  readonly isReasoning: boolean;
  readonly contextWindow: number;
  readonly availableContextWindows: readonly number[];
  readonly maxTokens?: number;
  readonly thinkingPolicy?: ThinkingPolicy;
  readonly defaultReasoningEffort?: ReasoningEffort;
  readonly modelParams?: Readonly<Record<string, unknown>>;
  readonly isDefault?: boolean;
  readonly isFrontier?: boolean;
  readonly isNew?: boolean;
  readonly tags: readonly string[];
}

export interface SubtaskRouteEntry {
  readonly key: string;
  readonly format: ApiProtocol;
  readonly requestOverrides?: Readonly<Record<string, unknown>>;
}

export interface ModelCatalogSnapshot {
  readonly schemaVersion: number;
  readonly models: readonly ModelCatalogEntry[];
  readonly subtaskRouting: Readonly<Record<string, SubtaskRouteEntry>>;
  readonly fetchedAt: number;
  readonly etag?: string;
}

export function isApiProtocol(value: unknown): value is ApiProtocol {
  return typeof value === 'string' && (API_PROTOCOLS as readonly string[]).includes(value);
}

export function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return REASONING_EFFORT_SET.has(normalized) ? (normalized as ReasoningEffort) : undefined;
}

export interface ResolvedModelReasoningOptions {
  readonly efforts: readonly ReasoningEffort[];
  readonly defaultEffort: ReasoningEffort;
}

/**
 * Derive selectable reasoning efforts directly from server `thinking_policy` /
 * `thinking_config` metadata, without hardcoded model-name heuristics.
 */
export function resolveModelReasoningOptions(
  entry: Pick<ModelCatalogEntry, 'isReasoning' | 'thinkingPolicy' | 'defaultReasoningEffort'>,
): ResolvedModelReasoningOptions | undefined {
  if (!entry.isReasoning) return undefined;

  if (entry.thinkingPolicy !== undefined) {
    const unique = new Set<ReasoningEffort>();
    for (const spec of Object.values(entry.thinkingPolicy.levels)) {
      unique.add(spec.effort);
    }
    if (unique.size > 0) {
      const sorted = [...unique].sort(
        (a, b) => REASONING_EFFORT_ORDER[a] - REASONING_EFFORT_ORDER[b],
      );
      const fromDefaultLevel = entry.thinkingPolicy.levels[entry.thinkingPolicy.defaultLevel]?.effort;
      const defaultEffort =
        (fromDefaultLevel !== undefined && unique.has(fromDefaultLevel) ? fromDefaultLevel : undefined) ??
        (entry.defaultReasoningEffort !== undefined && unique.has(entry.defaultReasoningEffort)
          ? entry.defaultReasoningEffort
          : undefined) ??
        sorted[sorted.length - 1]!;
      return { efforts: sorted, defaultEffort };
    }
  }

  const defaultEffort = entry.defaultReasoningEffort ?? 'high';
  const efforts = DEFAULT_REASONING_TIERS.includes(defaultEffort)
    ? DEFAULT_REASONING_TIERS
    : [...DEFAULT_REASONING_TIERS, defaultEffort].sort(
        (a, b) => REASONING_EFFORT_ORDER[a] - REASONING_EFFORT_ORDER[b],
      );
  return { efforts, defaultEffort };
}

export function protocolShortLabel(format: ApiProtocol): string {
  switch (format) {
    case 'anthropic/messages':
      return 'Anthropic';
    case 'openai/responses':
      return 'Responses';
    case 'openai/chat-completions':
      return 'OpenAI Chat';
    case 'gemini':
      return 'Gemini';
  }
}

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

export function formatBillingRate(rate: number | null | undefined): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '';
  if (rate === 0) return '免费';
  return `x${rate.toFixed(2)}`;
}

export function formatModelDisplayName(entry: ModelCatalogEntry): string {
  const parts = [entry.shortName || entry.id];
  const rate = formatBillingRate(entry.billingRate);
  if (rate !== '') parts.push(rate);
  if (entry.promotion?.active && entry.promotion.badge) {
    parts.push(entry.promotion.badge);
  }
  if (entry.isDefault === true) parts.push('默认');
  if (entry.isNew === true) parts.push('新');
  return parts.join(' · ');
}

export function describeModel(entry: ModelCatalogEntry): string {
  const rate = formatBillingRate(entry.billingRate);
  return [
    protocolShortLabel(entry.format),
    entry.supportsImages ? '视觉' : '仅文本',
    formatContextWindow(entry.contextWindow),
    rate === '' ? undefined : rate,
  ]
    .filter((item): item is string => typeof item === 'string' && item !== '')
    .join(' · ');
}
