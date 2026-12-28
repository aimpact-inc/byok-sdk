import type { AuthManager } from './auth-manager.js';

/**
 * `fetch` with the current device bearer token attached. On a 401, renews
 * the token once (reactive renewal, protocol §6.2) and retries exactly
 * once — never loops. A second 401 (or {@link AuthManager.handleUnauthorized}
 * throwing `DeviceRevokedError`) propagates to the caller.
 */
export async function authedFetch(url: string | URL, init: RequestInit, auth: AuthManager): Promise<Response> {
  const token = await auth.getValidAccessToken();
  const res = await fetch(url, withAuth(init, token));
  if (res.status !== 401) return res;

  const renewed = await auth.handleUnauthorized();
  return fetch(url, withAuth(init, renewed));
}

/** 4xx statuses that refuse nothing for good: a proxy or an overloaded Host gives them for a time. */
const PASSING_STATUSES: ReadonlySet<number> = new Set([401, 408, 425, 429]);

/**
 * Whether a status is a refusal that a later try gets again. A 401 is not: only
 * its typed `device_not_registered` body is the Host's word, and the caller reads that.
 */
export function isFinalRefusal(status: number): boolean {
  return status >= 400 && status < 500 && !PASSING_STATUSES.has(status);
}

function withAuth(init: RequestInit, token: string): RequestInit {
  return { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } };
}
