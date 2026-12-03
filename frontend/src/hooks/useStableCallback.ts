import { useCallback, useLayoutEffect, useRef } from "react";

/** A function whose identity never changes but which always calls the
 * latest `fn` - so memoised children (MessageBubble) don't re-render just
 * because the parent re-created its handlers. Must not be called during
 * render (the ref is updated in a layout effect), only from event handlers
 * and effects. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useStableCallback<A extends any[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}
