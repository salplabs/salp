import { children, createEffect, For, Show, onSettled, type ParentProps } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Input as UiInput } from '@ui-sdk/solid/input'
import { ToolbarButton } from './toolbar'
import { Icon } from './primitives'
import { Collapsible } from './collapsible'
import { classes } from './classes'

export type ColorPickerProps = {
  value: string
  onValueChange(value: string): void
  /** A completed text or native swatch edit, suitable for committing a document transaction. */
  onValueCommit?(value: string): void
  label: string
  disabled?: boolean
  class?: string
}

function swatchHex(value: string) {
  const hex = value.match(/^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i)?.[1]
  if (!hex) return '#000000'
  return `#${hex.length < 5 ? [...hex.slice(0, 3)].map(part => part + part).join('') : hex.slice(0, 6)}`
}
function swatchValue(value: string, previous: string) {
  const hex = previous.match(/^#([\da-f]{4}|[\da-f]{8})$/i)?.[1]
  if (hex) return value + (hex.length === 4 ? hex[3]! + hex[3]! : hex.slice(6))
  const rgba = previous.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)(%)?\s*\)$/i)
  return rgba
    ? value +
        Math.round(Math.max(0, Math.min(1, Number(rgba[1]) / (rgba[2] ? 100 : 1))) * 255)
          .toString(16)
          .padStart(2, '0')
    : value
}

/** Host-defined CSS text and alpha are retained alongside the opaque native swatch. */
export function ColorPicker(props: ColorPickerProps) {
  let committed: string | undefined
  createEffect(
    () => props.value,
    () => {
      committed = undefined
    }
  )
  const commit = (value: string) => {
    if (!props.disabled && committed !== value) {
      committed = value
      props.onValueCommit?.(value)
    }
  }
  return (
    <div
      class={classes(
        'salp-color-picker flex flex-col gap-1.5 text-ui data-disabled:opacity-55 [&>span:first-child]:font-medium [&>span:first-child]:text-[var(--salp-text-highlighted)]',
        props.class
      )}
      role="group"
      aria-label={props.label}
      data-disabled={props.disabled ? '' : undefined}
    >
      <span>{props.label}</span>
      <span class="salp-color-picker-controls relative flex items-center gap-2">
        <span class="salp-color-swatch relative block size-8 shrink-0 overflow-hidden rounded-md border border-[var(--salp-border-accented)] bg-[repeating-conic-gradient(var(--salp-surface-muted)_0%_25%,var(--salp-surface)_0%_50%)] bg-size-[8px_8px] bg-center shadow-[var(--salp-shadow-sm)] has-focus-visible:bg-[var(--salp-state-focus)] has-focus-visible:shadow-[var(--salp-shadow-raised)] [&>input]:absolute [&>input]:inset-0 [&>input]:size-full [&>input]:cursor-pointer [&>input]:select-none [&>input]:opacity-0">
          <span
            class="salp-color-swatch-preview absolute inset-1 rounded-sm"
            style={{ background: props.value }}
          />
          <input
            type="color"
            aria-label={`${props.label} swatch`}
            value={swatchHex(props.value)}
            disabled={props.disabled}
            onInput={event => {
              if (!props.disabled)
                props.onValueChange(swatchValue(event.currentTarget.value, props.value))
            }}
            onChange={event => {
              if (!props.disabled) {
                const value = swatchValue(event.currentTarget.value, props.value)
                if (value !== props.value) props.onValueChange(value)
                commit(value)
              }
            }}
          />
        </span>
        <UiInput
          type="text"
          class="salp-input min-h-8 w-full min-w-0 select-text rounded-md border border-[var(--salp-border-accented)] bg-[var(--salp-surface)] px-2.5 py-1 font-mono text-ui leading-5 text-[var(--salp-text)] shadow-[var(--salp-shadow-sm)] outline-none focus:bg-[var(--salp-input-focus-surface)] focus:border-[var(--salp-input-focus-border)] focus:shadow-[var(--salp-shadow-raised)] disabled:opacity-55"
          aria-label={`${props.label} value`}
          value={props.value}
          disabled={props.disabled}
          spellcheck={false}
          onValueChange={value => {
            if (!props.disabled) {
              committed = undefined
              props.onValueChange(value)
            }
          }}
          onChange={event => {
            if (!props.disabled && event.currentTarget.value !== props.value)
              props.onValueChange(event.currentTarget.value)
          }}
          onBlur={event => commit(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit(event.currentTarget.value)
            }
          }}
        />
      </span>
    </div>
  )
}

export function ColorModeButton(props: {
  mode: 'light' | 'dark'
  onModeChange(mode: 'light' | 'dark'): void
}) {
  return (
    <ToolbarButton
      icon={props.mode === 'dark' ? 'sun' : 'moon'}
      label={`Use ${props.mode === 'dark' ? 'light' : 'dark'} theme`}
      variant="ghost"
      onClick={() => props.onModeChange(props.mode === 'dark' ? 'light' : 'dark')}
    />
  )
}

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

export type ChatReasoningProps = ParentProps<{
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

export { EmptyState } from './empty'
