# Sitecore Content SDK Commerce

This module is provided as a part of Sitecore Content SDK. It contains APIs for SitecoreAI sites with OrderCloud enabled: shopper token retrieval through the Sitecore Edge commerce proxy, client-side token storage, session management, and an `OrderCloudService` for OrderCloud buyer APIs.

[Documentation](https://doc.sitecore.com/xmc/en/developers/content-sdk/index.html)

## Shopper sessions

Tokens come from a **token client** and are kept in a **token store**. A `ShopperSessionManager` owns the lifecycle:

- Anonymous shoppers get a `client_credentials` token. OrderCloud does not issue refresh tokens for anonymous shoppers, so the anonymous identity (and its cart) lasts as long as the buyer API client's `AnonymousTokenDuration`. When it expires, a new anonymous identity is created and a `replaced` session event is emitted.
- Registered sessions are refreshed with their refresh token.
- Concurrent requests share one token request; a request rejected with HTTP 401 is retried once with a renewed session.
- Network and server errors are surfaced and never silently replace the current identity.

```ts
import { OrderCloudService } from '@sitecore-content-sdk/commerce';

// Server or browser; defaults to an Edge token client with an in-memory token store
const service = new OrderCloudService({ contextId: 'SITECORE_EDGE_CONTEXT_ID' });

const me = await service.me.get(); // GET /v1/me (anonymous or registered)
const product = await service.products.get('product-id'); // GET /v1/me/products/{id}
```

## Products

`service.products` returns OrderCloud's own (PascalCase) shapes, with prices and visibility for the current shopper:

```ts
const page = await service.products.list({ search: 'shoe', filters: { 'xp.Brand': 'Acme' } });
const specs = await service.products.listSpecs('product-id'); // follows pages (max 20 by default)
const variants = await service.products.listVariants('product-id', { filters: { Active: true } });
```

`isProductNotFoundError(error)` is true only for an OrderCloud 404, not for a commerce proxy 404 (endpoint not enabled).

Pure helpers implement OrderCloud spec and variant rules and work anywhere (server, browser, tests): `getInitialSelections`, `resolveVariant`, `getOptionAvailability`, `validateSelections` (returns issue codes such as `required` or `variant-unavailable` for the app to localize) and `toLineItemSpecs`. `estimateUnitPrice` gives a display estimate only; OrderCloud computes the authoritative price.

In React, use `ProductProvider` with `useProduct`, `useProductOptions` and `useProductSelection` from `@sitecore-content-sdk/react/commerce` (or `@sitecore-content-sdk/nextjs/commerce`) for a single product, `useProducts(params)` for a page of products, and `useInfiniteProducts(params)` for infinite scroll. Pass `timeout` to `CommerceProvider` to bound every commerce request.

## Cart and orders

`service.cart` wraps the shopper cart, line items and submit operation. Add-to-cart uses a
client-generated line-item ID so an ambiguous retry can be resolved without creating duplicates:

```ts
const result = await service.cart.addLineItem({
  ProductID: product.ID,
  Quantity: 1,
  Specs: [],
});

const cart = await service.cart.get();
const order = await service.orders.get(submittedOrderId);
```

The cart API never deletes a cart to recover from a 409. It reads back the line item, retries when a
concurrent first add created the cart, or renews only a spent anonymous session. `validateQuantity`
returns localization-safe issue codes for product minimums, restricted quantities and multipliers.

In React, `useCart()` shares one cart and serializes mutations across consumers. `useAddToCart()` layers
product selection and quantity validation over the shared cart. Cart mutations reject in editing,
preview and Design Library modes.

Server routes can use `@sitecore-content-sdk/nextjs/commerce/server`:

```ts
import {
  createShopperService,
  createShopperTokenVerifier,
  readBearerToken,
} from '@sitecore-content-sdk/nextjs/commerce/server';

const token = readBearerToken(request);
const service = createShopperService({
  contextId: serverContextId,
  accessToken: token!,
});
```

The server shopper service never refreshes or replaces the supplied token. Use the token verifier
with keys from the configured commerce proxy and an allowlist of buyer client IDs before trusting
claims for business decisions.

## Shopper accounts

`service.shopper` adds the registered-shopper lifecycle. In React, the same actions are on
`useShopper()` together with per-action `loading`/`error` state in `actions`:

```ts
const result = await service.shopper.login({ username, password }, { mergeAnonymousCart: 'none' });
await service.shopper.logout();
const registration = await service.shopper.register({ username, password, firstName, lastName, email, xp: {} });
await service.shopper.retrieveUsername({ email });
await service.shopper.requestPasswordReset({ email, url: 'https://shop.example.com/account/reset' });
await service.shopper.resetPassword({ verificationCode, username, newPassword });
await service.shopper.resetPassword({ resetToken, newPassword }); // POST /v1/me/password
```

```tsx
const { isRegistered, login, logout, register, requestPasswordReset, actions } = useShopper();

<button disabled={actions.login.isLoading} onClick={() => login({ username, password })}>Sign in</button>;
{actions.login.error && <p>{actions.login.error.message}</p>}
```

| Operation | OrderCloud endpoint |
| --- | --- |
| `login` | `POST /oauth/token` (`password` grant) |
| `logout` | clears tokens, then `POST /oauth/token` (`client_credentials`) |
| `register` | `PUT /v1/me/register?anonUserToken={anonymous access token}`, then the `password` grant |
| `retrieveUsername` | `POST /v1/username/retrieve` |
| `requestPasswordReset` | `POST /v1/password/reset` |
| `resetPassword` | `PUT /v1/password/reset/{verificationCode}` or `POST /v1/me/password` |

All of these endpoints must be allowed by the commerce proxy for the context ID.

### Sessions and modes

- **Route-handler mode** (Next.js default): `login` and `register` post to the token endpoint
  (`createCommerceTokenRouteHandler`), which performs the grant or registration server-side, keeps
  the refresh token in an httpOnly cookie and returns only the access token. Registration reads the
  anonymous session from the request cookies; the browser never sends it. `logout` calls `DELETE` on
  the endpoint before minting a new anonymous session. Rejected credentials return `401`
  (`invalid_grant`) without upstream details; registration validation errors are returned as
  OrderCloud `Errors` without `Data`; cross-site requests are rejected.
- **Browser mode**: `EdgeTokenClient` performs the grants directly. The refresh token is kept in
  memory, or in a JS-readable cookie only when explicitly configured.
- Login, registration and logout emit the usual session events (`replaced`/`acquired`) with
  `cause: 'login' | 'register' | 'logout'`. Shopper and cart state reload once the operation
  (including any cart merge) completes; these explicit changes are never reported as a lost cart.
- A rejected login leaves the current session untouched. When a new identity replaces an old one,
  the old identity's refresh token is removed.
- Account operations reject with `code: 'editing-mode'` in editing, preview and Design Library modes.

### Cart merge on login

Login **never merges carts by default** (`mergeAnonymousCart: 'none'`). Choose a strategy explicitly:

| Strategy | Behavior |
| --- | --- |
| `none` (default) | No cart changes. |
| `merge` | Adds the anonymous lines to the registered cart. |
| `preserve-registered` | Keeps the registered cart unchanged; the anonymous cart is abandoned. |
| `preserve-anonymous` | Makes the registered cart contain exactly the anonymous lines. |
| callback | Application-specific selection (see below). |

Policies shared by every strategy:

- **Duplicates**: lines with the same product and the same specs (order-insensitive), or the same
  product and variant when no specs are given, are one line. Their quantities are **summed**.
  Existing duplicate registered lines are consolidated into the first one.
- **Variants and specs**: OrderCloud resolves variants from specs; `variantId` is used only to detect
  duplicates when specs are missing.
- **xp**: applied only to newly added lines; existing registered lines keep their xp.
- **Quantities** must be positive integers. Product rules (minimum, maximum, restricted quantities,
  multipliers) and availability are enforced by OrderCloud when lines are added; rejected lines are
  reported in `failures` and the rest of the merge continues.
- **Anonymous cart**: read before authentication and never modified. It is abandoned with the
  anonymous token after transfer.
- When the anonymous cart has no lines, no strategy changes anything (`status: 'skipped'`).
- Changes are applied as additions, then quantity updates, then removals, so a failure leaves extra
  lines rather than lost lines.

A callback receives deep-frozen snapshots and returns the complete list of lines to keep. It can be
synchronous or asynchronous and may return snapshot line items or `LineItemMergeSelection` objects
(`{ productId, quantity, variantId?, specs?, xp? }`):

```ts
await login(credentials, {
  mergeAnonymousCart: async ({ anonymous, registered }) => [
    ...registered,
    ...anonymous.filter((item) => item.ProductID === 'guest-only-offer'),
  ],
});
```

The result is validated before any cart change. A thrown callback (`cart-merge-callback-failed`) or
an invalid result (`invalid-merge-selection`) leaves both carts untouched.

`login()` throws only when authentication fails. Cart reconciliation is reported separately in
`result.cartMerge`: `status` is `skipped`, `success`, `partial` or `failed`; `added`, `updated` and
`removed` count applied changes; `failures` lists each failed operation with a `CommerceError`; and
`error` carries `cart-merge-snapshot-failed`, `cart-merge-callback-failed`,
`invalid-merge-selection`, `cart-merge-partial` or `cart-merge-failed`. OrderCloud cart operations
are not transactional, so check for `partial` and refetch the cart if needed.

### Registration

`register()` requires an anonymous session (it throws `already-registered` otherwise), validates the
details, calls `PUT /v1/me/register` with the anonymous token as `anonUserToken`, signs the new user
in, and reports what happened to the cart:

- `result.cart.status`: `reassigned` (OrderCloud moved the anonymous cart to the new account),
  `no-anonymous-cart`, `not-reassigned` (for example the anonymous cart was submitted or expired), or
  `unknown` (verification failed; registration still succeeded).
- Registration is the supported way to carry an anonymous cart into a new account. It does not run
  the login merge strategies.
- Custom user fields go in `xp`.

### Username recovery and password reset

The SDK never sends an OrderCloud client ID to `retrieveUsername`, `requestPasswordReset` or
`resetPassword`. The commerce proxy adds the correct `ClientID` from the Sitecore context.

- Delivery uses OrderCloud **Message Senders**: `ForgottenPassword` for reset codes and
  `NewUserInvitation` for self-registration. For development, configure the **Default Sender** (a
  delivery config with a Mailchimp target and a null API key, assigned to the message types). Use a
  custom sender in production. The SDK passes identifiers and URLs; it never sends email.
- **Reset URL**: `requestPasswordReset({ url })` requires an absolute `http(s)` URL without
  credentials. `useShopper()` resolves a relative URL against `window.location.origin`. Build the URL
  from application configuration, not from user input. Your reset page reads the verification code
  from the message and calls `resetPassword({ verificationCode, username, newPassword })`.
- `resetPassword({ resetToken, newPassword })` uses a token carrying the `PasswordReset` role (for
  example `PasswordRenewalAccessToken` from a custom Message Sender payload). The token is used once
  and never stored.
- `retrieveUsername` gets the same response whether or not the email exists.

### Security

- Passwords, verification codes and tokens are never logged, stored in provider or hook state, or
  returned in results. Refresh tokens never reach `localStorage`/`sessionStorage` or, in
  route-handler mode, browser JavaScript.
- Account errors are `CommerceError`s. Upstream credential details are not surfaced; OrderCloud
  validation errors (code and message) are.
- The route handler enforces same-origin requests and a JSON content type.

### Migrating existing account flows

If your application calls OrderCloud account endpoints directly:

1. Replace `password` grant calls with `login()` and drop any custom token storage; the provider's
   token store and route handler now own sessions.
2. Replace `PUT /me/register` calls with `register()`. It passes `anonUserToken` and reports cart
   reassignment.
3. Replace custom cart transfer on login with an explicit `mergeAnonymousCart` strategy or callback,
   and handle `cartMerge.status`.
4. Replace logout code that only deletes cookies with `logout()`, which also clears the httpOnly
   refresh cookie.
5. Replace direct forgotten-credential calls with `retrieveUsername()`, `requestPasswordReset()` and
   `resetPassword()`.

## Storage patterns

| Pattern | Token client | Refresh token | Use when |
| --- | --- | --- | --- |
| Server-managed (recommended) | `RouteHandlerTokenClient` | httpOnly cookie set by a server endpoint | Next.js (`createCommerceTokenRouteHandler`) |
| Browser, memory | `EdgeTokenClient` + `createBrowserCookieTokenStore({ refreshTokenStorage: 'memory' })` | Memory only | SPA without a backend |
| Browser, cookie | `EdgeTokenClient` + `createBrowserCookieTokenStore({ refreshTokenStorage: 'cookie' })` | JS-readable cookie (exposed to XSS) | Explicit opt-in only |
| In-memory | `EdgeTokenClient` + `createMemoryTokenStore()` | Memory | Server code, editing/preview, tests |

Tokens are never stored in `localStorage` or `sessionStorage`. The access-token session cookie (`sc_oc_s`) is readable by the browser and expires with the token; the refresh token cookie (`sc_oc_rt`) is only written for registered sessions. A non-secret `sc_oc_seen` marker stores only the last shopper type so a later visit can distinguish an expired/lost cart from a first visit. Explicit token-store clears remove the marker.

## Buyer API client provisioning

OrderCloud token lifetimes are configured on the buyer API client, in minutes. Recommended values:

| Setting | Recommended |
| --- | --- |
| `AnonymousTokenDuration` | 86400 (60 days) |
| `AccessTokenDuration` | 600 (10 hours) |
| `RefreshTokenDuration` | 43200 (30 days), matching the default `refreshTokenMaxAge` cookie option |
