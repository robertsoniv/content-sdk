import { useCallback, useEffect, useMemo } from 'react';
import {
  CommerceError,
  LoginOptions,
  LoginResult,
  MeUser,
  PasswordResetRequestInput,
  RegisterResult,
  ResetPasswordInput,
  RetrieveUsernameInput,
  ShopperCredentials,
  ShopperRegistration,
  ShopperUserType,
} from '@sitecore-content-sdk/commerce';
import { useCommerce, useCommerceInternal } from './CommerceProvider';

/**
 * Options for {@link useShopper}.
 * @public
 */
export interface UseShopperOptions {
  /**
   * Whether the hook should load the current shopper.
   * @default true
   */
  enabled?: boolean;
}

/**
 * Shopper account action exposed by {@link useShopper}.
 * @public
 */
export type ShopperAccountAction =
  | 'login'
  | 'logout'
  | 'register'
  | 'retrieveUsername'
  | 'requestPasswordReset'
  | 'resetPassword';

/**
 * State of one shopper account action. Never contains passwords or tokens.
 * @public
 */
export interface ShopperAccountActionState {
  status: 'idle' | 'loading' | 'success' | 'error';
  isLoading: boolean;
  error: CommerceError | null;
}

/**
 * State of every shopper account action, shared by all `useShopper` consumers under a
 * `CommerceProvider`.
 * @public
 */
export type ShopperAccountActionsState = Record<ShopperAccountAction, ShopperAccountActionState>;

/**
 * State returned by {@link useShopper}.
 * @public
 */
export interface UseShopperState {
  /**
   * Current shopper from `GET /v1/me`, for anonymous and registered shoppers.
   */
  user: MeUser | null;
  /**
   * Shopper type, available as soon as a session exists (before `user` loads).
   */
  userType: ShopperUserType | null;
  isAnonymous: boolean;
  isRegistered: boolean;
  status: 'idle' | 'loading' | 'success' | 'error';
  isLoading: boolean;
  isSuccess: boolean;
  isError: boolean;
  error: CommerceError | null;
  /**
   * Loading and error state per account action.
   */
  actions: ShopperAccountActionsState;
  /**
   * Reloads the current shopper.
   */
  refetch(): Promise<void>;
  /**
   * Signs a registered shopper in. Carts are not merged unless `mergeAnonymousCart` selects a
   * strategy. Shopper and cart state reload after the identity change.
   */
  login(credentials: ShopperCredentials, options?: LoginOptions): Promise<LoginResult>;
  /**
   * Signs the shopper out and starts a new anonymous session.
   */
  logout(): Promise<void>;
  /**
   * Registers the current anonymous shopper and signs them in. OrderCloud reassigns the anonymous
   * cart; the outcome is reported in the result.
   */
  register(registration: ShopperRegistration): Promise<RegisterResult>;
  /**
   * Emails the usernames associated with an email address.
   */
  retrieveUsername(input: RetrieveUsernameInput): Promise<void>;
  /**
   * Starts a password reset; OrderCloud sends the verification code through its Message Sender.
   * In the browser, a relative `url` is resolved against the current origin.
   */
  requestPasswordReset(input: PasswordResetRequestInput): Promise<void>;
  /**
   * Completes a password reset with a verification code or a password reset token.
   */
  resetPassword(input: ResetPasswordInput): Promise<void>;
}

/**
 * Returns the current shopper and shopper account actions. Obtains a session if needed, then loads
 * `GET /v1/me`. The result is shared by every consumer under the same `CommerceProvider` (one
 * request per shopper identity), and reloaded only when the identity changes, never on a plain token
 * refresh. Account actions reject in editing, preview and Design Library modes.
 * @param {UseShopperOptions} [options] hook options
 * @returns {UseShopperState} shopper state
 * @public
 */
export function useShopper(options: UseShopperOptions = {}): UseShopperState {
  const { enabled = true } = options;
  const { userType } = useCommerce();
  const {
    sessionVersion,
    shopper,
    loadShopper,
    account,
    login,
    logout,
    register,
    retrieveUsername,
    requestPasswordReset,
    resetPassword,
  } = useCommerceInternal();

  useEffect(() => {
    if (enabled) loadShopper();
  }, [enabled, sessionVersion, loadShopper]);

  const refetch = useCallback(() => loadShopper(true), [loadShopper]);

  return useMemo(
    (): UseShopperState => ({
      user: shopper.user,
      userType,
      isAnonymous: userType === 'anonymous',
      isRegistered: userType === 'registered',
      status: shopper.status,
      isLoading: shopper.status === 'loading',
      isSuccess: shopper.status === 'success',
      isError: shopper.status === 'error',
      error: shopper.error,
      refetch,
      actions: account,
      login,
      logout,
      register,
      retrieveUsername,
      requestPasswordReset,
      resetPassword,
    }),
    [
      shopper,
      userType,
      refetch,
      account,
      login,
      logout,
      register,
      retrieveUsername,
      requestPasswordReset,
      resetPassword,
    ]
  );
}
