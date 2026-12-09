/**
 * Single source of truth for QwenWork 2.5.1 site presets.
 * Shared across host, protocol, runtime, CLI, and browser client bundles.
 */

export const SITE_CN = 'cn' as const;
export const SITE_INTL = 'intl' as const;
export const SITE_IDS = [SITE_CN, SITE_INTL] as const;

export type SiteId = (typeof SITE_IDS)[number];

export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 131_072;
export const HARD_MAX_OUTPUT_TOKENS = 393_216;

export interface SitePreset {
  readonly id: SiteId;
  readonly label: string;
  readonly provider: string;
  readonly gateway: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly appVersion: string;
  readonly appReleaseVersion: string;
  readonly appBuild: string;
  readonly appMode: string;
  readonly credentialFile: string;
  readonly envCredentialFile: string;
}

export const SITES: Readonly<Record<SiteId, SitePreset>> = Object.freeze({
  [SITE_CN]: Object.freeze({
    id: SITE_CN,
    label: 'QwenWork',
    provider: 'qwenwork',
    gateway: 'https://gateway.qwenwork.cn',
    clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
    redirectUri: 'qwenwork-cn://',
    appVersion: '2.5.1',
    appReleaseVersion: '2.5.1-26120807',
    appBuild: '26120807',
    appMode: 'general',
    credentialFile: 'qwenwork-desktop.json',
    envCredentialFile: 'QWENWORK_CREDENTIAL_FILE',
  }),
  [SITE_INTL]: Object.freeze({
    id: SITE_INTL,
    label: 'QwenWork Global',
    provider: 'qwenwork-intl',
    gateway: 'https://gateway.qwenwork.ai',
    clientId: 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a',
    redirectUri: 'qwenwork://',
    appVersion: '2.5.1',
    appReleaseVersion: '2.5.1-26120807',
    appBuild: '26120807',
    appMode: 'general',
    credentialFile: 'qwenwork-global.json',
    envCredentialFile: 'QWENWORK_INTL_CREDENTIAL_FILE',
  }),
});

const SITE_ALIASES: Readonly<Record<string, SiteId>> = Object.freeze({
  cn: SITE_CN,
  china: SITE_CN,
  qwenwork: SITE_CN,
  'qwenwork-cn': SITE_CN,
  intl: SITE_INTL,
  global: SITE_INTL,
  ai: SITE_INTL,
  international: SITE_INTL,
  'qwenwork-intl': SITE_INTL,
  'qwenwork-global': SITE_INTL,
});

export function parseSiteId(value: unknown): SiteId | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim().toLowerCase();
  return raw === '' ? undefined : SITE_ALIASES[raw];
}

export function normalizeSiteId(value: unknown, fallback: SiteId = SITE_CN): SiteId {
  return parseSiteId(value) ?? fallback;
}

export function isKnownSite(value: unknown): boolean {
  return parseSiteId(value) !== undefined;
}

export function siteOf(siteId: SiteId): SitePreset {
  return SITES[siteId];
}

export function siteIdOfProvider(provider: unknown): SiteId | undefined {
  if (typeof provider !== 'string') return undefined;
  return SITE_IDS.find((id) => SITES[id].provider === provider);
}
