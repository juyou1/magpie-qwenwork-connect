/**
 * Offline unit tests for the pure helpers in lib.ts.
 * Run with: bun test   (Bun executes the TypeScript sources directly)
 */
import { test, expect } from 'bun:test';
import {
  authToCredential,
  buildTargetUrl,
  credentialToAuthFields,
  mapCatalog,
  mapCatalogModel,
  normalizeV1Path,
  overviewToUsage,
  safeGatewayOrigin,
} from '../lib.ts';

const entry = (over = {}) => ({
  id: 'qwen4-max',
  shortName: 'Qwen4 Max',
  format: 'anthropic/messages',
  billingRate: 1,
  supportsImages: true,
  isReasoning: true,
  contextWindow: 1_000_000,
  availableContextWindows: [1_000_000],
  maxTokens: 131_072,
  tags: [],
  ...over,
});

test('normalizeV1Path prepends /v1 only when missing', () => {
  expect(normalizeV1Path('/chat/completions')).toBe('/v1/chat/completions');
  expect(normalizeV1Path('/responses')).toBe('/v1/responses');
  expect(normalizeV1Path('/v1/messages')).toBe('/v1/messages');
  expect(normalizeV1Path('/v1/messages/count_tokens')).toBe('/v1/messages/count_tokens');
});

test('buildTargetUrl rewrites origin, keeps path and query', () => {
  expect(
    buildTargetUrl('https://api9.qwenwork.cn/', 'https://gateway.qwenwork.ai/chat/completions?beta=true'),
  ).toBe('https://api9.qwenwork.cn/v1/chat/completions?beta=true');
});

test('authToCredential rebuilds credential from magpie auth record', () => {
  const cred = authToCredential(
    {
      type: 'oauth',
      access: 'tok-abc',
      refresh: 'ref-abc',
      expires: Date.now() + 3600_000,
      accountTarget: 'biz',
      teamId: 'team-1',
      organizationId: 'org-1',
      gatewayOrigin: 'https://gateway.qwenwork.ai',
      loginMethod: 'pat',
    },
    'intl',
  );
  expect(cred).toBeDefined();
  expect(cred.token).toBe('tok-abc');
  expect(cred.refreshToken).toBe('ref-abc');
  expect(cred.accountTarget).toBe('biz');
  expect(cred.loginMethod).toBe('pat');
  expect(cred.user.teamId).toBe('team-1');
  expect(authToCredential(undefined, 'intl')).toBeUndefined();
  expect(authToCredential({ type: 'api', key: '' }, 'cn')).toBeUndefined();
});

test('credentialToAuthFields round-trips through authToCredential', () => {
  const cred = authToCredential(
    { access: 't', refresh: 'r', expires: 1_900_000_000_000, accountTarget: 'c' },
    'cn',
  );
  const fields = credentialToAuthFields(cred);
  expect(fields.access).toBe('t');
  expect(fields.refresh).toBe('r');
  expect(fields.expires).toBe(1_900_000_000_000);
  const back = authToCredential(fields, 'cn');
  expect(back.token).toBe('t');
  expect(back.accountTarget).toBe('c');
});

test('safeGatewayOrigin allows official and VPC hosts, rejects everything else', () => {
  const base = authToCredential({ access: 't' }, 'intl');
  expect(safeGatewayOrigin({ ...base, gatewayOrigin: 'https://gateway.qwenwork.ai' }, 'intl')).toBe(
    'https://gateway.qwenwork.ai',
  );
  expect(
    safeGatewayOrigin({ ...base, gatewayOrigin: 'https://x.vpc.qwenwork.cn' }, 'intl'),
  ).toBe('https://x.vpc.qwenwork.cn');
  expect(safeGatewayOrigin({ ...base, gatewayOrigin: 'https://evil.example' }, 'intl')).toBe(
    'https://gateway.qwenwork.ai',
  );
  // cn credential must not be redirected to the intl gateway via a tampered file
  const cn = authToCredential({ access: 't' }, 'cn');
  expect(safeGatewayOrigin({ ...cn, gatewayOrigin: 'https://gateway.qwenwork.ai' }, 'cn')).toBe(
    'https://gateway.qwenwork.cn',
  );
});

test('mapCatalogModel maps protocol to AI SDK npm and magpie extensions', () => {
  const m = mapCatalogModel(entry());
  expect(m.provider).toEqual({ npm: '@ai-sdk/anthropic' });
  expect(m.limit).toEqual({ context: 1_000_000, output: 131_072 });
  expect(m.tool_call).toBe(true);
  expect(m.modalities).toEqual({ input: ['text', 'image'] });
  expect(m.rate).toBe(1);

  const chat = mapCatalogModel(entry({ format: 'openai/chat-completions' }));
  expect(chat.provider).toEqual({ npm: '@ai-sdk/openai-compatible' });

  const responses = mapCatalogModel(entry({ format: 'openai/responses' }));
  expect(responses.provider).toEqual({ npm: '@ai-sdk/openai' });

  expect(mapCatalogModel(entry({ format: 'gemini' }))).toBeUndefined();

  const promo = mapCatalogModel(
    entry({
      billingRate: 0.5,
      originalBillingRate: 1,
      promotion: { active: true, badge: '限时5折' },
      thinkingPolicy: {
        defaultLevel: 'medium',
        levels: { low: { effort: 'low' }, medium: { effort: 'medium' }, high: { effort: 'high' } },
      },
    }),
  );
  expect(promo.rate).toBe(0.5);
  expect(promo.rateWas).toBe(1);
  expect(promo.tag).toBe('限时5折');
  expect(Object.keys(promo.variants)).toEqual(['low', 'medium', 'high']);
});

test('mapCatalog skips gemini-only snapshots', () => {
  expect(mapCatalog({ schemaVersion: 2, models: [entry({ format: 'gemini' })], subtaskRouting: {}, fetchedAt: 0 })).toBeUndefined();
  const mapped = mapCatalog({ schemaVersion: 2, models: [entry()], subtaskRouting: {}, fetchedAt: 0 });
  expect(Object.keys(mapped)).toEqual(['qwen4-max']);
});

test('overviewToUsage maps quota and wallets', () => {
  const usage = overviewToUsage({
    user: { id: 'u', name: '张三', username: null, email: null, isBiz: false, organizationId: null, organizationName: null, teamId: null },
    plan: { pid: 'p', name: '专业版', isPersonalVersion: true, nextDueDate: '2027-01-01T00:00:00Z' },
    quota: { remaining: 300, total: 1000, used: 700, usedPercentage: 70, nextResetAt: '2026-12-31T16:00:00Z' },
    wallets: { dailyBalance: 50, monthlyBalance: null, longtermBalance: 200 },
  });
  expect(usage.plan).toBe('专业版');
  expect(usage.user).toBe('张三');
  expect(usage.until).toBe('2027-01-01T00:00:00Z');
  expect(usage.windows[0]).toMatchObject({ name: '订阅积分', used: 70, limit: 1000 });
  expect(usage.windows[1]).toEqual({ name: '每日积分', span: 86_400, balance: 50 });
  expect(usage.windows[2]).toEqual({ name: '长期积分', balance: 200, aside: true });
});

test('overviewToUsage keeps an empty wallet window off routing', () => {
  // magpie reads a wallet by its balance and takes one with nothing left as
  // used up, so an empty 每月积分 left to routing would hold the whole account
  // at 100% used and no route would pick it.
  const usage = overviewToUsage({
    user: { id: 'u', name: null, username: null, email: null, isBiz: false, organizationId: null, organizationName: null, teamId: null },
    plan: { pid: null, name: null, isPersonalVersion: true, nextDueDate: null },
    quota: { remaining: 700, total: null, used: null, usedPercentage: null, nextResetAt: null },
    wallets: { dailyBalance: 200, monthlyBalance: 0, longtermBalance: 500 },
  });
  expect(usage.windows).toEqual([
    { name: '每日积分', span: 86_400, balance: 200 },
    { name: '每月积分', balance: 0, aside: true },
    { name: '长期积分', balance: 500, aside: true },
  ]);
});
