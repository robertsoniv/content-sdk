import { CartApi } from '../cart/cart-api';
import { CommerceError, toCommerceError } from '../errors';
import { CommerceRequestOptions } from '../models';
import { LineItem, LineItemSpec } from '../ordercloud-types';

/**
 * Built-in strategy for an anonymous shopper's cart when a registered shopper logs in.
 * - `none`: make no cart changes (default)
 * - `merge`: add anonymous lines to the registered cart; duplicate lines are combined by summing
 *   quantities
 * - `preserve-registered`: keep the registered cart unchanged; the anonymous cart is abandoned
 * - `preserve-anonymous`: replace the registered cart contents with the anonymous lines
 * @public
 */
export type CartMergeStrategy = 'none' | 'merge' | 'preserve-registered' | 'preserve-anonymous';

/**
 * A line the application wants in the registered cart after login.
 * @public
 */
export interface LineItemMergeSelection {
  productId: string;
  /**
   * Positive integer. Product quantity rules are enforced by OrderCloud when lines are added.
   */
  quantity: number;
  /**
   * Variant ID. Informational: OrderCloud resolves variants from `specs`. Used to identify duplicate
   * lines when `specs` are not supplied.
   */
  variantId?: string;
  specs?: LineItemSpec[];
  /**
   * Line item xp. Applied only to newly added lines; existing registered lines keep their xp.
   */
  xp?: Record<string, unknown>;
}

/**
 * Immutable cart snapshots passed to a merge callback.
 * @public
 */
export interface AnonymousCartMergeContext {
  /**
   * Line items of the anonymous cart, captured before authentication.
   */
  anonymous: ReadonlyArray<Readonly<LineItem>>;
  /**
   * Line items of the registered cart, captured after authentication.
   */
  registered: ReadonlyArray<Readonly<LineItem>>;
}

/**
 * Application-specific merge logic. Returns the complete list of lines to keep in the registered
 * cart. Snapshot line items may be returned as-is; they are normalized to
 * {@link LineItemMergeSelection}.
 * @public
 */
export type CartMergeCallback = (
  context: AnonymousCartMergeContext
) =>
  | ReadonlyArray<LineItemMergeSelection | Readonly<LineItem>>
  | Promise<ReadonlyArray<LineItemMergeSelection | Readonly<LineItem>>>;

/**
 * Outcome of a cart merge.
 * - `skipped`: nothing was attempted (`none`, or the anonymous cart had no lines)
 * - `success`: every planned change was applied (possibly none)
 * - `partial`: some changes were applied and some failed; see `failures`
 * - `failed`: no change was applied; see `error`
 * @public
 */
export type CartMergeStatus = 'skipped' | 'success' | 'partial' | 'failed';

/**
 * A cart change that failed during a merge.
 * @public
 */
export interface CartMergeFailure {
  operation: 'add' | 'update' | 'remove';
  productId: string;
  lineItemId?: string;
  error: CommerceError;
}

/**
 * Result of reconciling the anonymous and registered carts after login.
 * @public
 */
export interface CartMergeResult {
  strategy: CartMergeStrategy | 'callback';
  status: CartMergeStatus;
  /**
   * Number of lines added to the registered cart.
   */
  added: number;
  /**
   * Number of registered lines whose quantity changed.
   */
  updated: number;
  /**
   * Number of registered lines removed.
   */
  removed: number;
  failures: CartMergeFailure[];
  /**
   * Set when the merge did not complete. Codes: `cart-merge-snapshot-failed`,
   * `cart-merge-callback-failed`, `invalid-merge-selection`, `cart-merge-partial`,
   * `cart-merge-failed`.
   */
  error: CommerceError | null;
}

/**
 * A validated, normalized merge selection.
 * @internal
 */
export interface NormalizedMergeSelection {
  key: string;
  productId: string;
  quantity: number;
  specs: LineItemSpec[];
  xp?: Record<string, unknown>;
}

type MergeOperation =
  | { type: 'add'; selection: NormalizedMergeSelection }
  | { type: 'update'; lineItem: LineItem; quantity: number }
  | { type: 'remove'; lineItem: LineItem };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const invalidSelection = (message: string) =>
  new CommerceError(`Invalid cart merge selection: ${message}`, {
    source: 'sdk',
    code: 'invalid-merge-selection',
  });

const specsKey = (specs: LineItemSpec[]): string =>
  specs
    .map((spec) => `${spec.SpecID}:${spec.OptionID ?? ''}:${spec.Value ?? ''}`)
    .sort()
    .join(',');

const lineKey = (productId: string, specs: LineItemSpec[], variantId?: unknown): string => {
  if (specs.length) return `${productId}|s:${specsKey(specs)}`;
  return typeof variantId === 'string' && variantId ? `${productId}|v:${variantId}` : `${productId}|`;
};

const lineItemKey = (lineItem: LineItem): string =>
  lineKey(
    lineItem.ProductID,
    Array.isArray(lineItem.Specs) ? lineItem.Specs : [],
    lineItem.Variant?.ID ?? lineItem.VariantID
  );

const normalizeSpecs = (value: unknown, index: number): LineItemSpec[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalidSelection(`item ${index} specs must be an array.`);
  return value.map((spec) => {
    if (!isPlainObject(spec) || typeof spec.SpecID !== 'string' || !spec.SpecID.trim()) {
      throw invalidSelection(`item ${index} has a spec without a SpecID.`);
    }
    if (spec.OptionID !== undefined && spec.OptionID !== null && typeof spec.OptionID !== 'string') {
      throw invalidSelection(`item ${index} has a spec with an invalid OptionID.`);
    }
    if (spec.Value !== undefined && spec.Value !== null && typeof spec.Value !== 'string') {
      throw invalidSelection(`item ${index} has a spec with an invalid Value.`);
    }
    return {
      SpecID: spec.SpecID,
      ...(typeof spec.OptionID === 'string' ? { OptionID: spec.OptionID } : {}),
      ...(typeof spec.Value === 'string' ? { Value: spec.Value } : {}),
    };
  });
};

/**
 * Normalizes and validates one selection, accepting either a {@link LineItemMergeSelection} or an
 * OrderCloud line item from a snapshot.
 * @param {unknown} value selection to normalize
 * @param {number} index index used in error messages
 * @returns {NormalizedMergeSelection} normalized selection
 */
const normalizeSelection = (value: unknown, index: number): NormalizedMergeSelection => {
  if (!isPlainObject(value)) throw invalidSelection(`item ${index} is not an object.`);

  const isLineItem = 'ProductID' in value;
  const productId = isLineItem ? value.ProductID : value.productId;
  const quantity = isLineItem ? value.Quantity : value.quantity;
  const rawSpecs = isLineItem ? value.Specs : value.specs;
  const variantId = isLineItem
    ? (value.Variant as { ID?: unknown } | null | undefined)?.ID ?? value.VariantID
    : value.variantId;
  const xp = value.xp;

  if (typeof productId !== 'string' || !productId.trim()) {
    throw invalidSelection(`item ${index} has no product ID.`);
  }
  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1) {
    throw invalidSelection(`item ${index} quantity must be a positive integer.`);
  }
  if (variantId !== undefined && variantId !== null && typeof variantId !== 'string') {
    throw invalidSelection(`item ${index} variant ID must be a string.`);
  }
  if (xp !== undefined && xp !== null && !isPlainObject(xp)) {
    throw invalidSelection(`item ${index} xp must be an object.`);
  }

  const id = productId.trim();
  const specs = normalizeSpecs(rawSpecs, index);
  return {
    key: lineKey(id, specs, variantId),
    productId: id,
    quantity,
    specs,
    ...(xp ? { xp: xp as Record<string, unknown> } : {}),
  };
};

/**
 * Validates, normalizes and deduplicates selections. Duplicate lines (same product and specs, or same
 * product and variant when no specs are given) are combined by summing quantities; the first
 * occurrence's xp is kept.
 * @param {unknown} selections selections to normalize
 * @returns {NormalizedMergeSelection[]} deduplicated selections in first-seen order
 * @throws {CommerceError} `invalid-merge-selection` when the selections are invalid
 * @internal
 */
export function normalizeMergeSelections(selections: unknown): NormalizedMergeSelection[] {
  if (!Array.isArray(selections)) {
    throw invalidSelection('the merge callback must return an array.');
  }
  const byKey = new Map<string, NormalizedMergeSelection>();
  selections.forEach((value, index) => {
    const selection = normalizeSelection(value, index);
    const existing = byKey.get(selection.key);
    if (existing) {
      existing.quantity += selection.quantity;
    } else {
      byKey.set(selection.key, selection);
    }
  });
  return Array.from(byKey.values());
}

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

/**
 * Creates an immutable deep copy of line items for a merge callback.
 * @param {LineItem[]} lineItems line items
 * @returns {ReadonlyArray<Readonly<LineItem>>} frozen copy
 * @internal
 */
export function snapshotLineItems(lineItems: LineItem[]): ReadonlyArray<Readonly<LineItem>> {
  return deepFreeze(JSON.parse(JSON.stringify(lineItems ?? [])) as LineItem[]);
}

/**
 * Plans the cart changes that turn the registered cart into the desired selections. Additions and
 * updates come before removals so a failure leaves extra lines rather than lost lines.
 * @param {LineItem[]} registered current registered line items
 * @param {NormalizedMergeSelection[]} desired desired selections
 * @returns {MergeOperation[]} planned operations
 */
const planOperations = (
  registered: LineItem[],
  desired: NormalizedMergeSelection[]
): MergeOperation[] => {
  const groups = new Map<string, LineItem[]>();
  registered.forEach((lineItem) => {
    const key = lineItemKey(lineItem);
    groups.set(key, [...(groups.get(key) ?? []), lineItem]);
  });

  const additions: MergeOperation[] = [];
  const updates: MergeOperation[] = [];
  const removals: MergeOperation[] = [];
  const kept = new Set<string>();

  desired.forEach((selection) => {
    const group = groups.get(selection.key);
    if (!group) {
      additions.push({ type: 'add', selection });
      return;
    }
    kept.add(selection.key);
    const total = group.reduce((sum, lineItem) => sum + (lineItem.Quantity ?? 0), 0);
    if (total === selection.quantity) return;
    // consolidate duplicate registered lines into the first one
    const [first, ...duplicates] = group;
    if (first.Quantity !== selection.quantity) {
      updates.push({ type: 'update', lineItem: first, quantity: selection.quantity });
    }
    duplicates.forEach((lineItem) => removals.push({ type: 'remove', lineItem }));
  });

  groups.forEach((group, key) => {
    if (!kept.has(key)) group.forEach((lineItem) => removals.push({ type: 'remove', lineItem }));
  });

  return [...additions, ...updates, ...removals];
};

const resolveDesired = async (
  strategy: CartMergeStrategy | CartMergeCallback,
  anonymous: LineItem[],
  registered: LineItem[]
): Promise<NormalizedMergeSelection[]> => {
  if (typeof strategy === 'function') {
    let selections: unknown;
    try {
      selections = await strategy({
        anonymous: snapshotLineItems(anonymous),
        registered: snapshotLineItems(registered),
      });
    } catch (error) {
      const cause = error instanceof Error ? error.message : 'unknown error';
      throw new CommerceError(`Cart merge callback failed: ${cause}`, {
        source: 'sdk',
        code: 'cart-merge-callback-failed',
      });
    }
    return normalizeMergeSelections(selections);
  }
  switch (strategy) {
    case 'merge':
      return normalizeMergeSelections([...registered, ...anonymous]);
    case 'preserve-anonymous':
      return normalizeMergeSelections(anonymous);
    default:
      return normalizeMergeSelections(registered);
  }
};

/**
 * Builds a merge result with no applied changes.
 * @param {CartMergeStrategy | 'callback'} strategy strategy name
 * @param {CartMergeStatus} status merge status
 * @param {CommerceError | null} [error] error
 * @returns {CartMergeResult} merge result
 * @internal
 */
export function emptyMergeResult(
  strategy: CartMergeStrategy | 'callback',
  status: CartMergeStatus,
  error: CommerceError | null = null
): CartMergeResult {
  return { strategy, status, added: 0, updated: 0, removed: 0, failures: [], error };
}

/**
 * Checks whether a value is a supported merge strategy or callback.
 * @param {unknown} value value to check
 * @returns {boolean} true when supported
 * @internal
 */
export function isCartMergeOption(value: unknown): value is CartMergeStrategy | CartMergeCallback {
  return (
    typeof value === 'function' ||
    value === 'none' ||
    value === 'merge' ||
    value === 'preserve-registered' ||
    value === 'preserve-anonymous'
  );
}

/**
 * Reconciles the registered cart with an anonymous cart snapshot. Never throws: validation, callback
 * and cart failures are reported in the result, and nothing is changed before the desired cart has
 * been validated.
 * @param {object} params merge parameters
 * @param {CartMergeStrategy | CartMergeCallback} params.strategy merge strategy or callback
 * @param {LineItem[]} params.anonymous anonymous line items captured before authentication
 * @param {LineItem[]} params.registered registered line items captured after authentication
 * @param {CartApi} params.cart cart API bound to the registered session
 * @param {CommerceRequestOptions} [params.options] request options
 * @returns {Promise<CartMergeResult>} merge result
 * @internal
 */
export async function applyCartMerge({
  strategy,
  anonymous,
  registered,
  cart,
  options = {},
}: {
  strategy: CartMergeStrategy | CartMergeCallback;
  anonymous: LineItem[];
  registered: LineItem[];
  cart: CartApi;
  options?: CommerceRequestOptions;
}): Promise<CartMergeResult> {
  const name = typeof strategy === 'function' ? 'callback' : strategy;

  let operations: MergeOperation[];
  try {
    operations = planOperations(registered, await resolveDesired(strategy, anonymous, registered));
  } catch (error) {
    return emptyMergeResult(name, 'failed', toCommerceError(error));
  }

  const result = emptyMergeResult(name, 'success');
  let attempted = 0;
  for (const operation of operations) {
    if (options.signal?.aborted) break;
    attempted += 1;
    try {
      if (operation.type === 'add') {
        const { selection } = operation;
        await cart.addLineItem(
          {
            ProductID: selection.productId,
            Quantity: selection.quantity,
            Specs: selection.specs,
            ...(selection.xp ? { xp: selection.xp } : {}),
          },
          { ...options, renewSpentAnonymousSession: false }
        );
        result.added += 1;
      } else if (operation.type === 'update') {
        await cart.updateLineItem(operation.lineItem.ID, { Quantity: operation.quantity }, options);
        result.updated += 1;
      } else {
        await cart.removeLineItem(operation.lineItem.ID, options);
        result.removed += 1;
      }
    } catch (error) {
      result.failures.push(
        operation.type === 'add'
          ? { operation: 'add', productId: operation.selection.productId, error: toCommerceError(error) }
          : {
              operation: operation.type,
              productId: operation.lineItem.ProductID,
              lineItemId: operation.lineItem.ID,
              error: toCommerceError(error),
            }
      );
    }
  }

  if (result.failures.length || attempted < operations.length) {
    const partial = result.added + result.updated + result.removed > 0;
    result.status = partial ? 'partial' : 'failed';
    result.error = new CommerceError(
      partial ? 'The cart merge was only partially applied.' : 'The cart merge could not be applied.',
      {
        source: 'sdk',
        code: partial ? 'cart-merge-partial' : 'cart-merge-failed',
        ...(result.failures[0]?.error.status !== undefined
          ? { status: result.failures[0].error.status }
          : {}),
      }
    );
  }
  return result;
}
