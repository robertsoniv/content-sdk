/* eslint-disable no-unused-expressions */
import React from 'react';
import { expect } from 'chai';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';
import {
  CommerceError,
  OrderCloudService,
  RouteHandlerTokenClient,
  ShopperSession,
} from '@sitecore-content-sdk/commerce';
import { SitecoreProviderReactContext, SitecoreProviderState } from '../components/SitecoreProvider';
import { CommerceProvider } from './CommerceProvider';
import { useCart, UseCartState } from './useCart';
import { useShopper, UseShopperState } from './useShopper';

const NOT_EDITING = { isEditing: false, isPreview: false, isDesignLibrary: false };
const providerState = (mode: Partial<typeof NOT_EDITING> = {}): SitecoreProviderState =>
  (({
    api: { edge: { contextId: 'ctx', clientContextId: 'client-ctx', edgeUrl: 'https://edge.test' } },
    page: { mode: { ...NOT_EDITING, ...mode } },
  } as unknown) as SitecoreProviderState);

const tokenResult = (accessToken: string, userType: ShopperSession['userType']) => ({
  session: { accessToken, expiresAt: Date.now() + 600_000, userType } as ShopperSession,
  persisted: true,
});

const clearCookies = () => {
  document.cookie.split(/;\s*/).forEach((part) => {
    const name = part.split('=')[0];
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  });
};

const registration = {
  username: 'jane',
  password: 'S3cret!pass',
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jane@example.com',
};

let shopperState: UseShopperState;
let cartState: UseCartState;
const Probe = ({ withCart = true }: { withCart?: boolean }) => {
  shopperState = useShopper();
  return withCart ? <CartProbe /> : null;
};
const CartProbe = () => {
  cartState = useCart();
  return null;
};

const wrap = (ui: React.ReactNode, state = providerState(), strict = false) => {
  const tree = (
    <SitecoreProviderReactContext.Provider value={state}>
      <CommerceProvider tokens={{ mode: 'route-handler', cookies: { secure: false } }}>
        {ui}
      </CommerceProvider>
    </SitecoreProviderReactContext.Provider>
  );
  return render(strict ? <React.StrictMode>{tree}</React.StrictMode> : tree);
};

describe('useShopper account actions', () => {
  let sandbox: SinonSandbox;
  let request: SinonStub;
  let login: SinonStub;
  let register: SinonStub;
  let clear: SinonStub;
  let identity: 'anonymous' | 'registered';
  let calls: string[];
  let tokenCount: number;

  beforeEach(() => {
    clearCookies();
    sandbox = createSandbox();
    identity = 'anonymous';
    calls = [];
    tokenCount = 0;
    sandbox
      .stub(RouteHandlerTokenClient.prototype, 'getAnonymousToken')
      .callsFake(async () => tokenResult(`anon-${++tokenCount}`, 'anonymous'));
    clear = sandbox.stub(RouteHandlerTokenClient.prototype, 'clear').callsFake(async () => {
      identity = 'anonymous';
    });
    login = sandbox.stub(RouteHandlerTokenClient.prototype, 'login').callsFake(async () => {
      identity = 'registered';
      return tokenResult('reg-at', 'registered');
    });
    register = sandbox.stub(RouteHandlerTokenClient.prototype, 'register').callsFake(async () => {
      identity = 'registered';
      return tokenResult('reg-at', 'registered');
    });
    request = sandbox.stub(OrderCloudService.prototype, 'request').callsFake(async (path, init) => {
      const method = init?.method || 'GET';
      calls.push(`${method} ${path.split('?')[0]} (${identity})`);
      if (path === '/v1/me') return { ID: identity === 'registered' ? 'jane' : 'anon', Username: 'x' };
      if (path === '/v1/cart' && method === 'GET') {
        return { ID: identity === 'registered' ? 'reg-cart' : 'anon-cart' };
      }
      if (path.startsWith('/v1/cart/lineitems?')) {
        const Items =
          identity === 'registered'
            ? [{ ID: 'r1', ProductID: 'member', Quantity: 1 }]
            : [{ ID: 'a1', ProductID: 'guest', Quantity: 2 }];
        return { Items, Meta: { Page: 1, PageSize: 100, TotalPages: 1, TotalCount: Items.length } };
      }
      if (path === '/v1/cart/lineitems' && method === 'POST') return JSON.parse(String(init?.body));
      return undefined;
    });
  });

  afterEach(() => {
    sandbox.restore();
    clearCookies();
  });

  it('keeps existing shopper fields and exposes idle account actions', async () => {
    wrap(<Probe withCart={false} />);
    await waitFor(() => expect(shopperState.isSuccess).to.be.true);

    expect(shopperState).to.include({ userType: 'anonymous', isAnonymous: true, isRegistered: false });
    expect(shopperState.user?.ID).to.equal('anon');
    expect(Object.keys(shopperState.actions)).to.have.members([
      'login',
      'logout',
      'register',
      'retrieveUsername',
      'requestPasswordReset',
      'resetPassword',
    ]);
    expect(shopperState.actions.login).to.deep.equal({ status: 'idle', isLoading: false, error: null });
  });

  it('keeps account actions stable across renders', async () => {
    const { result, rerender } = renderHook(() => useShopper({ enabled: false }), {
      wrapper: ({ children }) => (
        <SitecoreProviderReactContext.Provider value={providerState()}>
          <CommerceProvider tokens={{ mode: 'route-handler' }}>{children}</CommerceProvider>
        </SitecoreProviderReactContext.Provider>
      ),
    });
    const first = result.current;
    rerender();
    expect(result.current.login).to.equal(first.login);
    expect(result.current.logout).to.equal(first.logout);
    expect(result.current.register).to.equal(first.register);
    expect(result.current.requestPasswordReset).to.equal(first.requestPasswordReset);
  });

  it('logs in, reloads shopper and cart once, and never keeps the password in state', async () => {
    wrap(<Probe />);
    await waitFor(() => expect(cartState.status).to.equal('success'));
    expect(cartState.data?.order.ID).to.equal('anon-cart');
    calls = [];

    let result: Awaited<ReturnType<UseShopperState['login']>> | undefined;
    await act(async () => {
      result = await shopperState.login({ username: 'jane', password: 'pw-secret' });
    });

    expect(login.firstCall.args[0]).to.deep.equal({ username: 'jane', password: 'pw-secret' });
    expect(result?.cartMerge.status).to.equal('skipped');
    await waitFor(() => expect(cartState.data?.order.ID).to.equal('reg-cart'));
    await waitFor(() => expect(shopperState.user?.ID).to.equal('jane'));
    expect(shopperState).to.include({ isRegistered: true, userType: 'registered' });
    expect(shopperState.actions.login.status).to.equal('success');
    expect(cartState.cartReset).to.equal(null);
    expect(calls.filter((call) => call === 'GET /v1/cart (registered)')).to.have.length(1);
    expect(calls.filter((call) => call.startsWith('POST'))).to.deep.equal([]);
    expect(JSON.stringify(shopperState.actions)).not.to.include('pw-secret');
    expect(JSON.stringify(result)).not.to.include('reg-at');
  });

  it('reloads the cart only after an explicit merge has been applied', async () => {
    wrap(<Probe />);
    await waitFor(() => expect(cartState.status).to.equal('success'));
    calls = [];

    let result: Awaited<ReturnType<UseShopperState['login']>> | undefined;
    await act(async () => {
      result = await shopperState.login(
        { username: 'jane', password: 'pw' },
        { mergeAnonymousCart: 'merge' }
      );
    });
    await waitFor(() => expect(cartState.data?.order.ID).to.equal('reg-cart'));

    expect(result?.cartMerge).to.deep.include({ status: 'success', added: 1 });
    const add = calls.indexOf('POST /v1/cart/lineitems (registered)');
    const reloads = calls
      .map((call, index) => (call === 'GET /v1/cart (registered)' ? index : -1))
      .filter((index) => index >= 0);
    expect(add).to.be.greaterThan(-1);
    // one read for the merge snapshot, one provider reload after the merge
    expect(reloads).to.have.length(2);
    expect(reloads[1]).to.be.greaterThan(add);
  });

  it('records action-specific errors and keeps the anonymous session on failed login', async () => {
    login.rejects(new CommerceError('Invalid username or password.', { source: 'sdk', status: 401, code: 'invalid_grant' }));
    wrap(<Probe withCart={false} />);
    await waitFor(() => expect(shopperState.isSuccess).to.be.true);

    let error: CommerceError | undefined;
    await act(async () => {
      error = await shopperState.login({ username: 'jane', password: 'bad' }).catch((e) => e);
    });

    expect(error?.code).to.equal('invalid_grant');
    expect(shopperState.actions.login).to.deep.include({ status: 'error', isLoading: false });
    expect(shopperState.actions.login.error?.code).to.equal('invalid_grant');
    expect(shopperState.actions.logout.status).to.equal('idle');
    expect(shopperState.isAnonymous).to.be.true;
  });

  it('logs out, clears server credentials and reloads anonymous state', async () => {
    wrap(<Probe />);
    await waitFor(() => expect(cartState.status).to.equal('success'));
    await act(async () => {
      await shopperState.login({ username: 'jane', password: 'pw' });
    });
    await waitFor(() => expect(cartState.data?.order.ID).to.equal('reg-cart'));

    await act(async () => {
      await shopperState.logout();
    });

    expect(clear.calledOnce).to.be.true;
    await waitFor(() => expect(cartState.data?.order.ID).to.equal('anon-cart'));
    await waitFor(() => expect(shopperState.user?.ID).to.equal('anon'));
    expect(shopperState.isAnonymous).to.be.true;
    expect(shopperState.actions.logout.status).to.equal('success');
    expect(cartState.cartReset).to.equal(null);
  });

  it('registers and reloads the reassigned cart', async () => {
    wrap(<Probe />);
    await waitFor(() => expect(cartState.status).to.equal('success'));

    let result: Awaited<ReturnType<UseShopperState['register']>> | undefined;
    await act(async () => {
      result = await shopperState.register(registration);
    });

    expect(register.firstCall.args[0]).to.deep.equal(registration);
    expect(result?.user?.ID).to.equal('jane');
    expect(result?.cart).to.deep.include({ anonymousOrderId: 'anon-cart', orderId: 'reg-cart' });
    await waitFor(() => expect(cartState.data?.order.ID).to.equal('reg-cart'));
    expect(shopperState.isRegistered).to.be.true;
    expect(shopperState.actions.register.status).to.equal('success');
  });

  it('resolves a relative reset URL against the current origin', async () => {
    wrap(<Probe withCart={false} />);
    await act(async () => {
      await shopperState.requestPasswordReset({
        email: 'jane@example.com',
        url: '/account/reset',
      });
    });

    const call = request.getCalls().find((c) => c.args[0] === '/v1/password/reset');
    expect(JSON.parse(String(call?.args[1].body))).to.deep.equal({
      URL: `${window.location.origin}/account/reset`,
      Email: 'jane@example.com',
    });
    expect(shopperState.actions.requestPasswordReset.status).to.equal('success');
  });

  it('rejects account actions in editing, preview and Design Library modes', async () => {
    for (const mode of [{ isEditing: true }, { isPreview: true }, { isDesignLibrary: true }]) {
      const { unmount } = wrap(<Probe withCart={false} />, providerState(mode));
      const results = await Promise.all([
        shopperState.login({ username: 'jane', password: 'pw' }).catch((e) => e),
        shopperState.logout().catch((e) => e),
        shopperState.register(registration).catch((e) => e),
        shopperState.retrieveUsername({ email: 'jane@example.com' }).catch((e) => e),
        shopperState
          .requestPasswordReset({ email: 'jane@example.com', url: 'https://shop.test/reset' })
          .catch((e) => e),
        shopperState.resetPassword({ resetToken: 't', newPassword: 'p' }).catch((e) => e),
      ]);
      results.forEach((error) => expect(error).to.include({ code: 'editing-mode' }));
      unmount();
    }
    expect(login.called || register.called || clear.called).to.be.false;
  });

  it('makes one login request and one cart reload in Strict Mode', async () => {
    wrap(<Probe />, providerState(), true);
    await waitFor(() => expect(cartState.status).to.equal('success'));
    calls = [];

    await act(async () => {
      await shopperState.login({ username: 'jane', password: 'pw' });
    });
    await waitFor(() => expect(cartState.data?.order.ID).to.equal('reg-cart'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(login.calledOnce).to.be.true;
    expect(calls.filter((call) => call === 'GET /v1/cart (registered)')).to.have.length(1);
    expect(calls.filter((call) => call === 'GET /v1/me (registered)')).to.have.length(1);
  });
});
