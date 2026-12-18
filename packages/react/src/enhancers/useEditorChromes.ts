'use client';

import { useEffect } from 'react';
import { isEditorActive, resetEditorChromes } from '@sitecore-content-sdk/content/editing';

let pending: { frame: number; subscribers: number } | undefined;

const scheduleRediscovery = () => {
  if (!isEditorActive()) return;

  if (!pending) {
    const frame = window.requestAnimationFrame(() => {
      pending = undefined;
      resetEditorChromes();
    });
    pending = { frame, subscribers: 0 };
  }

  // Cleanup from a completed frame must not cancel another component's later refresh.
  const request = pending;
  request.subscribers++;
  return () => {
    request.subscribers--;
    if (pending === request && !request.subscribers) {
      window.cancelAnimationFrame(request.frame);
      pending = undefined;
    }
  };
};

/**
 * Requests Pages editor chrome rediscovery after mount and when asynchronous content changes.
 * Requests from multiple components are batched into one refresh per animation frame.
 * @param {ReadonlyArray<unknown>} dependencies Stable-length list of values affecting rendered content.
 * @example useEditorChromes([status, productId]);
 * @public
 */
export function useEditorChromes(dependencies: readonly unknown[]): void {
  useEffect(scheduleRediscovery, dependencies);
}
