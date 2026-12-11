import { DEFAULT_TOKEN_ENDPOINT } from '../constants';
import { CommerceError } from '../errors';
import { commerceFetch } from '../http';
import {
  CommerceRequestOptions,
  ShopperCredentials,
  ShopperRegistration,
  ShopperSession,
} from '../models';
import { CommerceTokenClient, TokenClientResult } from './token-client';

/**
 * Configuration for {@link RouteHandlerTokenClient}.
 * @public
 */
export interface RouteHandlerTokenClientConfig {
  /**
   * Same-origin application endpoint that manages commerce tokens server-side.
   * @default '/api/commerce/token'
   */
  endpoint?: string;
  /**
   * Request timeout in milliseconds.
   */
  timeout?: number;
  /**
   * Fetch override.
   */
  fetch?: typeof fetch;
}

/**
 * Response body of the commerce token endpoint. Never contains a refresh token.
 * @public
 */
export interface CommerceTokenEndpointResponse {
  accessToken: string;
  expiresAt: number;
  userType: ShopperSession['userType'];
}

/**
 * Request body accepted by the commerce token endpoint (`POST`).
 * - `{ forceRefresh?: boolean }`: return, refresh or mint a session
 * - `{ action: 'login', username, password }`: sign a shopper in
 * - `{ action: 'register', registration }`: register the current anonymous shopper
 * @public
 */
export type CommerceTokenEndpointRequest =
  | { action?: undefined; forceRefresh?: boolean }
  | { action: 'login'; username: string; password: string }
  | { action: 'register'; registration: ShopperRegistration };

/**
 * Obtains shopper tokens from a same-origin application endpoint (for example the Next.js
 * `createCommerceTokenRouteHandler`). The endpoint keeps the refresh token in an httpOnly cookie,
 * sets the session cookies, and decides which grant to use; the browser never sees a refresh token.
 * @public
 */
export class RouteHandlerTokenClient implements CommerceTokenClient {
  /**
   * The endpoint holds the refresh token and decides whether a refresh is possible.
   */
  readonly serverManagedRefresh = true;
  private endpoint: string;

  /**
   * @param {RouteHandlerTokenClientConfig} [config] client configuration
   */
  constructor(private config: RouteHandlerTokenClientConfig = {}) {
    this.endpoint = config.endpoint ?? DEFAULT_TOKEN_ENDPOINT;
  }

  /**
   * Asks the endpoint for a session. The endpoint returns its current session, refreshes a registered
   * session it holds, or mints a new anonymous session.
   * @param {CommerceRequestOptions} [options] request options
   * @returns {Promise<TokenClientResult>} session (already persisted by the endpoint)
   */
  getAnonymousToken(options?: CommerceRequestOptions): Promise<TokenClientResult> {
    return this.post({}, options);
  }

  /**
   * Asks the endpoint to replace the current access token (after it was rejected or expired).
   * @param {string | undefined} _refreshToken ignored; the endpoint holds the refresh token
   * @param {CommerceRequestOptions} [options] request options
   * @returns {Promise<TokenClientResult>} session (already persisted by the endpoint)
   */
  refresh(_refreshToken: string | undefined, options?: CommerceRequestOptions): Promise<TokenClientResult> {
    return this.post({ forceRefresh: true }, options);
  }

  /**
   * Asks the endpoint to sign the shopper in. The endpoint performs the `password` grant
   * server-side and keeps the refresh token in an httpOnly cookie.
   * @param {ShopperCredentials} credentials shopper credentials
   * @param {CommerceRequestOptions} [options] request options
   * @returns {Promise<TokenClientResult>} registered session (already persisted by the endpoint)
   */
  login(credentials: ShopperCredentials, options?: CommerceRequestOptions): Promise<TokenClientResult> {
    return this.post(
      { action: 'login', username: credentials.username, password: credentials.password },
      options,
      true
    );
  }

  /**
   * Asks the endpoint to register the current anonymous shopper. The endpoint reads the anonymous
   * session from its own cookies, so no token is sent from the browser.
   * @param {ShopperRegistration} registration registration details
   * @param {string | undefined} _anonymousAccessToken ignored; the endpoint reads it from cookies
   * @param {CommerceRequestOptions} [options] request options
   * @returns {Promise<TokenClientResult>} registered session (already persisted by the endpoint)
   */
  register(
    registration: ShopperRegistration,
    _anonymousAccessToken: string | undefined,
    options?: CommerceRequestOptions
  ): Promise<TokenClientResult> {
    return this.post({ action: 'register', registration }, options, true);
  }

  /**
   * Asks the endpoint to clear the session cookies.
   * @param {CommerceRequestOptions} [options] request options
   */
  async clear(options: CommerceRequestOptions = {}): Promise<void> {
    await commerceFetch<unknown>(
      this.endpoint,
      { ...options, method: 'DELETE', credentials: 'same-origin' },
      { timeout: this.config.timeout, fetch: this.config.fetch }
    );
  }

  private async post(
    body: CommerceTokenEndpointRequest,
    options: CommerceRequestOptions = {},
    accountAction = false
  ): Promise<TokenClientResult> {
    const headers = new Headers(options.headers);
    headers.set('Content-Type', 'application/json');
    headers.set('Accept', 'application/json');

    let data: CommerceTokenEndpointResponse;
    try {
      data = await commerceFetch<CommerceTokenEndpointResponse>(
        this.endpoint,
        {
          ...options,
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify(body),
        },
        { timeout: this.config.timeout, fetch: this.config.fetch }
      );
    } catch (error) {
      if (error instanceof CommerceError && error.status !== undefined) {
        // the endpoint is SDK-owned, so its errors are not OrderCloud/proxy errors; account actions
        // keep the sanitized error code and validation errors returned by the endpoint
        const keepDetails = accountAction && (!!error.code || !!error.errors?.length);
        throw new CommerceError(
          keepDetails ? error.message : `Commerce token endpoint error (${error.status}).`,
          {
            source: 'sdk',
            status: error.status,
            ...(keepDetails ? { code: error.code, errors: error.errors } : {}),
          }
        );
      }
      throw error;
    }

    if (
      !data ||
      typeof data.accessToken !== 'string' ||
      !data.accessToken ||
      typeof data.expiresAt !== 'number' ||
      (data.userType !== 'anonymous' && data.userType !== 'registered')
    ) {
      throw new CommerceError('Commerce token endpoint returned an invalid response.', {
        source: 'sdk',
      });
    }

    return {
      session: { accessToken: data.accessToken, expiresAt: data.expiresAt, userType: data.userType },
      persisted: true,
    };
  }
}
