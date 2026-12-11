import { CartApi } from '../cart/cart-api';
import { CommerceError } from '../errors';
import { CommerceRequestOptions, MeUser, ShopperCredentials, ShopperRegistration } from '../models';
import { LineItem } from '../ordercloud-types';
import { ShopperSessionManager } from '../session/shopper-session-manager';
import {
  applyCartMerge,
  CartMergeCallback,
  CartMergeResult,
  CartMergeStrategy,
  emptyMergeResult,
  isCartMergeOption,
} from './cart-merge';

/**
 * Options for `service.shopper.login()`.
 * @public
 */
export interface LoginOptions extends CommerceRequestOptions {
  /**
   * What to do with the anonymous shopper's cart. Carts are never merged implicitly.
   * @default 'none'
   */
  mergeAnonymousCart?: CartMergeStrategy | CartMergeCallback;
}

/**
 * Result of a successful login. Authentication succeeded even when `cartMerge` reports a failure.
 * Never contains tokens or passwords.
 * @public
 */
export interface LoginResult {
  authenticated: true;
  userType: 'registered';
  cartMerge: CartMergeResult;
}

/**
 * Outcome of OrderCloud's anonymous cart reassignment during registration.
 * - `no-anonymous-cart`: the anonymous shopper had no unsubmitted cart
 * - `reassigned`: the anonymous cart is now the registered shopper's cart
 * - `not-reassigned`: the anonymous cart was not carried over (for example it was submitted or the
 *   anonymous session had expired)
 * - `unknown`: the cart could not be verified; registration still succeeded
 * @public
 */
export type RegistrationCartStatus = 'no-anonymous-cart' | 'reassigned' | 'not-reassigned' | 'unknown';

/**
 * Result of a successful registration. Never contains tokens or passwords.
 * @public
 */
export interface RegisterResult {
  /**
   * The new registered shopper, or null when it could not be loaded after registration.
   */
  user: MeUser | null;
  cart: {
    status: RegistrationCartStatus;
    /**
     * Anonymous cart ID before registration, when known.
     */
    anonymousOrderId: string | null;
    /**
     * Registered cart ID after registration, when known.
     */
    orderId: string | null;
    /**
     * Number of line items in the registered cart after registration, when known.
     */
    lineItemCount: number | null;
    /**
     * Set when status is `unknown`.
     */
    error: CommerceError | null;
  };
}

/**
 * Input for username recovery (`POST /v1/username/retrieve`). The commerce proxy supplies the
 * OrderCloud client ID from the Sitecore context.
 * @public
 */
export interface RetrieveUsernameInput {
  email: string;
}

/**
 * Input for starting a password reset (`POST /v1/password/reset`). OrderCloud sends the
 * verification code through the `ForgottenPassword` Message Sender. The commerce proxy supplies the
 * OrderCloud client ID from the Sitecore context.
 * @public
 */
export interface PasswordResetRequestInput {
  /**
   * Username of the account. At least one of `username` or `email` is required.
   */
  username?: string;
  /**
   * Email of the account. At least one of `username` or `email` is required.
   */
  email?: string;
  /**
   * Absolute `http(s)` URL of the application's reset page, included in the reset message.
   */
  url: string;
}

/**
 * Input for completing a password reset, either with a verification code
 * (`PUT /v1/password/reset/{verificationCode}`) or with a password reset token
 * (`POST /v1/me/password`). The commerce proxy supplies the OrderCloud client ID.
 * @public
 */
export type ResetPasswordInput =
  | {
      verificationCode: string;
      username: string;
      newPassword: string;
    }
  | {
      /**
       * Access token carrying the `PasswordReset` role (for example `PasswordRenewalAccessToken` from
       * a custom Message Sender payload). Used for this request only; never stored.
       */
      resetToken: string;
      newPassword: string;
    };

/**
 * Registered shopper account operations.
 * @public
 */
export interface ShopperAccountApi {
  /**
   * Signs a registered shopper in (OrderCloud `password` grant) and replaces the current session.
   * Carts are not merged unless `mergeAnonymousCart` selects a strategy.
   * Throws when authentication fails; cart merge problems are reported in `cartMerge`.
   */
  login(credentials: ShopperCredentials, options?: LoginOptions): Promise<LoginResult>;
  /**
   * Clears the registered session (including server-held refresh credentials) and starts a new
   * anonymous session.
   */
  logout(options?: CommerceRequestOptions): Promise<void>;
  /**
   * Registers the current anonymous shopper (`PUT /v1/me/register?anonUserToken=...`) and signs
   * them in. OrderCloud reassigns the anonymous cart; the outcome is verified and reported.
   */
  register(registration: ShopperRegistration, options?: CommerceRequestOptions): Promise<RegisterResult>;
  /**
   * Emails the usernames associated with an email address. OrderCloud responds the same way whether
   * or not the address exists.
   */
  retrieveUsername(input: RetrieveUsernameInput, options?: CommerceRequestOptions): Promise<void>;
  /**
   * Starts a password reset. OrderCloud sends a verification code through the `ForgottenPassword`
   * Message Sender; the SDK does not deliver email.
   */
  requestPasswordReset(
    input: PasswordResetRequestInput,
    options?: CommerceRequestOptions
  ): Promise<void>;
  /**
   * Completes a password reset with a verification code or a password reset token.
   */
  resetPassword(input: ResetPasswordInput, options?: CommerceRequestOptions): Promise<void>;
}

/**
 * Authorized request used by the account API.
 * @internal
 */
export type AccountRequest = <T>(path: `/v1/${string}`, init: RequestInit) => Promise<T>;

/**
 * Request sent with an explicit bearer token instead of the managed session.
 * @internal
 */
export type AccountTokenRequest = <T>(
  path: `/v1/${string}`,
  init: RequestInit,
  accessToken: string
) => Promise<T>;

/**
 * Dependencies of the account API.
 * @internal
 */
export interface AccountApiDependencies {
  request: AccountRequest;
  requestWithToken: AccountTokenRequest;
  sessionManager: ShopperSessionManager;
  cart: CartApi;
  me: { get(options?: CommerceRequestOptions): Promise<MeUser> };
}

const inputError = (message: string, code = 'invalid-input') =>
  new CommerceError(message, { source: 'sdk', code });

const requireString = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim()) {
    throw inputError(`${label} is required.`);
  }
  return value;
};

const jsonInit = (method: string, body: unknown, options: CommerceRequestOptions = {}): RequestInit => {
  const headers = new Headers(options.headers);
  headers.set('Content-Type', 'application/json');
  return { ...options, method, headers, body: JSON.stringify(body) };
};

/**
 * Validates an application reset URL: absolute `http(s)` without embedded credentials.
 * @param {unknown} value URL to validate
 * @returns {string} normalized URL
 * @throws {CommerceError} `invalid-reset-url`
 * @internal
 */
export function normalizeResetUrl(value: unknown): string {
  let url: URL;
  try {
    url = new URL(requireString(value, 'Reset URL'));
  } catch {
    throw inputError('Reset URL must be an absolute http(s) URL.', 'invalid-reset-url');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw inputError('Reset URL must be an absolute http(s) URL.', 'invalid-reset-url');
  }
  return url.toString();
}

const validateRegistration = (registration: ShopperRegistration): void => {
  if (!registration || typeof registration !== 'object') {
    throw inputError('Registration details are required.');
  }
  requireString(registration.username, 'Username');
  requireString(registration.password, 'Password');
  requireString(registration.firstName, 'First name');
  requireString(registration.lastName, 'Last name');
  requireString(registration.email, 'Email');
  if (registration.phone !== undefined && typeof registration.phone !== 'string') {
    throw inputError('Phone must be a string.');
  }
  if (
    registration.xp !== undefined &&
    (!registration.xp || typeof registration.xp !== 'object' || Array.isArray(registration.xp))
  ) {
    throw inputError('xp must be an object.');
  }
};

/**
 * Creates the shopper account API for an OrderCloud service.
 * @param {AccountApiDependencies} deps dependencies
 * @returns {ShopperAccountApi} account API
 * @internal
 */
export function createShopperAccountApi(deps: AccountApiDependencies): ShopperAccountApi {
  const { request, requestWithToken, sessionManager, cart, me } = deps;

  const readLineItems = async (options?: CommerceRequestOptions): Promise<LineItem[]> => {
    const order = await cart.get(options);
    if (!order.ID) return [];
    return (await cart.listLineItems(undefined, options)).Items;
  };

  return {
    login: async (credentials, options = {}) => {
      const { mergeAnonymousCart = 'none', ...requestOptions } = options;
      requireString(credentials?.username, 'Username');
      requireString(credentials?.password, 'Password');
      if (!isCartMergeOption(mergeAnonymousCart)) {
        throw inputError('Unsupported mergeAnonymousCart option.');
      }
      const strategyName = typeof mergeAnonymousCart === 'function' ? 'callback' : mergeAnonymousCart;

      // snapshot the anonymous cart before its token is replaced
      let anonymous: LineItem[] = [];
      let snapshotError: CommerceError | null = null;
      if (mergeAnonymousCart !== 'none') {
        const current = sessionManager.peek();
        if (current?.userType !== 'registered') {
          try {
            const session = await sessionManager.ensureSession(requestOptions);
            if (session.userType === 'anonymous') anonymous = await readLineItems(requestOptions);
          } catch (error) {
            if (requestOptions.signal?.aborted) throw error;
            snapshotError = new CommerceError('The anonymous cart could not be read.', {
              source: 'sdk',
              code: 'cart-merge-snapshot-failed',
              status: error instanceof CommerceError ? error.status : undefined,
            });
          }
        }
      }

      await sessionManager.login(
        { username: credentials.username, password: credentials.password },
        requestOptions
      );

      let cartMerge: CartMergeResult;
      if (snapshotError) {
        cartMerge = emptyMergeResult(strategyName, 'failed', snapshotError);
      } else if (mergeAnonymousCart === 'none' || anonymous.length === 0) {
        cartMerge = emptyMergeResult(strategyName, 'skipped');
      } else {
        let registered: LineItem[] | null = null;
        let readError: unknown;
        try {
          registered = await readLineItems(requestOptions);
        } catch (error) {
          readError = error;
        }
        cartMerge = registered
          ? await applyCartMerge({
              strategy: mergeAnonymousCart,
              anonymous,
              registered,
              cart,
              options: requestOptions,
            })
          : emptyMergeResult(
              strategyName,
              'failed',
              new CommerceError('The registered cart could not be read.', {
                source: 'sdk',
                code: 'cart-merge-snapshot-failed',
                status: readError instanceof CommerceError ? readError.status : undefined,
              })
            );
      }

      return { authenticated: true, userType: 'registered', cartMerge };
    },

    logout: async (options) => {
      await sessionManager.reset(options, 'logout');
    },

    register: async (registration, options) => {
      validateRegistration(registration);

      const before = await sessionManager.ensureSession(options);
      if (before.userType !== 'anonymous') {
        throw inputError('The current shopper is already registered.', 'already-registered');
      }

      let anonymousOrderId: string | null = null;
      let anonymousKnown = true;
      try {
        anonymousOrderId = (await cart.get(options)).ID ?? null;
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        anonymousKnown = false;
      }

      await sessionManager.register(registration, options);

      let user: MeUser | null = null;
      try {
        user = await me.get(options);
      } catch {
        user = null;
      }

      const result: RegisterResult['cart'] = {
        status: 'unknown',
        anonymousOrderId,
        orderId: null,
        lineItemCount: null,
        error: null,
      };
      try {
        const order = await cart.get(options);
        result.orderId = order.ID ?? null;
        result.lineItemCount = order.ID ? (await cart.listLineItems(undefined, options)).Items.length : 0;
        if (!anonymousKnown) {
          result.status = 'unknown';
        } else if (!anonymousOrderId) {
          result.status = 'no-anonymous-cart';
        } else {
          result.status = order.ID === anonymousOrderId ? 'reassigned' : 'not-reassigned';
        }
      } catch (error) {
        result.status = 'unknown';
        result.error =
          error instanceof CommerceError
            ? error
            : new CommerceError('The registered cart could not be verified.', { source: 'sdk' });
      }

      return { user, cart: result };
    },

    retrieveUsername: async (input, options) => {
      const email = requireString(input?.email, 'Email');
      const query = new URLSearchParams({ email }).toString();
      await request<void>(`/v1/username/retrieve?${query}`, { ...options, method: 'POST' });
    },

    requestPasswordReset: async (input, options) => {
      const username = input?.username?.trim() ? input.username : undefined;
      const email = input?.email?.trim() ? input.email : undefined;
      if (!username && !email) throw inputError('Username or email is required.');
      const url = normalizeResetUrl(input?.url);
      await request<void>(
        '/v1/password/reset',
        jsonInit(
          'POST',
          {
            URL: url,
            ...(username ? { Username: username } : {}),
            ...(email ? { Email: email } : {}),
          },
          options
        )
      );
    },

    resetPassword: async (input, options) => {
      if (!input || typeof input !== 'object') throw inputError('Reset details are required.');
      const newPassword = requireString(input.newPassword, 'New password');

      if ('resetToken' in input) {
        const token = requireString(input.resetToken, 'Reset token');
        await requestWithToken<void>(
          '/v1/me/password',
          jsonInit('POST', { NewPassword: newPassword }, options),
          token
        );
        return;
      }

      const code = requireString(input.verificationCode, 'Verification code');
      const username = requireString(input.username, 'Username');
      await request<void>(
        `/v1/password/reset/${encodeURIComponent(code)}`,
        jsonInit('PUT', { Username: username, Password: newPassword }, options)
      );
    },
  };
}
