/**
 * Credential domain model, JWT parsing, identity scope key derivation,
 * and symlink/hardlink-hardened FileCredentialStore.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { siteOf, type SiteId } from '../../shared/sites.js';
import { QwenError, QwenErrorCode } from '../errors.js';
import { asNonEmptyString, normalizeTimestampIso } from '../http.js';

export type AccountTarget = 'c' | 'biz';

export interface CredentialUser {
  readonly id: string | null;
  readonly name: string | null;
  readonly username: string | null;
  readonly email: string | null;
  readonly organizationId: string | null;
  readonly teamId: string | null;
  readonly dataPolicyAgreed: boolean;
}

export interface StoredCredential {
  readonly schemaVersion: number;
  readonly siteId: SiteId;
  readonly token: string;
  readonly refreshToken: string;
  readonly expiresAt: string | null;
  readonly refreshTokenExpiresAt: string | null;
  readonly loginDeviceId: string;
  readonly loginMethod: 'device-flow' | 'pat' | 'identity-switch';
  readonly accountTarget: AccountTarget;
  readonly gatewayOrigin?: string;
  readonly user: CredentialUser;
}

export interface CredentialStore {
  read(siteId: SiteId): Promise<StoredCredential | undefined>;
  write(siteId: SiteId, credential: StoredCredential): Promise<void>;
  update(
    siteId: SiteId,
    mutate: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
  ): Promise<StoredCredential | undefined>;
  clear(siteId: SiteId): Promise<boolean>;
}

const DEFAULT_MIN_REFRESH_SKEW_MS = 60_000;
const MAX_PROACTIVE_REFRESH_SKEW_MS = 48 * 60 * 60 * 1000;
const PROACTIVE_REFRESH_FRACTION = 0.3;

export function resolveSiteCredentialPath(
  siteId: SiteId,
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): string {
  if (typeof explicit === 'string' && explicit !== '') return explicit;
  const site = siteOf(siteId);
  const fromEnv = env[site.envCredentialFile];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
  return path.join(homeDir, '.dsh', site.credentialFile);
}

export async function getOrCreateMachineId(
  filePath = path.join(os.homedir(), '.dsh', 'qwenwork-machine-id'),
): Promise<string> {
  try {
    const existing = (await fs.readFile(filePath, 'utf8')).trim();
    if (existing.length > 0) return existing;
  } catch {
    /* first run */
  }
  const id = crypto.randomUUID();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, id, { mode: 0o600 });
  return id;
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  if (typeof token !== 'string' || token === '') return null;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function resolveGatewayOrigin(credential: StoredCredential, siteId: SiteId): string {
  if (typeof credential.gatewayOrigin === 'string' && credential.gatewayOrigin.trim() !== '') {
    return credential.gatewayOrigin.trim().replace(/\/+$/, '');
  }
  const claims = decodeJwtPayload(credential.token);
  const iss = asNonEmptyString(claims?.iss);
  if (iss !== null) {
    try {
      const parsed = new URL(iss);
      if (parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      /* non-URL iss claim */
    }
  }
  return siteOf(siteId).gateway;
}

/**
 * Identity scope key aligned with QwenWork 2.0.2:
 * `v2:[authority, kind, userId, orgId]`
 */
export function deriveIdentityScopeKey(credential: StoredCredential, gatewayOrigin: string): string {
  return `v2:${JSON.stringify([
    gatewayOrigin,
    credential.accountTarget,
    credential.user.id ?? '',
    credential.user.organizationId ?? '',
  ])}`;
}

export function isTokenExpired(
  credential: Pick<StoredCredential, 'expiresAt'>,
  skewMs = DEFAULT_MIN_REFRESH_SKEW_MS,
  now = Date.now(),
): boolean {
  if (!credential.expiresAt) return false;
  const ts = Date.parse(credential.expiresAt);
  if (Number.isNaN(ts)) return false;
  return ts - skewMs <= now;
}

export function computeRefreshSkewMs(
  credential: Pick<StoredCredential, 'expiresAt'> & { readonly token?: string },
  minSkewMs = DEFAULT_MIN_REFRESH_SKEW_MS,
): number {
  const claims = typeof credential.token === 'string' ? decodeJwtPayload(credential.token) : null;
  const iatMs = numericTimestampMs(claims?.iat);
  const expMs =
    numericTimestampMs(claims?.exp) ??
    (credential.expiresAt ? Date.parse(credential.expiresAt) : Number.NaN);
  if (iatMs === null || !Number.isFinite(expMs) || expMs <= iatMs) {
    return minSkewMs;
  }
  const lifetimeMs = expMs - iatMs;
  const proactiveMs = Math.floor(lifetimeMs * PROACTIVE_REFRESH_FRACTION);
  return Math.max(minSkewMs, Math.min(MAX_PROACTIVE_REFRESH_SKEW_MS, proactiveMs));
}

function numericTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num > 1e12 ? num : num * 1000;
      }
    }
  }
  return null;
}

export function normalizeCredential(raw: unknown, siteId: SiteId): StoredCredential {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '凭据内容不是合法对象。');
  }
  const rec = raw as Record<string, unknown>;
  const token = asNonEmptyString(rec.token);
  if (token === null) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '凭据缺少 token 字段。');
  }

  const refreshToken = typeof rec.refreshToken === 'string' ? rec.refreshToken : '';
  const claims = decodeJwtPayload(token) ?? {};
  const rawUser =
    typeof rec.user === 'object' && rec.user !== null && !Array.isArray(rec.user)
      ? (rec.user as Record<string, unknown>)
      : {};

  const organizationId =
    asNonEmptyString(rawUser.organizationId) ??
    asNonEmptyString(rawUser.organization_id) ??
    asNonEmptyString(claims.biz_org_id) ??
    asNonEmptyString(claims.org_id) ??
    null;

  const teamId =
    asNonEmptyString(rawUser.teamId) ??
    asNonEmptyString(rawUser.team_id) ??
    asNonEmptyString(claims.team_id) ??
    null;

  const explicitTarget =
    rec.accountTarget === 'biz' || rec.accountTarget === 'c' ? rec.accountTarget : undefined;
  const accountTarget: AccountTarget =
    explicitTarget ?? (organizationId !== null || teamId !== null ? 'biz' : 'c');

  const rawMethod = rec.loginMethod;
  const loginMethod: StoredCredential['loginMethod'] =
    rawMethod === 'pat' || rawMethod === 'identity-switch' ? rawMethod : 'device-flow';

  const gatewayOrigin = asNonEmptyString(rec.gatewayOrigin) ?? undefined;

  return {
    schemaVersion: 3,
    siteId,
    token,
    refreshToken,
    expiresAt: normalizeTimestampIso(rec.expiresAt ?? claims.exp),
    refreshTokenExpiresAt: normalizeTimestampIso(rec.refreshTokenExpiresAt),
    loginDeviceId: asNonEmptyString(rec.loginDeviceId) ?? '',
    loginMethod,
    accountTarget,
    ...(gatewayOrigin !== undefined ? { gatewayOrigin } : {}),
    user: {
      id:
        asNonEmptyString(rawUser.id) ??
        asNonEmptyString(claims.user_id) ??
        asNonEmptyString(claims.sub) ??
        null,
      name: asNonEmptyString(rawUser.name) ?? asNonEmptyString(claims.username) ?? null,
      username: asNonEmptyString(rawUser.username) ?? asNonEmptyString(claims.username) ?? null,
      email: asNonEmptyString(rawUser.email) ?? asNonEmptyString(claims.email) ?? null,
      organizationId,
      teamId,
      dataPolicyAgreed: rawUser.dataPolicyAgreed !== false,
    },
  };
}

/**
 * Guard against symlink or hardlink substitution before reading local credential files
 * (matching QwenWork 2.0.2 `readUpgradeIdentityCandidate`).
 */
async function assertRegularSingleLinkFile(filePath: string): Promise<void> {
  const stat = await fs.lstat(filePath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    throw new QwenError(
      QwenErrorCode.CREDENTIAL_UNSAFE_FILE,
      `拒绝读取不安全的凭据文件（必须为普通单链接文件）：${path.basename(filePath)}`,
    );
  }
}

export interface FileCredentialStoreOptions {
  readonly pathForSite?: (siteId: SiteId) => string;
}

export class FileCredentialStore implements CredentialStore {
  private readonly pathForSite: (siteId: SiteId) => string;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(options: FileCredentialStoreOptions = {}) {
    this.pathForSite = options.pathForSite ?? ((siteId) => resolveSiteCredentialPath(siteId));
  }

  async read(siteId: SiteId): Promise<StoredCredential | undefined> {
    const filePath = this.pathForSite(siteId);
    try {
      await assertRegularSingleLinkFile(filePath);
    } catch (error) {
      if (isEnoent(error)) return undefined;
      throw error;
    }

    const raw = await fs.readFile(filePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '本机凭据文件不是合法 JSON。', {
        cause: error,
      });
    }
    return normalizeCredential(parsed, siteId);
  }

  async write(siteId: SiteId, credential: StoredCredential): Promise<void> {
    await this.runSerialized(siteId, () => this.writeAtomic(this.pathForSite(siteId), credential));
  }

  async update(
    siteId: SiteId,
    mutate: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
  ): Promise<StoredCredential | undefined> {
    return this.runSerialized(siteId, async () => {
      const current = await this.read(siteId);
      const next = await mutate(current);
      if (next === undefined) return current;
      await this.writeAtomic(this.pathForSite(siteId), next);
      return next;
    });
  }

  async clear(siteId: SiteId): Promise<boolean> {
    return this.runSerialized(siteId, async () => {
      const filePath = this.pathForSite(siteId);
      try {
        await fs.unlink(filePath);
        return true;
      } catch (error) {
        if (isEnoent(error)) return false;
        throw error;
      }
    });
  }

  private async writeAtomic(filePath: string, credential: StoredCredential): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tmpPath, `${JSON.stringify(credential, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  }

  private runSerialized<T>(siteId: SiteId, task: () => Promise<T>): Promise<T> {
    const key = this.pathForSite(siteId);
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(task);
    this.queues.set(key, run);
    void run.finally(() => {
      if (this.queues.get(key) === run) this.queues.delete(key);
    });
    return run;
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}
