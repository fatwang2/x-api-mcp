import type { Config } from "./config-core.js";
import { XApiError, describeError, parseBody } from "./errors.js";
import type { MediaSources } from "./media.js";
import { refreshToken } from "./oauth.js";
import { Account, Store, accountKey } from "./store.js";

const REFRESH_MARGIN_MS = 120_000;

/**
 * Refresh one account's access token under the store lock and save the result. X refresh
 * tokens are single use: once X answers, the old one is dead, so the new pair must reach the
 * store or the account has to be authorized again. `seen` is the access token the caller found
 * stale; if another caller already replaced it, its fresh token is returned without a refresh.
 */
export async function refreshStoredAccount(
  cfg: Config,
  store: Store,
  key: string,
  seen: string,
  force: boolean,
): Promise<string> {
  return store.withLock(async () => {
    const data = await store.read();
    const cur = data.accounts[key];
    if (!cur) throw new Error(`Account "${key}" was removed`);
    const fresh = Date.now() < cur.expires_at - REFRESH_MARGIN_MS;
    if (fresh && (!force || cur.access_token !== seen)) return cur.access_token;
    if (!cur.refresh_token) {
      throw new Error(`Access token for @${cur.username} expired and no refresh token is stored; run add_account again.`);
    }
    let t;
    try {
      t = await refreshToken(cfg, cur.client_id, cur.refresh_token);
    } catch (e) {
      const status = (e as XApiError).status;
      const rejected = status === 400 || status === 401;
      throw new Error(
        `Refreshing the token for @${cur.username} failed (${(e as Error).message}). ` +
          (rejected
            ? "X no longer accepts the stored refresh token; re-authorize with add_account."
            : "This looks temporary; try again shortly."),
      );
    }
    cur.access_token = t.access_token;
    cur.refresh_token = t.refresh_token ?? cur.refresh_token;
    cur.expires_at = Date.now() + (t.expires_in ?? 7200) * 1000;
    if (t.scope) cur.scope = t.scope;
    await store.write(data);
    return cur.access_token;
  });
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  form?: FormData;
  /** OAuth scopes the endpoint needs; checked against the account's granted scopes first. */
  scopes?: string[];
}

/** Authenticated X API v2 client that acts on behalf of one of the locally stored accounts. */
export class XClient {
  constructor(
    readonly cfg: Config,
    readonly store: Store,
    /** Where upload_media and media_files may read media from on this server. */
    readonly media: MediaSources = {},
  ) {}

  /** Resolve an account argument (or the default) to a store key. */
  async resolveAccount(name?: string): Promise<string> {
    const data = await this.store.read();
    const keys = Object.keys(data.accounts);
    if (name) {
      const k = accountKey(name);
      if (data.accounts[k]) return k;
      throw new Error(
        `Account "${name}" is not authorized. Known: ${keys.join(", ") || "none"}. Use add_account to authorize it.`,
      );
    }
    const fallback = data.default_account ?? (this.cfg.defaultAccount && accountKey(this.cfg.defaultAccount));
    if (fallback && data.accounts[fallback]) return fallback;
    if (keys.length === 1) return keys[0];
    if (keys.length === 0) throw new Error("No X account authorized yet. Use add_account first.");
    throw new Error(
      `Several accounts are authorized (${keys.join(", ")}); pass "account" or set a default with set_default_account.`,
    );
  }

  async getAccount(key: string): Promise<Account> {
    const a = (await this.store.read()).accounts[key];
    if (!a) throw new Error(`Account "${key}" not found`);
    return a;
  }

  async getAccessToken(key: string, force = false): Promise<string> {
    const a = await this.getAccount(key);
    if (!force && Date.now() < a.expires_at - REFRESH_MARGIN_MS) return a.access_token;
    // A store that can run the refresh itself (the remote Durable Object) does, so the rotated
    // refresh token is saved even if the request that asked for it goes away mid-refresh.
    if (this.store.refreshAccount) return this.store.refreshAccount(key, a.access_token, force);
    return refreshStoredAccount(this.cfg, this.store, key, a.access_token, force);
  }

  async request<T = any>(
    account: string,
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<T> {
    const key = await this.resolveAccount(account);
    await this.checkScopes(key, opts.scopes);
    let token = await this.getAccessToken(key);
    for (let attempt = 0; ; attempt++) {
      const r = await this.raw(token, method, path, opts);
      if (r.status === 401 && attempt === 0) {
        token = await this.getAccessToken(key, true);
        continue;
      }
      const body = await parseBody(r);
      if (!r.ok || (body?.errors && body.data === undefined)) {
        const reset = Number(r.headers.get("x-rate-limit-reset")) || undefined;
        let msg = `${method} ${path} -> ${r.status}: ${describeError(body)}`;
        if (r.status === 429 && reset) msg += ` (rate limited until ${new Date(reset * 1000).toISOString()})`;
        throw new XApiError(msg, r.status, body, reset);
      }
      return body as T;
    }
  }

  private async checkScopes(key: string, needed?: string[]): Promise<void> {
    const a = await this.getAccount(key);
    if (!needed?.length || !a.scope) return;
    const granted = new Set(a.scope.split(/\s+/));
    const missing = needed.filter((s) => !granted.has(s));
    if (missing.length) {
      const dm = missing.some((s) => s.startsWith("dm."));
      throw new Error(
        `@${a.username} was authorized without scope(s) ${missing.join(", ")}. ` +
          (dm && !this.cfg.dmEnabled
            ? "Enable Direct Messages in the X App settings, set X_ENABLE_DM=1, then run add_account again for this account."
            : "Run add_account again for this account to grant them."),
      );
    }
  }

  /** User ID of a stored account (no API call). */
  async userId(account?: string): Promise<string> {
    return (await this.getAccount(await this.resolveAccount(account))).user_id;
  }

  /** Unauthenticated-by-store request with an explicit bearer token (used right after OAuth). */
  async raw(token: string, method: string, path: string, opts: RequestOptions = {}): Promise<Response> {
    const url = new URL(this.cfg.apiBase + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.form) {
      body = opts.form;
    }
    return fetch(url, { method, headers, body });
  }
}
