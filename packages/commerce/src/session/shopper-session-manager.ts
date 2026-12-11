import { DEFAULT_EXPIRY_BUFFER_MS, DEFAULT_TOKEN_KEY } from '../constants';
import { debug } from '../debug';
import { CommerceError, isAuthFailure } from '../errors';
import {
  CommerceRequestOptions,
  ShopperCredentials,
  ShopperRegistration,
  ShopperSession,
  ShopperUserType,
  TokenKey,
} from '../models';
import { isSessionUsable } from '../token/session-utils';
import { createSingleFlight } from '../token/single-flight';
import { CommerceTokenClient, TokenClientResult } from '../token/token-client';
import { CommerceTokenStore } from '../token-store/token-store';

const unsupported = (operation: string) =>
  new CommerceError(`The configured token client does not support ${operation}.`, {
    source: 'sdk',
    code: 'unsupported-operation',
  });

/**
 * Why the session changed.
 * - `acquired`: a session was obtained where none was known before
 * - `refreshed`: same registered identity, new access token
 * - `replaced`: a previous session was lost and a new identity was obtained (e.g. an expired anonymous session)
 * - `cleared`: the session was removed
 * @public
 */
export type SessionChangeReason = 'acquired' | 'refreshed' | 'replaced' | 'cleared';

/**
 * Explicit shopper account operation that caused a session change.
 * Absent when the session changed on its own (for example an expired anonymous session).
 * @public
 */
export type SessionChangeCause = 'login' | 'register' | 'logout';

/**
 * Session change notification.
 * @public
 */
export interface SessionChangeEvent {
  /**
   * Why the session changed.
   */
  reason: SessionChangeReason;
  /**
   * The new session, or null when cleared.
   */
  session: ShopperSession | null;
  /**
   * Set on `replaced`: the userType of the session that was lost.
   */
  previousUserType?: ShopperUserType;
  /**
   * Set when an explicit account operation (login, registration or logout) changed the session.
   */
  cause?: SessionChangeCause;
}

/**
 * Configuration for {@link ShopperSessionManager}.
 * @public
 */
export interface ShopperSessionManagerConfig {
  /**
   * Where tokens come from.
   */
  tokenClient: CommerceTokenClient;
  /**
   * Where tokens are kept.
   */
  tokenStore: CommerceTokenStore;
  /**
   * Time before expiry at which a session is renewed.
   * @default 60000
   */
  expiryBufferMs?: number;
}

/**
 * Resolves the storage key for the current session. Always the default key in this release.
 * @returns {TokenKey} token key
 * @internal
 */
export const resolveTokenKey = (): TokenKey => DEFAULT_TOKEN_KEY;

/**
 * Owns the shopper token lifecycle: keeps a usable session available, refreshes registered sessions,
 * replaces expired anonymous sessions, and notifies listeners of identity changes.
 * Concurrent requests for a session share a single upstream call.
 * @public
 */
export class ShopperSessionManager {
  private current: ShopperSession | null = null;
  private flight = createSingleFlight<ShopperSession>();
  private listeners = new Set<(event: SessionChangeEvent) => void>();
  private bufferMs: number;

  /**
   * @param {ShopperSessionManagerConfig} config manager configuration
   */
  constructor(private config: ShopperSessionManagerConfig) {
    this.bufferMs = config.expiryBufferMs ?? DEFAULT_EXPIRY_BUFFER_MS;
  }

  /**
   * Returns a usable session, acquiring or refreshing one as needed.
   * Network and server errors are surfaced; they never silently replace the current identity.
   * @param {CommerceRequestOptions} [options] request options
   * @returns {Promise<ShopperSession>} usable session
   */
  async ensureSession(options?: CommerceRequestOptions): Promise<ShopperSession> {
    const usable = this.pickUsable(await this.readStore());
    if (usable) return usable;
    return this.flight.run(() => this.acquire({ options }));
  }

  /**
   * Replaces a session whose access token was rejected (HTTP 401). If another caller (or tab) already
   * replaced it, the newer session is returned without another upstream call.
   * @param {string} [rejectedAccessToken] the access token that was rejected
   * @param {CommerceRequestOptions} [options] request options
   * @returns {Promise<ShopperSession>} new session
   */
  invalidate(rejectedAccessToken?: string, options?: CommerceRequestOptions): Promise<ShopperSession> {
    return this.flight.run(() => this.acquire({ force: true, rejectedAccessToken, options }));
  }

  /**
   * Drops the current session and starts a new anonymous one.
   * @param {CommerceRequestOptions} [options] request options
   * @param {SessionChangeCause} [cause] account operation that requested the reset (e.g. `logout`)
   * @returns {Promise<ShopperSession>} new anonymous session
   */
  async reset(options?: CommerceRequestOptions, cause?: SessionChangeCause): Promise<ShopperSession> {
    await this.settlePending();
    return this.flight.run(async () => {
      const previous = (await this.readStore()) ?? this.current;
      await this.clearStorage(options);

      const result = await this.config.tokenClient.getAnonymousToken(options);
      await this.persist(result);
      this.emit(
        previous
          ? {
              reason: 'replaced',
              session: result.session,
              previousUserType: previous.userType,
              ...(cause ? { cause } : {}),
            }
          : { reason: 'acquired', session: result.session, ...(cause ? { cause } : {}) }
      );
      return result.session;
    });
  }

  /**
   * Signs a shopper in with username/password credentials and replaces the current session.
   * The current session is left untouched when the credentials are rejected.
   * Does not transfer or merge carts.
   * @param {ShopperCredentials} credentials shopper credentials; never stored
   * @param {CommerceRequestOptions} [options] request options
   * @returns {Promise<ShopperSession>} registered session
   */
  login(credentials: ShopperCredentials, options?: CommerceRequestOptions): Promise<ShopperSession> {
    const { tokenClient } = this.config;
    if (!tokenClient.login) {
      return Promise.reject(unsupported('login'));
    }
    return this.replaceWith(() => tokenClient.login!(credentials, options), 'login');
  }

  /**
   * Registers the current anonymous shopper (OrderCloud self-registration) and replaces the session
   * with a registered one. OrderCloud reassigns the anonymous shopper's unsubmitted cart.
   * @param {ShopperRegistration} registration registration details; the password is never stored
   * @param {CommerceRequestOptions} [options] request options
   * @returns {Promise<ShopperSession>} registered session
   */
  register(
    registration: ShopperRegistration,
    options?: CommerceRequestOptions
  ): Promise<ShopperSession> {
    const { tokenClient } = this.config;
    if (!tokenClient.register) {
      return Promise.reject(unsupported('register'));
    }
    return this.replaceWith(async (previous) => {
      const anonymousAccessToken =
        previous && previous.userType === 'anonymous' && isSessionUsable(previous, { bufferMs: 0 })
          ? previous.accessToken
          : undefined;
      return tokenClient.register!(registration, anonymousAccessToken, options);
    }, 'register');
  }

  /**
   * Drops the current session without obtaining a new one.
   * @param {CommerceRequestOptions} [options] request options
   */
  async clear(options?: CommerceRequestOptions): Promise<void> {
    await this.settlePending();
    await this.clearStorage(options);
    this.emit({ reason: 'cleared', session: null });
  }

  /**
   * Last known session, without any I/O. May be stale or expired.
   * @returns {ShopperSession | null} last known session
   */
  peek(): ShopperSession | null {
    return this.current;
  }

  /**
   * Subscribes to session changes.
   * @param {(event: SessionChangeEvent) => void} listener listener
   * @returns {() => void} unsubscribe function
   */
  subscribe(listener: (event: SessionChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async replaceWith(
    operation: (previous: ShopperSession | null) => Promise<TokenClientResult>,
    cause: SessionChangeCause
  ): Promise<ShopperSession> {
    await this.settlePending();
    const previous = (await this.readStore()) ?? this.current;
    // the upstream call runs outside the single flight so a rejected login never fails concurrent
    // session requests; pending flights are settled again so they cannot overwrite the new session
    const result = await operation(previous);
    await this.settlePending();
    if (!result.persisted) {
      // never let a previous identity's refresh token outlive the replacement
      await this.config.tokenStore.clear(resolveTokenKey());
    }
    await this.persist(result);

    const { session } = result;
    this.emit(
      previous
        ? { reason: 'replaced', session, previousUserType: previous.userType, cause }
        : { reason: 'acquired', session, cause }
    );
    return session;
  }

  private async acquire({
    force = false,
    rejectedAccessToken,
    options,
  }: {
    force?: boolean;
    rejectedAccessToken?: string;
    options?: CommerceRequestOptions;
  }): Promise<ShopperSession> {
    // re-read inside the flight: another caller, tab or server response may have renewed it already
    const stored = await this.readStore();
    const usable = this.pickUsable(stored);
    if (usable && (!force || usable.accessToken !== rejectedAccessToken)) {
      return usable;
    }

    const previous = stored ?? this.current;
    const { tokenClient } = this.config;
    const useRefresh = tokenClient.serverManagedRefresh
      ? force || previous !== null
      : previous?.userType === 'registered' && !!previous.refreshToken;

    let result: TokenClientResult | undefined;
    if (useRefresh) {
      try {
        result = await tokenClient.refresh(previous?.refreshToken, options);
      } catch (error) {
        if (!isAuthFailure(error)) throw error;
        debug('refresh rejected, falling back to anonymous session');
      }
    }
    result = result ?? (await tokenClient.getAnonymousToken(options));
    await this.persist(result);

    const { session } = result;
    if (previous?.userType === 'registered' && session.userType === 'registered' && useRefresh) {
      this.emit({ reason: 'refreshed', session });
    } else if (previous) {
      this.emit({ reason: 'replaced', session, previousUserType: previous.userType });
    } else {
      this.emit({ reason: 'acquired', session });
    }
    return session;
  }

  /**
   * Prefers a usable stored session; falls back to a usable in-memory session so a store that cannot
   * persist (e.g. cookies blocked by the browser) does not cause a new identity on every call.
   * @param {ShopperSession | null} stored session read from the store
   * @returns {ShopperSession | null} usable session, or null
   */
  private pickUsable(stored: ShopperSession | null): ShopperSession | null {
    if (isSessionUsable(stored, { bufferMs: this.bufferMs })) {
      this.current = stored;
      return stored;
    }
    return isSessionUsable(this.current, { bufferMs: this.bufferMs }) ? this.current : null;
  }

  private async readStore(): Promise<ShopperSession | null> {
    return (await this.config.tokenStore.get(resolveTokenKey())) ?? null;
  }

  private async persist(result: TokenClientResult): Promise<void> {
    if (!result.persisted) {
      await this.config.tokenStore.set(resolveTokenKey(), result.session);
    }
    this.current = result.session;
  }

  private async clearStorage(options?: CommerceRequestOptions): Promise<void> {
    this.current = null;
    await this.config.tokenStore.clear(resolveTokenKey());
    await this.config.tokenClient.clear?.(options);
  }

  private async settlePending(): Promise<void> {
    // loop so a flight started while waiting is also settled; callers run synchronously afterwards
    while (this.flight.isPending()) {
      await this.flight.wait();
    }
  }

  private emit(event: SessionChangeEvent): void {
    debug('session %s (%s)', event.reason, event.session?.userType ?? 'none');
    this.listeners.forEach((listener) => {
      try {
        listener(event);
      } catch (error) {
        debug('session listener error: %o', error);
      }
    });
  }
}
