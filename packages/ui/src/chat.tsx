import { children, For, Show, onSettled, type ParentProps } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './icon'
import { Collapsible } from './collapsible'
import { classes } from './classes'

export type ChatMessage = { id: string; role: 'user' | 'assistant' | 'tool'; content: JSX.Element }

/** Follow new content only while the reader remains at the bottom. */
export function ChatMessages(props: {
  messages: readonly ChatMessage[]
  class?: string
  label?: string
}) {
  let viewport!: HTMLDivElement
  let pinned = true
  onSettled(() => {
    let disposed = false
    const scroll = () => {
      pinned = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 32
    }
    const follow = () => {
      if (!disposed && pinned) viewport.scrollTop = viewport.scrollHeight
    }
    viewport.addEventListener('scroll', scroll, { passive: true })
    const observer = new MutationObserver(follow)
    observer.observe(viewport, { childList: true, subtree: true, characterData: true })
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(follow)
    if (viewport.firstElementChild) resize?.observe(viewport.firstElementChild)
    follow()
    return () => {
      disposed = true
      viewport.removeEventListener('scroll', scroll)
      observer.disconnect()
      resize?.disconnect()
    }
  })
  return (
    <div
      ref={viewport}
      class={classes(
        'salp-chat-messages overflow-auto overscroll-contain rounded-md [scrollbar-width:thin] outline-none focus-visible:bg-[var(--salp-state-hover)] focus-visible:shadow-[var(--salp-shadow-raised)]',
        props.class
      )}
      role="log"
      aria-label={props.label ?? 'Conversation'}
      aria-live="polite"
      aria-relevant="additions text"
      tabindex={0}
    >
      <div>
        <For each={props.messages}>
          {message => (
            <article
              class="salp-chat-message flex select-text flex-col items-start gap-1.5 p-3 data-[role=user]:items-end [&>strong]:text-2xs [&>strong]:font-medium [&>strong]:text-[var(--salp-text-dimmed)] [&>strong]:capitalize [&>div]:text-ui [&>div]:leading-6 [&>div]:whitespace-pre-wrap [&>div]:text-[var(--salp-text)] [&[data-role=user]>div]:rounded-xl [&[data-role=user]>div]:rounded-br [&[data-role=user]>div]:border [&[data-role=user]>div]:border-[var(--salp-border)] [&[data-role=user]>div]:bg-[var(--salp-surface-muted)] [&[data-role=user]>div]:px-3 [&[data-role=user]>div]:py-2"
              data-role={message.role}
            >
              <strong>{message.role}</strong>
              <div>{message.content}</div>
            </article>
          )}
        </For>
      </div>
    </div>
  )
}

type ChatReasoningProps = ParentProps<{
  title?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** The trace is still streaming. */ active?: boolean
}>

/**
 * A reasoning trace as a quiet transcript row. When a provider hides its trace there
 * is nothing to expand, so the row is plain status text rather than a disclosure.
 */
export function ChatReasoning(props: ChatReasoningProps) {
  const content = children(() => props.children)
  const empty = () => {
    const value = content()
    return value == null || value === false || (typeof value === 'string' && !value.trim())
  }
  const label = () => props.title ?? (props.active ? 'Thinking…' : 'Reasoning')
  return (
    <div
      class="salp-chat-reasoning flex min-w-0 flex-col"
      data-active={props.active ? '' : undefined}
    >
      <Show
        when={!empty()}
        fallback={
          <Show when={props.active}>
            <span
              class="inline-flex min-h-6 items-center gap-1.5 px-1.5 text-xs text-[var(--salp-text-muted)]"
              role="status"
            >
              <Icon
                name="sparkles"
                size={13}
                class="motion-safe:animate-[salp-pulse_1.6s_ease-in-out_infinite]"
              />
              {label()}
            </span>
          </Show>
        }
      >
        <Collapsible
          label={label()}
          icon="sparkles"
          open={props.open}
          onOpenChange={props.onOpenChange}
          padding="none"
          triggerClass="w-auto! self-start text-xs! font-normal! text-[var(--salp-text-muted)]!"
          contentClass="ms-3 mt-1 border-s border-[var(--salp-divider-color)] ps-3 text-xs leading-5 whitespace-pre-wrap text-[var(--salp-text-muted)]"
        >
          {content()}
        </Collapsible>
      </Show>
    </div>
  )
}
