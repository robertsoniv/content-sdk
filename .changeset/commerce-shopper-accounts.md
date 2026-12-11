---
'@sitecore-content-sdk/commerce': minor
'@sitecore-content-sdk/react': minor
'@sitecore-content-sdk/nextjs': minor
---

Add registered shopper account services and hook actions for OrderCloud commerce.

- `@sitecore-content-sdk/commerce`: `service.shopper` with `login()`, `logout()`, `register()` (`PUT /v1/me/register` with `anonUserToken`, followed by a `password` grant, with the anonymous cart reassignment verified and reported), `retrieveUsername()`, `requestPasswordReset()` (`POST /v1/password/reset`, delivered through the OrderCloud `ForgottenPassword` Message Sender) and `resetPassword()` (verification code or `PasswordReset` token). Login never merges carts by default (`mergeAnonymousCart: 'none'`). The `merge`, `preserve-registered` and `preserve-anonymous` strategies, and sync or async callbacks over frozen cart snapshots, are opt-in. Selections are validated before any cart change, and results report `skipped`/`success`/`partial`/`failed` with typed `CommerceError`s. Token clients gain optional `login()`/`register()`, and session events gain `cause: 'login' | 'register' | 'logout'`. The commerce proxy adds the OrderCloud `ClientID` to forgotten-credential requests from the Sitecore context.
- `@sitecore-content-sdk/react/commerce`: `useShopper()` exposes `login`, `logout`, `register`, `retrieveUsername`, `requestPasswordReset` and `resetPassword`, plus per-action state in `actions`. Shopper and cart state reload once after an identity change, including after any cart merge. Explicit account changes are not reported as a lost cart, and account actions reject in editing, preview and Design Library modes.
- `@sitecore-content-sdk/nextjs`: `createCommerceTokenRouteHandler` accepts `{ action: 'login' }` and `{ action: 'register' }` requests. It performs them server-side, keeps refresh tokens in httpOnly cookies, reads the anonymous token from cookies, returns `401 invalid_grant` for rejected credentials and passes through only sanitized OrderCloud validation errors.
