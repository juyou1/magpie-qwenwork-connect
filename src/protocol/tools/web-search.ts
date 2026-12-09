/**
 * QwenWork 2.0.2 built-in MaaS Web Search endpoint:
 * POST {maasBase}/v1/tools/web-search (using T2 MaaS Bearer token)
 */

import { QwenError, QwenErrorCode, redactSecrets } from '../errors.js';
import { buildMaasRequestHeaders } from '../headers.js';
import { asNonEmptyString, isRecord, readResponseText } from '../http.js';

export const MAAS_WEB_SEARCH_PATH = '/v1/tools/web-search';

export type WebSearchTimeRange = 'day' | 'week' | 'month' | 'year';

const RECENCY_BY_RANGE: Readonly<Record<WebSearchTimeRange, string>> = Object.freeze({
  day: 'oneDay',
  week: 'oneWeek',
  month: 'oneMonth',
  year: 'oneYear',
});

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly content?: string;
  readonly snippet?: string;
  readonly publishedAt?: string;
  readonly siteName?: string;
  readonly rank: number;
}

export interface WebSearchResponse {
  readonly provider?: string;
  readonly query: string;
  readonly results: readonly WebSearchResultItem[];
}

export async function runMaasWebSearch(options: {
  readonly maasBaseUrl: string;
  readonly accessToken: string;
  readonly sessionId: string;
  readonly query: string;
  readonly maxResults?: number;
  readonly timeRange?: WebSearchTimeRange;
  readonly fetchImpl: (endpoint: string, url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<WebSearchResponse> {
  const query = Array.from(options.query.trim()).slice(0, 70).join('');
  if (query === '') {
    throw new QwenError(QwenErrorCode.API_ERROR, '搜索关键词不能为空。');
  }
  const maxResults = Math.max(1, Math.min(50, Math.floor(options.maxResults ?? 5)));
  const count = Math.min(50, Math.max(10, Math.ceil(maxResults / 10) * 10));
  const timeoutMs = options.timeoutMs ?? 20_000;

  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new DOMException(`web-search timeout after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  const signal = options.signal ? AbortSignal.any([options.signal, ac.signal]) : ac.signal;

  const url = `${options.maasBaseUrl}${MAAS_WEB_SEARCH_PATH}`;
  let response: Response;
  let text: string;
  try {
    response = await options.fetchImpl(options.maasBaseUrl, url, {
      method: 'POST',
      headers: buildMaasRequestHeaders({
        token: options.accessToken,
        sessionId: options.sessionId,
        accept: 'application/json',
        userAgent: 'QwenWork WebSearch',
      }),
      body: JSON.stringify({
        query,
        count,
        ...(options.timeRange ? { recency: RECENCY_BY_RANGE[options.timeRange] } : {}),
      }),
      signal,
    });
    text = await readResponseText(response, { signal });
  } catch (error) {
    if (error instanceof QwenError) throw error;
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `QwenWork Web Search 网络失败：${redactSecrets(error)}`,
      { cause: error, retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 || response.status === 403) {
    throw new QwenError(
      QwenErrorCode.API_UNAUTHORIZED,
      `Web Search 鉴权失败（HTTP ${response.status}）`,
      { status: response.status },
    );
  }
  if (!response.ok) {
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `Web Search 失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status, retryable: response.status >= 500 || response.status === 429 },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, 'Web Search 响应不是合法 JSON。', {
      cause: error,
    });
  }
  const rec = isRecord(parsed) ? parsed : {};
  const rawResults = Array.isArray(rec.results) ? rec.results : [];
  const results: WebSearchResultItem[] = [];

  for (const item of rawResults) {
    if (!isRecord(item)) continue;
    const itemUrl = asNonEmptyString(item.url);
    if (itemUrl === null) continue;
    results.push({
      title: asNonEmptyString(item.title) ?? itemUrl,
      url: itemUrl,
      ...(asNonEmptyString(item.content) ? { content: asNonEmptyString(item.content)! } : {}),
      ...(asNonEmptyString(item.snippet) ? { snippet: asNonEmptyString(item.snippet)! } : {}),
      ...(asNonEmptyString(item.published_at)
        ? { publishedAt: asNonEmptyString(item.published_at)! }
        : {}),
      ...(asNonEmptyString(item.media) ?? asNonEmptyString(item.site_name)
        ? { siteName: (asNonEmptyString(item.media) ?? asNonEmptyString(item.site_name))! }
        : {}),
      rank: results.length,
    });
    if (results.length >= maxResults) break;
  }

  return {
    ...(asNonEmptyString(rec.provider) ? { provider: asNonEmptyString(rec.provider)! } : {}),
    query: asNonEmptyString(rec.query) ?? query,
    results,
  };
}
