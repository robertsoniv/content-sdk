import { expect } from 'chai';
import sinon from 'sinon';
import { CartApi } from '../cart/cart-api';
import { CommerceError } from '../errors';
import { LineItem } from '../ordercloud-types';
import {
  applyCartMerge,
  CartMergeCallback,
  normalizeMergeSelections,
  snapshotLineItems,
} from './cart-merge';

const line = (id: string, productId: string, quantity: number, extra: Partial<LineItem> = {}) =>
  ({ ID: id, ProductID: productId, Quantity: quantity, ...extra } as LineItem);

const fakeCart = () => {
  const cart = {
    addLineItem: sinon.stub().callsFake(async (input) => ({
      lineItem: { ID: `new-${input.ProductID}`, ...input },
      sessionRenewed: false,
    })),
    updateLineItem: sinon.stub().callsFake(async (id, patch) => ({ ID: id, ...patch })),
    removeLineItem: sinon.stub().resolves(),
  };
  return { cart, api: (cart as unknown) as CartApi };
};

describe('cart merge', () => {
  describe('normalizeMergeSelections', () => {
    it('accepts selections and line items, and combines duplicates by summing quantities', () => {
      const result = normalizeMergeSelections([
        line('a', 'p1', 1, { Specs: [{ SpecID: 'SIZE', OptionID: 'M' }], xp: { first: true } }),
        {
          productId: 'p1',
          quantity: 2,
          specs: [{ SpecID: 'SIZE', OptionID: 'M' }],
          xp: { second: true },
        },
        { productId: 'p1', quantity: 1, specs: [{ SpecID: 'SIZE', OptionID: 'L' }] },
        { productId: 'p2', quantity: 1, variantId: 'v1' },
        line('b', 'p2', 3, { Variant: { ID: 'v1' } }),
        { productId: 'p2', quantity: 1, variantId: 'v2' },
      ]);

      expect(result.map((s) => [s.productId, s.quantity])).to.deep.equal([
        ['p1', 3],
        ['p1', 1],
        ['p2', 4],
        ['p2', 1],
      ]);
      expect(result[0].xp).to.deep.equal({ first: true });
    });

    it('treats spec order as insignificant', () => {
      const result = normalizeMergeSelections([
        { productId: 'p', quantity: 1, specs: [{ SpecID: 'A', OptionID: '1' }, { SpecID: 'B', Value: 'x' }] },
        { productId: 'p', quantity: 1, specs: [{ SpecID: 'B', Value: 'x' }, { SpecID: 'A', OptionID: '1' }] },
      ]);
      expect(result).to.have.length(1);
      expect(result[0].quantity).to.equal(2);
    });

    [
      ['not an array', { productId: 'p', quantity: 1 }],
      ['a non-object item', ['p']],
      ['a missing product ID', [{ quantity: 1 }]],
      ['a zero quantity', [{ productId: 'p', quantity: 0 }]],
      ['a fractional quantity', [{ productId: 'p', quantity: 1.5 }]],
      ['invalid specs', [{ productId: 'p', quantity: 1, specs: [{ OptionID: 'x' }] }]],
      ['non-array specs', [{ productId: 'p', quantity: 1, specs: 'M' }]],
      ['invalid xp', [{ productId: 'p', quantity: 1, xp: [] }]],
      ['an invalid variant ID', [{ productId: 'p', quantity: 1, variantId: 5 }]],
    ].forEach(([label, value]) => {
      it(`rejects ${label}`, () => {
        expect(() => normalizeMergeSelections(value))
          .to.throw(CommerceError)
          .with.property('code', 'invalid-merge-selection');
      });
    });
  });

  it('snapshots are deep copies and frozen', () => {
    const source = [line('a', 'p1', 1, { Specs: [{ SpecID: 'S', OptionID: 'O' }] })];
    const snapshot = snapshotLineItems(source);
    expect(snapshot).not.to.equal(source);
    expect(Object.isFrozen(snapshot)).to.equal(true);
    expect(Object.isFrozen(snapshot[0].Specs)).to.equal(true);
    try {
      (snapshot[0] as LineItem).Quantity = 5;
    } catch {
      // strict mode throws on frozen writes; sloppy mode ignores them
    }
    expect(snapshot[0].Quantity).to.equal(1);
    expect(source[0].Quantity).to.equal(1);
  });

  describe('applyCartMerge', () => {
    const anonymous = [line('a1', 'shared', 2), line('a2', 'guest', 1, { xp: { gift: true } })];
    const registered = [line('r1', 'shared', 1), line('r2', 'member', 1)];

    it('merge: adds anonymous lines and aggregates duplicate quantities', async () => {
      const { cart, api } = fakeCart();
      const result = await applyCartMerge({ strategy: 'merge', anonymous, registered, cart: api });

      expect(result).to.deep.include({ strategy: 'merge', status: 'success', added: 1, updated: 1, removed: 0 });
      expect(cart.addLineItem.firstCall.args[0]).to.deep.equal({
        ProductID: 'guest',
        Quantity: 1,
        Specs: [],
        xp: { gift: true },
      });
      expect(cart.addLineItem.firstCall.args[1]).to.include({ renewSpentAnonymousSession: false });
      expect(cart.updateLineItem.firstCall.args.slice(0, 2)).to.deep.equal(['r1', { Quantity: 3 }]);
      expect(cart.removeLineItem.called).to.equal(false);
    });

    it('preserve-registered: makes no cart changes', async () => {
      const { cart, api } = fakeCart();
      const result = await applyCartMerge({
        strategy: 'preserve-registered',
        anonymous,
        registered,
        cart: api,
      });
      expect(result).to.deep.include({ status: 'success', added: 0, updated: 0, removed: 0 });
      expect(cart.addLineItem.called || cart.updateLineItem.called || cart.removeLineItem.called).to.equal(
        false
      );
    });

    it('preserve-anonymous: replaces registered lines, adding before removing', async () => {
      const { cart, api } = fakeCart();
      const result = await applyCartMerge({
        strategy: 'preserve-anonymous',
        anonymous,
        registered,
        cart: api,
      });

      expect(result).to.deep.include({ status: 'success', added: 1, updated: 1, removed: 1 });
      expect(cart.updateLineItem.firstCall.args.slice(0, 2)).to.deep.equal(['r1', { Quantity: 2 }]);
      expect(cart.removeLineItem.firstCall.args[0]).to.equal('r2');
      expect(cart.addLineItem.calledBefore(cart.removeLineItem)).to.equal(true);
    });

    it('consolidates duplicate registered lines', async () => {
      const { cart, api } = fakeCart();
      const result = await applyCartMerge({
        strategy: 'preserve-anonymous',
        anonymous: [line('a1', 'p', 5)],
        registered: [line('r1', 'p', 1), line('r2', 'p', 1)],
        cart: api,
      });
      expect(result).to.deep.include({ updated: 1, removed: 1 });
      expect(cart.updateLineItem.firstCall.args.slice(0, 2)).to.deep.equal(['r1', { Quantity: 5 }]);
      expect(cart.removeLineItem.firstCall.args[0]).to.equal('r2');
    });

    it('supports a synchronous callback receiving frozen snapshots', async () => {
      const { cart, api } = fakeCart();
      let frozen = false;
      const callback: CartMergeCallback = (context) => {
        frozen = Object.isFrozen(context.anonymous) && Object.isFrozen(context.registered[0]);
        return [...context.registered, ...context.anonymous.filter((item) => item.ProductID === 'guest')];
      };

      const result = await applyCartMerge({ strategy: callback, anonymous, registered, cart: api });

      expect(frozen).to.equal(true);
      expect(result).to.deep.include({ strategy: 'callback', status: 'success', added: 1, updated: 0 });
      expect(cart.addLineItem.firstCall.args[0].ProductID).to.equal('guest');
    });

    it('supports an asynchronous callback returning selections', async () => {
      const { api } = fakeCart();
      const result = await applyCartMerge({
        strategy: async () => [{ productId: 'member', quantity: 4 }],
        anonymous,
        registered,
        cart: api,
      });
      expect(result).to.deep.include({ status: 'success', added: 0, updated: 1, removed: 1 });
    });

    it('does not change the cart when the callback throws', async () => {
      const { cart, api } = fakeCart();
      const result = await applyCartMerge({
        strategy: () => {
          throw new Error('boom');
        },
        anonymous,
        registered,
        cart: api,
      });
      expect(result.status).to.equal('failed');
      expect(result.error?.code).to.equal('cart-merge-callback-failed');
      expect(cart.addLineItem.called || cart.removeLineItem.called).to.equal(false);
    });

    it('validates callback output before changing the cart', async () => {
      const { cart, api } = fakeCart();
      const result = await applyCartMerge({
        strategy: async () => [{ productId: 'guest', quantity: 1 }, { productId: '', quantity: 1 }],
        anonymous,
        registered,
        cart: api,
      });
      expect(result.status).to.equal('failed');
      expect(result.error?.code).to.equal('invalid-merge-selection');
      expect(cart.addLineItem.called || cart.removeLineItem.called).to.equal(false);
    });

    it('reports partial changes and continues after a failed operation', async () => {
      const { cart, api } = fakeCart();
      cart.addLineItem.rejects(
        new CommerceError('Product unavailable', { source: 'ordercloud', status: 404, code: 'NotFound' })
      );
      const result = await applyCartMerge({ strategy: 'merge', anonymous, registered, cart: api });

      expect(result.status).to.equal('partial');
      expect(result.updated).to.equal(1);
      expect(result.failures).to.have.length(1);
      expect(result.failures[0]).to.deep.include({ operation: 'add', productId: 'guest' });
      expect(result.failures[0].error.code).to.equal('NotFound');
      expect(result.error).to.include({ code: 'cart-merge-partial', status: 404 });
    });

    it('reports a failed merge when no operation succeeds', async () => {
      const { cart, api } = fakeCart();
      cart.addLineItem.rejects(new CommerceError('nope', { source: 'network' }));
      const result = await applyCartMerge({
        strategy: 'merge',
        anonymous: [line('a', 'guest', 1)],
        registered: [],
        cart: api,
      });
      expect(result.status).to.equal('failed');
      expect(result.error?.code).to.equal('cart-merge-failed');
    });

    it('stops applying changes when aborted', async () => {
      const { cart, api } = fakeCart();
      const controller = new AbortController();
      cart.addLineItem.callsFake(async (input) => {
        controller.abort();
        return { lineItem: { ID: 'x', ...input }, sessionRenewed: false };
      });
      const result = await applyCartMerge({
        strategy: 'preserve-anonymous',
        anonymous,
        registered,
        cart: api,
        options: { signal: controller.signal },
      });
      expect(result.status).to.equal('partial');
      expect(cart.removeLineItem.called).to.equal(false);
    });
  });
});
