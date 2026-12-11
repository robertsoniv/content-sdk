import { expect } from 'chai';
import nock from 'nock';
import sinon from 'sinon';
import { OrderCloudService } from '../ordercloud-service';
import { SessionChangeEvent, ShopperSessionManager } from '../session/shopper-session-manager';
import { createMemoryTokenStore } from '../token-store/memory-token-store';
import { CommerceTokenClient } from '../token/token-client';
import { CommerceError } from '../errors';
import { ShopperSession } from '../models';

const EDGE = 'https://edge.test';
const CONTEXT_ID = 'ctx-123';
const API = '/oc/storefront/v1';

const ANON_TOKEN = 'anon-at';

const session = (accessToken: string, userType: ShopperSession['userType']) => ({
  session: { accessToken, expiresAt: Date.now() + 600_000, userType },
  persisted: false,
});

const registration = {
  username: 'jane',
  password: 'S3cret!pass',
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jane@example.com',
};

const createService = (options: { withAccountOps?: boolean } = {}) => {
  const { withAccountOps = true } = options;
  const tokenClient = {
    getAnonymousToken: sinon.stub().callsFake(async () => session(ANON_TOKEN, 'anonymous')),
    refresh: sinon.stub().rejects(new Error('unused')),
    ...(withAccountOps
      ? {
          login: sinon.stub().callsFake(async () => session('reg-at', 'registered')),
          register: sinon.stub().callsFake(async () => session('reg-at', 'registered')),
        }
      : {}),
  };
  const sessionManager = new ShopperSessionManager({
    tokenClient: tokenClient as CommerceTokenClient,
    tokenStore: createMemoryTokenStore(),
  });
  const events: SessionChangeEvent[] = [];
  sessionManager.subscribe((event) => events.push(event));
  const service = new OrderCloudService({
    contextId: CONTEXT_ID,
    edgeUrl: EDGE,
    sessionManager,
  });
  return { service, sessionManager, tokenClient, events };
};

const cartFor = (token: string, orderId: string | null, items: unknown[]) => {
  const scope = nock(EDGE).get(`${API}/cart`).matchHeader('authorization', `Bearer ${token}`).reply(200, {
    ID: orderId,
  });
  if (orderId) {
    scope
      .get(`${API}/cart/lineitems`)
      .query(true)
      .matchHeader('authorization', `Bearer ${token}`)
      .reply(200, {
        Items: items,
        Meta: { Page: 1, PageSize: 100, TotalPages: 1, TotalCount: items.length },
      });
  }
  return scope;
};

describe('service.shopper', () => {
  afterEach(() => nock.cleanAll());

  describe('login', () => {
    it('authenticates without touching carts by default', async () => {
      const { service, tokenClient, events } = createService();
      await service.auth.getSession();

      const result = await service.shopper.login({ username: 'jane', password: 'pw' });

      expect(result).to.deep.equal({
        authenticated: true,
        userType: 'registered',
        cartMerge: {
          strategy: 'none',
          status: 'skipped',
          added: 0,
          updated: 0,
          removed: 0,
          failures: [],
          error: null,
        },
      });
      expect(tokenClient.login!.firstCall.args[0]).to.deep.equal({ username: 'jane', password: 'pw' });
      expect(JSON.stringify(result)).not.to.include('reg-at');
      expect(events.at(-1)).to.deep.include({
        reason: 'replaced',
        previousUserType: 'anonymous',
        cause: 'login',
      });
      expect((await service.auth.getSession()).userType).to.equal('registered');
      expect(nock.pendingMocks()).to.deep.equal([]);
    });

    it('keeps the anonymous session when credentials are rejected', async () => {
      const { service, tokenClient, events } = createService();
      const before = await service.auth.getSession();
      tokenClient.login!.rejects(
        new CommerceError('Invalid credentials', { source: 'ordercloud', status: 400, code: 'invalid_grant' })
      );

      const error = await service.shopper.login({ username: 'jane', password: 'bad' }).catch((e) => e);

      expect(error).to.include({ code: 'invalid_grant' });
      expect(await service.auth.getSession()).to.deep.equal(before);
      expect(events.some((event) => event.cause === 'login')).to.equal(false);
    });

    it('validates input and merge options before any request', async () => {
      const { service, tokenClient } = createService();
      const missing = await service.shopper.login({ username: '', password: 'pw' }).catch((e) => e);
      expect(missing).to.include({ code: 'invalid-input' });
      const strategy = await service.shopper
        .login({ username: 'u', password: 'p' }, { mergeAnonymousCart: 'everything' as never })
        .catch((e) => e);
      expect(strategy).to.include({ code: 'invalid-input' });
      expect(tokenClient.login!.called).to.equal(false);
    });

    it('rejects when the token client cannot log in', async () => {
      const { service } = createService({ withAccountOps: false });
      const error = await service.shopper.login({ username: 'u', password: 'p' }).catch((e) => e);
      expect(error).to.include({ code: 'unsupported-operation' });
    });

    it('snapshots the anonymous cart before authenticating and merges after', async () => {
      const { service, tokenClient } = createService();
      await service.auth.getSession();
      cartFor(ANON_TOKEN, 'anon-order', [{ ID: 'a1', ProductID: 'guest', Quantity: 2 }]);
      const registeredCart = cartFor('reg-at', 'reg-order', [
        { ID: 'r1', ProductID: 'member', Quantity: 1 },
      ]);
      let added: Record<string, unknown> | undefined;
      nock(EDGE)
        .post(`${API}/cart/lineitems`, (body) => {
          added = body;
          return true;
        })
        .matchHeader('authorization', 'Bearer reg-at')
        .reply(201, (_uri, body) => body);

      const result = await service.shopper.login(
        { username: 'jane', password: 'pw' },
        { mergeAnonymousCart: 'merge' }
      );

      expect(tokenClient.login!.calledOnce).to.equal(true);
      expect(registeredCart.isDone()).to.equal(true);
      expect(added).to.include({ ProductID: 'guest', Quantity: 2 });
      expect(result.cartMerge).to.deep.include({ strategy: 'merge', status: 'success', added: 1 });
    });

    it('invokes a merge callback with anonymous and registered snapshots', async () => {
      const { service } = createService();
      await service.auth.getSession();
      cartFor(ANON_TOKEN, 'anon-order', [{ ID: 'a1', ProductID: 'guest', Quantity: 1 }]);
      cartFor('reg-at', 'reg-order', [{ ID: 'r1', ProductID: 'member', Quantity: 1 }]);
      nock(EDGE).delete(`${API}/cart/lineitems/r1`).reply(204);
      const callback = sinon.stub().resolves([{ productId: 'guest', quantity: 1 }]);
      nock(EDGE).post(`${API}/cart/lineitems`).reply(201, (_uri, body) => body);

      const result = await service.shopper.login(
        { username: 'jane', password: 'pw' },
        { mergeAnonymousCart: callback }
      );

      const context = callback.firstCall.args[0];
      expect(context.anonymous.map((item: { ID: string }) => item.ID)).to.deep.equal(['a1']);
      expect(context.registered.map((item: { ID: string }) => item.ID)).to.deep.equal(['r1']);
      expect(result.cartMerge).to.deep.include({ status: 'success', added: 1, removed: 1 });
    });

    it('skips merging when the anonymous cart is empty', async () => {
      const { service } = createService();
      await service.auth.getSession();
      cartFor(ANON_TOKEN, null, []);

      const result = await service.shopper.login(
        { username: 'jane', password: 'pw' },
        { mergeAnonymousCart: 'preserve-anonymous' }
      );

      expect(result.cartMerge.status).to.equal('skipped');
      expect(nock.pendingMocks()).to.deep.equal([]);
    });

    it('reports authentication success when the anonymous cart cannot be read', async () => {
      const { service } = createService();
      await service.auth.getSession();
      nock(EDGE).get(`${API}/cart`).times(2).reply(500, { Errors: [{ ErrorCode: 'x', Message: 'y' }] });

      const result = await service.shopper.login(
        { username: 'jane', password: 'pw' },
        { mergeAnonymousCart: 'merge' }
      );

      expect(result.authenticated).to.equal(true);
      expect(result.cartMerge.status).to.equal('failed');
      expect(result.cartMerge.error).to.include({ code: 'cart-merge-snapshot-failed', status: 500 });
      expect((await service.auth.getSession()).userType).to.equal('registered');
    });

    it('reports a failed merge when the registered cart cannot be read', async () => {
      const { service } = createService();
      await service.auth.getSession();
      cartFor(ANON_TOKEN, 'anon-order', [{ ID: 'a1', ProductID: 'guest', Quantity: 1 }]);
      nock(EDGE).get(`${API}/cart`).times(2).reply(503, { Errors: [{ ErrorCode: 'x', Message: 'y' }] });

      const result = await service.shopper.login(
        { username: 'jane', password: 'pw' },
        { mergeAnonymousCart: 'merge' }
      );
      expect(result.cartMerge.error).to.include({ code: 'cart-merge-snapshot-failed', status: 503 });
    });
  });

  describe('logout', () => {
    it('clears the registered session and starts an anonymous one', async () => {
      const { service, events } = createService();
      await service.shopper.login({ username: 'jane', password: 'pw' });

      await service.shopper.logout();

      expect((await service.auth.getSession()).userType).to.equal('anonymous');
      expect(events.at(-1)).to.deep.include({
        reason: 'replaced',
        previousUserType: 'registered',
        cause: 'logout',
      });
    });
  });

  describe('register', () => {
    it('registers the anonymous shopper and verifies the reassigned cart', async () => {
      const { service, tokenClient, events } = createService();
      cartFor(ANON_TOKEN, 'anon-order', []);
      nock(EDGE)
        .get(`${API}/me`)
        .matchHeader('authorization', 'Bearer reg-at')
        .reply(200, { ID: 'u1', Username: 'jane' });
      cartFor('reg-at', 'anon-order', [{ ID: 'a1', ProductID: 'p', Quantity: 1 }]);

      const result = await service.shopper.register({ ...registration, xp: { source: 'web' } });

      const [details, anonymousToken] = tokenClient.register!.firstCall.args;
      expect(details).to.deep.include({ username: 'jane', xp: { source: 'web' } });
      expect(anonymousToken).to.equal(ANON_TOKEN);
      expect(result).to.deep.equal({
        user: { ID: 'u1', Username: 'jane' },
        cart: {
          status: 'reassigned',
          anonymousOrderId: 'anon-order',
          orderId: 'anon-order',
          lineItemCount: 1,
          error: null,
        },
      });
      expect(events.at(-1)).to.deep.include({ reason: 'replaced', cause: 'register' });
    });

    it('reports when the anonymous cart was not reassigned', async () => {
      const { service } = createService();
      cartFor(ANON_TOKEN, 'anon-order', []);
      nock(EDGE).get(`${API}/me`).reply(200, { ID: 'u1', Username: 'jane' });
      cartFor('reg-at', 'existing-order', [{ ID: 'r1', ProductID: 'p', Quantity: 1 }]);

      const result = await service.shopper.register(registration);
      expect(result.cart).to.deep.include({ status: 'not-reassigned', orderId: 'existing-order' });
    });

    it('reports when there was no anonymous cart', async () => {
      const { service } = createService();
      cartFor(ANON_TOKEN, null, []);
      nock(EDGE).get(`${API}/me`).reply(200, { ID: 'u1', Username: 'jane' });
      cartFor('reg-at', null, []);

      const result = await service.shopper.register(registration);
      expect(result.cart).to.deep.include({ status: 'no-anonymous-cart', orderId: null, lineItemCount: 0 });
    });

    it('still succeeds when the cart cannot be verified', async () => {
      const { service } = createService();
      cartFor(ANON_TOKEN, 'anon-order', []);
      nock(EDGE).get(`${API}/me`).reply(500, {});
      nock(EDGE).get(`${API}/cart`).times(2).reply(500, { Errors: [{ ErrorCode: 'x', Message: 'y' }] });

      const result = await service.shopper.register(registration);
      expect(result.user).to.equal(null);
      expect(result.cart.status).to.equal('unknown');
      expect(result.cart.error).to.be.instanceOf(CommerceError);
    });

    it('rejects registration of a registered shopper', async () => {
      const { service, tokenClient } = createService();
      await service.shopper.login({ username: 'jane', password: 'pw' });

      const error = await service.shopper.register(registration).catch((e) => e);
      expect(error).to.include({ code: 'already-registered' });
      expect(tokenClient.register!.called).to.equal(false);
    });

    it('validates registration details', async () => {
      const { service, tokenClient } = createService();
      const error = await service.shopper
        .register({ ...registration, email: ' ' })
        .catch((e) => e);
      expect(error).to.include({ code: 'invalid-input' });
      const xpError = await service.shopper
        .register({ ...registration, xp: [] as never })
        .catch((e) => e);
      expect(xpError).to.include({ code: 'invalid-input' });
      expect(tokenClient.register!.called).to.equal(false);
    });
  });

  describe('forgotten credentials', () => {
    it('retrieves a username without sending a client ID', async () => {
      const { service } = createService();
      const scope = nock(EDGE)
        .post(`${API}/username/retrieve`)
        .query((query) => {
          expect(query).to.deep.equal({ email: 'jane@example.com' });
          return true;
        })
        .reply(204);

      await service.shopper.retrieveUsername({ email: 'jane@example.com' });
      expect(scope.isDone()).to.equal(true);
    });

    it('requests a password reset with a validated URL and no client ID', async () => {
      const { service } = createService();
      let body: Record<string, unknown> | undefined;
      nock(EDGE)
        .post(`${API}/password/reset`, (b) => {
          body = b;
          return true;
        })
        .matchHeader('content-type', 'application/json')
        .matchHeader('x-sitecore-contextid', CONTEXT_ID)
        .reply(204);

      await service.shopper.requestPasswordReset({
        email: 'jane@example.com',
        url: 'https://shop.test/account/reset',
      });

      expect(body).to.deep.equal({
        URL: 'https://shop.test/account/reset',
        Email: 'jane@example.com',
      });
    });

    it('rejects unsafe or relative reset URLs and missing identifiers', async () => {
      const { service } = createService();
      for (const url of ['/reset', 'javascript:alert(1)', 'https://user:pw@shop.test/reset']) {
        const error = await service.shopper
          .requestPasswordReset({ username: 'jane', url })
          .catch((e) => e);
        expect(error, url).to.include({ code: 'invalid-reset-url' });
      }
      const missing = await service.shopper
        .requestPasswordReset({ url: 'https://shop.test/reset' })
        .catch((e) => e);
      expect(missing).to.include({ code: 'invalid-input' });
    });

    it('resets a password with a verification code and no client ID', async () => {
      const { service } = createService();
      let body: Record<string, unknown> | undefined;
      nock(EDGE)
        .put(`${API}/password/reset/code%2F1`, (b) => {
          body = b;
          return true;
        })
        .reply(204);

      await service.shopper.resetPassword({
        verificationCode: 'code/1',
        username: 'jane',
        newPassword: 'N3w!pass',
      });
      expect(body).to.deep.equal({ Username: 'jane', Password: 'N3w!pass' });
    });

    it('resets a password with a reset token without storing it', async () => {
      const { service, sessionManager } = createService();
      const scope = nock(EDGE)
        .post(`${API}/me/password`, { NewPassword: 'N3w!pass' })
        .matchHeader('authorization', 'Bearer reset-token')
        .matchHeader('x-sitecore-contextid', CONTEXT_ID)
        .reply(204);

      await service.shopper.resetPassword({ resetToken: 'reset-token', newPassword: 'N3w!pass' });

      expect(scope.isDone()).to.equal(true);
      expect(sessionManager.peek()).to.equal(null);
    });

    it('surfaces OrderCloud validation errors', async () => {
      const { service } = createService();
      nock(EDGE)
        .put(`${API}/password/reset/bad`)
        .reply(400, { Errors: [{ ErrorCode: 'Password.TooShort', Message: 'too short' }] });

      const error = await service.shopper
        .resetPassword({ verificationCode: 'bad', username: 'jane', newPassword: 'x' })
        .catch((e) => e);
      expect(error).to.include({ source: 'ordercloud', status: 400, code: 'Password.TooShort' });
      expect(error.message).not.to.include('x"');
    });
  });
});
