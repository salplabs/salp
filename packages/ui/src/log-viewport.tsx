import {
  children,
  createEffect,
  createMemo,
  createSignal,
  omit,
  onSettled,
  untrack
} from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'
import { classes } from './classes'

export type LogViewportProps = Omit<JSX.HTMLAttributes<HTMLElement>, 'children'> & {
  as?: 'div' | 'pre'
  ariaLabel?: string
  /** Inactive retained views preserve their scroll position. */
  active?: boolean
  /** Following remains conditional on the reader being near the bottom. */
  follow?: boolean
  threshold?: number
  /** Explicit invalidation for renderers that update content outside the DOM tree. */
  contentVersion?: unknown
  viewportRef?: (element: HTMLElement) => void
  onPinnedChange?: (pinned: boolean) => void
  /** Fade the top edge while earlier content is scrolled out of view. */
  fadeTop?: boolean
  children?: JSX.Element
}
const Viewport = Dynamic as (
  props: JSX.HTMLAttributes<HTMLElement> & { component: 'div' | 'pre' }
) => JSX.Element

/** A plain scroll viewport for streaming logs, independent of any session owner. */
export function LogViewport(props: LogViewportProps) {
  const rest = omit(
    props,
    'as',
    'ariaLabel',
    'active',
    'follow',
    'threshold',
    'contentVersion',
    'viewportRef',
    'onPinnedChange',
    'fadeTop',
    'children',
    'class',
    'ref'
  )
  const [scrolled, setScrolled] = createSignal(false)
  const content = children(() => props.children)
  const enabled = createMemo(() => props.active !== false && props.follow !== false)
  const threshold = createMemo(() => props.threshold ?? 32)
  let element: HTMLElement | undefined
  let pinned = true
  const follow = () => {
    if (element && pinned && untrack(enabled)) {
      element.scrollTop = element.scrollHeight
      setScrolled(element.scrollTop > 4)
    }
  }
  createEffect(
    () => ({ enabled: enabled(), version: props.contentVersion }),
    ({ enabled }) => {
      if (enabled) follow()
    }
  )
  onSettled(() => {
    const node = element
    if (!node) return
    const scroll = () => {
      setScrolled(node.scrollTop > 4)
      const next = node.scrollHeight - node.scrollTop - node.clientHeight < untrack(threshold)
      if (next !== pinned) {
        pinned = next
        props.onPinnedChange?.(next)
      }
    }
    const observer = new MutationObserver(follow)
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(follow)
    observer.observe(node, { subtree: true, childList: true, characterData: true })
    resize?.observe(node)
    node.addEventListener('scroll', scroll, { passive: true })
    node.addEventListener('load', follow, true)
    follow()
    return () => {
      observer.disconnect()
      resize?.disconnect()
      node.removeEventListener('scroll', scroll)
      node.removeEventListener('load', follow, true)
    }
  })
  return (
    <Viewport
      {...rest}
      component={props.as ?? 'div'}
      ref={[
        (node: HTMLElement) => {
          element = node
          props.viewportRef?.(node)
        },
        props.ref
      ]}
      role={props.role ?? 'log'}
      aria-label={props.ariaLabel ?? props['aria-label']}
      data-scrolled={props.fadeTop && scrolled() ? '' : undefined}
      class={classes(
        'min-h-0 overflow-auto overscroll-contain data-[scrolled]:[mask-image:linear-gradient(to_bottom,transparent,black_1.5rem)]',
        props.class
      )}
    >
      {content()}
    </Viewport>
  )
}
