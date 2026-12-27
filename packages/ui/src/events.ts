import type { JSX } from '@solidjs/web'

/** Invoke native JSX handlers without losing Solid's bound-handler tuple support. */
export function callEvent<T extends HTMLElement, E extends Event>(
  handler: JSX.EventHandlerUnion<T, E> | undefined,
  event: E & { currentTarget: T }
) {
  const native = event as E & { currentTarget: T; target: Element }
  if (typeof handler === 'function') handler(native)
  else if (handler) handler[0](handler[1], native)
}
