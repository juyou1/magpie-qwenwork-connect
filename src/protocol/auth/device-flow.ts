/**
 * OAuth2 PKCE Device Flow for QwenWork 2.0.2 (.cn and .ai).
 */

import crypto from 'node:crypto';
import { siteOf, type SiteId } from '../../shared/sites.js';
import { redactSecrets } from '../errors.js';
import { parsePositiveSeconds, readResponseText } from '../http.js';
import {
  decodeJwtPayload,
  getOrCreateMachineId,
  normalizeCredential,
  type CredentialStore,
  type StoredCredential,
} from './credentials.js';

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

export function createPkce(): PkcePair {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildAuthUrl(params: {
  readonly siteId: SiteId;
  readonly challenge: string;
  readonly nonce: string;
  readonly machineId: string;
  readonly base?: string;
}): string {
  const site = siteOf(params.siteId);
  const qs = new URLSearchParams({
    challenge: params.challenge,
    challenge_method: 'S256',
    nonce: params.nonce,
    machine_id: params.machineId,
    client_id: site.clientId,
    redirect_uri: site.redirectUri,
  });
  return `${params.base ?? site.gateway}/device/selectAccounts?${qs.toString()}`;
}

export interface DevicePollPayload {
  readonly token: string;
  readonly refresh_token?: string;
  readonly refreshToken?: string;
  readonly expires_at?: string | number;
  readonly expiresAt?: string | number;
  readonly expires_in?: string | number;
  readonly expiresIn?: string | number;
  readonly refresh_token_expires_at?: string | number;
  readonly refreshTokenExpiresAt?: string | number;
  readonly refresh_token_expires_in?: string | number;
  readonly refreshTokenExpiresIn?: string | number;
  readonly user_id?: string;
  readonly user_name?: string;
}

export async function pollDeviceToken(options: {
  readonly siteId: SiteId;
  readonly nonce: string;
  readonly verifier: string;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly perRequestTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly base?: string;
  readonly signal?: AbortSignal;
}): Promise<DevicePollPayload> {
  const {
    siteId,
    nonce,
    verifier,
    intervalMs = 2_000,
    timeoutMs = 5 * 60 * 1000,
    perRequestTimeoutMs = 15_000,
    fetchImpl = globalThis.fetch,
    base = siteOf(siteId).gateway,
    signal,
  } = options;

  const qs = new URLSearchParams({ nonce, verifier, challenge_method: 'S256' });
  const url = `${base}/api/v1/deviceToken/poll?${qs.toString()}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (signal?.aborted) {
      throw new Error('login aborted');
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;

    const attemptTimeoutMs = Math.min(perRequestTimeoutMs, remainingMs);
    const reqAc = new AbortController();
    const reqTimer = setTimeout(
      () => reqAc.abort(new DOMException(`deviceToken/poll timeout after ${attemptTimeoutMs}ms`, 'TimeoutError')),
      attemptTimeoutMs,
    );
    const reqSignal = signal ? AbortSignal.any([signal, reqAc.signal]) : reqAc.signal;

    let response: Response;
    let bodyText = '';
    try {
      response = await fetchImpl(url, { signal: reqSignal });
      if (response.status !== 404) {
        bodyText = await readResponseText(response, { signal: reqSignal, maxBytes: 64 * 1024 });
      }
    } catch {
      if (signal?.aborted) throw new Error('login aborted');
      const leftAfterErr = deadline - Date.now();
      if (leftAfterErr <= 0) break;
      await cancellableSleep(Math.min(intervalMs, leftAfterErr), signal);
      continue;
    } finally {
      clearTimeout(reqTimer);
    }

    if (response.status === 200) {
      let body: Partial<DevicePollPayload> = {};
      try {
        body = JSON.parse(bodyText) as Partial<DevicePollPayload>;
      } catch {
        /* pending non-JSON payload */
      }
      if (typeof body.token === 'string' && body.token.length > 0) {
        return body as DevicePollPayload;
      }
    } else if (response.status !== 404) {
      const safe = redactSecrets(bodyText, 200);
      throw new Error(`deviceToken/poll HTTP ${response.status}${safe ? `: ${safe}` : ''}`);
    }

    const leftAfterAttempt = deadline - Date.now();
    if (leftAfterAttempt <= 0) break;
    await cancellableSleep(Math.min(intervalMs, leftAfterAttempt), signal);
  }

  throw new Error(`login timed out after ${Math.round(timeoutMs / 1000)}s`);
}

export function credentialFromPollPayload(
  payload: DevicePollPayload,
  params: { readonly siteId: SiteId; readonly machineId: string; readonly now?: number },
): StoredCredential {
  const now = params.now ?? Date.now();
  const claims = decodeJwtPayload(payload.token) ?? {};
  const expiresInSec = parsePositiveSeconds(payload.expires_in ?? payload.expiresIn);
  const refreshExpiresInSec = parsePositiveSeconds(
    payload.refresh_token_expires_in ?? payload.refreshTokenExpiresIn,
  );
  const expiresAt =
    payload.expires_at ??
    payload.expiresAt ??
    (expiresInSec !== null ? new Date(now + expiresInSec * 1000).toISOString() : undefined) ??
    claims.exp;
  const refreshTokenExpiresAt =
    payload.refresh_token_expires_at ??
    payload.refreshTokenExpiresAt ??
    (refreshExpiresInSec !== null
      ? new Date(now + refreshExpiresInSec * 1000).toISOString()
      : undefined);

  return normalizeCredential(
    {
      schemaVersion: 3,
      token: payload.token,
      refreshToken: payload.refresh_token ?? payload.refreshToken ?? '',
      expiresAt,
      refreshTokenExpiresAt,
      loginDeviceId: params.machineId,
      loginMethod: 'device-flow',
      user: {
        id: payload.user_id ?? claims.user_id ?? claims.sub ?? null,
        name: payload.user_name ?? claims.username ?? null,
        username: claims.username ?? null,
        email: claims.email ?? null,
        organizationId: claims.biz_org_id ?? claims.org_id ?? null,
        teamId: claims.team_id ?? null,
        dataPolicyAgreed: true,
      },
    },
    params.siteId,
  );
}

export async function startDeviceLogin(options: {
  readonly siteId: SiteId;
  readonly store: CredentialStore;
  readonly machineIdPath?: string;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly base?: string;
  readonly signal?: AbortSignal;
  readonly onUrl?: (url: string) => void;
}): Promise<{
  readonly siteId: SiteId;
  readonly url: string;
  readonly machineId: string;
  readonly credential: StoredCredential;
}> {
  const machineId = await getOrCreateMachineId(options.machineIdPath);
  const { verifier, challenge } = createPkce();
  const nonce = crypto.randomUUID();
  const url = buildAuthUrl({
    siteId: options.siteId,
    challenge,
    nonce,
    machineId,
    base: options.base,
  });

  options.onUrl?.(url);

  const payload = await pollDeviceToken({
    siteId: options.siteId,
    nonce,
    verifier,
    intervalMs: options.intervalMs,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
    base: options.base,
    signal: options.signal,
  });

  const credential = credentialFromPollPayload(payload, {
    siteId: options.siteId,
    machineId,
  });
  await options.store.write(options.siteId, credential);

  return {
    siteId: options.siteId,
    url,
    machineId,
    credential,
  };
}

function cancellableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('login aborted'));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('login aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
