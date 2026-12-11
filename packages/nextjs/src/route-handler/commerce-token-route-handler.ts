import { NextRequest, NextResponse } from 'next/server';
import {
  CommerceCookieOptions,
  CommerceError,
  CommerceTokenEndpointResponse,
  EdgeTokenClient,
  ShopperCredentials,
  ShopperRegistration,
  ShopperSession,
  ShopperSessionManager,
} from '@sitecore-content-sdk/commerce';
import { resolveTokenKey } from '@sitecore-content-sdk/commerce/internal';
import debug from '../debug';
import {
  createNextCookieAdapter,
  createNextCookieTokenStore,
} from '../commerce/next-cookie-token-store';

/**
 * Options for {@link createCommerceTokenRouteHandler}.
 * @public
 */
export interface CommerceTokenRouteHandlerOptions {
  /**
   * Sitecore context ID (server-side), e.g. `scConfig.api.edge.contextId`.
   */
  contextId: string;
  /**
   * Edge URL, e.g. `scConfig.api.edge.edgeUrl`.
   */
  edgeUrl?: string;
  /**
   * OrderCloud roles to request.
   * @default ['Shopper']
   */
  scope?: string[];
  /**
   * Upstream request timeout in milliseconds.
   */
  timeout?: number;
  /**
   * Cookie options. Should match the options passed to `CommerceProvider`.
   */
  cookies?: CommerceCookieOptions;
}

const NO_STORE = { 'Cache-Control': 'no-store' };

const jsonResponse = (body: unknown, status: number) =>
  new NextResponse(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...NO_STORE },
  });

/**
 * Rejects cross-site callers: Sec-Fetch-Site must be same-origin/none when present, otherwise the
 * Origin must match the request host.
 * @param {NextRequest} req request
 * @returns {boolean} true when the request comes from the same origin
 */
const isSameOrigin = (req: NextRequest): boolean => {
  const fetchSite = req.headers.get('sec-fetch-site');
  if (fetchSite) return fetchSite === 'same-origin' || fetchSite === 'none';

  const origin = req.headers.get('origin');
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
};

type TokenRequest =
  | { action: 'session'; forceRefresh: boolean }
  | { action: 'login'; credentials: ShopperCredentials }
  | { action: 'register'; registration: ShopperRegistration };

const MAX_FIELD_LENGTH = 1000;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isRequiredString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_FIELD_LENGTH;

const readRegistration = (value: unknown): ShopperRegistration | null => {
  if (!isPlainObject(value)) return null;
  const { username, password, firstName, lastName, email, phone, xp } = value;
  if (
    !isRequiredString(username) ||
    !isRequiredString(password) ||
    !isRequiredString(firstName) ||
    !isRequiredString(lastName) ||
    !isRequiredString(email) ||
    (phone !== undefined && (typeof phone !== 'string' || phone.length > MAX_FIELD_LENGTH)) ||
    (xp !== undefined && !isPlainObject(xp))
  ) {
    return null;
  }
  return {
    username,
    password,
    firstName,
    lastName,
    email,
    ...(phone ? { phone } : {}),
    ...(xp ? { xp } : {}),
  };
};

const readTokenRequest = async (req: NextRequest): Promise<TokenRequest | null> => {
  const text = await req.text();
  if (!text) return { action: 'session', forceRefresh: false };

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(body)) return null;

  switch (body.action) {
    case undefined:
      if (body.forceRefresh !== undefined && typeof body.forceRefresh !== 'boolean') return null;
      return { action: 'session', forceRefresh: body.forceRefresh === true };
    case 'login':
      if (!isRequiredString(body.username) || !isRequiredString(body.password)) return null;
      return { action: 'login', credentials: { username: body.username, password: body.password } };
    case 'register': {
      const registration = readRegistration(body.registration);
      return registration ? { action: 'register', registration } : null;
    }
    default:
      return null;
  }
};

/**
 * Maps an upstream account failure to a response that never echoes credentials, tokens or
 * upstream messages beyond OrderCloud validation errors.
 * @param {unknown} error upstream error
 * @param {'login' | 'register'} action account action
 * @returns {NextResponse | null} response, or null when the error is not an account failure
 */
const accountErrorResponse = (error: unknown, action: 'login' | 'register'): NextResponse | null => {
  if (!(error instanceof CommerceError)) return null;
  if (error.code === 'anonymous-session-required') {
    return jsonResponse(
      { error: 'anonymous_session_required', error_description: 'An anonymous session is required.' },
      409
    );
  }
  if (error.source !== 'ordercloud' || error.status === undefined) return null;
  if (error.status === 401 || (action === 'login' && error.status === 400)) {
    return jsonResponse(
      { error: 'invalid_grant', error_description: 'Invalid username or password.' },
      401
    );
  }
  if (action === 'register' && error.status >= 400 && error.status < 500 && error.errors?.length) {
    // OrderCloud validation errors (e.g. duplicate username, password policy); `Data` is dropped
    return jsonResponse(
      { Errors: error.errors.map(({ ErrorCode, Message }) => ({ ErrorCode, Message })) },
      error.status
    );
  }
  return null;
};

const toEndpointResponse = (session: ShopperSession): CommerceTokenEndpointResponse => ({
  accessToken: session.accessToken,
  expiresAt: session.expiresAt,
  userType: session.userType,
});

/**
 * Creates the commerce token route handler (e.g. `app/api/commerce/token/route.ts`) used by
 * `CommerceProvider` in route-handler mode. The handler obtains shopper tokens from the Edge
 * commerce proxy server-side, keeps the refresh token in an httpOnly cookie, sets the JS-readable
 * session cookie, and never returns the refresh token to the browser.
 *
 * - `POST` (JSON body `{ forceRefresh?: boolean }`): returns the current session, refreshes a
 *   registered session, or mints a new anonymous session. The caller cannot choose the grant.
 * - `POST` (JSON body `{ action: 'login', username, password }`): signs a shopper in with the
 *   `password` grant. Rejected credentials return 401 `invalid_grant` without upstream details.
 * - `POST` (JSON body `{ action: 'register', registration }`): registers the anonymous shopper held
 *   in the request cookies (`PUT /v1/me/register`) and signs them in. Returns 409 when the shopper is
 *   already registered and OrderCloud validation errors (without `Data`) on 4xx.
 * - `DELETE`: clears the commerce cookies.
 *
 * Passwords and tokens are never logged or returned.
 * @param {CommerceTokenRouteHandlerOptions} options handler options
 * @returns The route handler object with POST and DELETE methods.
 * @public
 */
export const createCommerceTokenRouteHandler = (options: CommerceTokenRouteHandlerOptions) => {
  const POST = async (req: NextRequest) => {
    if (!isSameOrigin(req)) {
      return jsonResponse({ error: 'Forbidden' }, 403);
    }
    if (!(req.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
      return jsonResponse({ error: 'Unsupported Media Type' }, 415);
    }
    if (!options?.contextId) {
      debug.commerce('commerce token route handler: contextId is not configured');
      return jsonResponse({ error: 'Commerce is not configured.' }, 500);
    }

    const tokenRequest = await readTokenRequest(req);
    if (tokenRequest === null) {
      return jsonResponse({ error: 'Bad Request' }, 400);
    }

    const cookies = createNextCookieAdapter(req);
    const tokenStore = createNextCookieTokenStore(cookies, options.cookies);
    const manager = new ShopperSessionManager({
      tokenStore,
      tokenClient: new EdgeTokenClient({
        contextId: options.contextId,
        edgeUrl: options.edgeUrl,
        scope: options.scope,
        timeout: options.timeout,
      }),
    });

    try {
      let session: ShopperSession;
      if (tokenRequest.action === 'login') {
        session = await manager.login(tokenRequest.credentials);
      } else if (tokenRequest.action === 'register') {
        const current = await manager.ensureSession();
        if (current.userType !== 'anonymous') {
          const conflict = jsonResponse(
            {
              error: 'already_registered',
              error_description: 'The current shopper is already registered.',
            },
            409
          );
          cookies.applyTo(conflict);
          return conflict;
        }
        session = await manager.register(tokenRequest.registration);
      } else if (tokenRequest.forceRefresh) {
        const current = await tokenStore.get(resolveTokenKey());
        session = await manager.invalidate(current?.accessToken || undefined);
      } else {
        session = await manager.ensureSession();
      }

      const response = jsonResponse(toEndpointResponse(session), 200);
      cookies.applyTo(response);
      return response;
    } catch (error) {
      // existing cookies are left intact; upstream error details are never echoed
      debug.commerce(
        'commerce token route handler %s failed: %s',
        tokenRequest.action,
        error instanceof CommerceError ? `${error.source} ${error.status ?? ''}` : 'unexpected error'
      );
      if (tokenRequest.action !== 'session') {
        const accountResponse = accountErrorResponse(error, tokenRequest.action);
        if (accountResponse) return accountResponse;
      }
      return jsonResponse({ error: 'Commerce token request failed.' }, 502);
    }
  };

  const DELETE = async (req: NextRequest) => {
    if (!isSameOrigin(req)) {
      return jsonResponse({ error: 'Forbidden' }, 403);
    }

    const cookies = createNextCookieAdapter(req);
    await createNextCookieTokenStore(cookies, options?.cookies).clear(resolveTokenKey());

    const response = new NextResponse(null, { status: 204, headers: NO_STORE });
    cookies.applyTo(response);
    return response;
  };

  return { POST, DELETE };
};
