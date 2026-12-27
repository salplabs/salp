import { createUniqueId, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Button as UiButton } from '@ui-sdk/solid/button'
import { Input as UiInput } from '@ui-sdk/solid/input'
import { Icon } from '../primitives'
import { TooltipArea } from '../tooltip-area'
import { controlStyles as c } from '../controls.styles'
import { resolveControlSlots, type ControlChrome } from './shared'

export type TagsInputProps = ControlChrome & {
  value: readonly string[]
  onValueChange: (tags: string[]) => void
  query: string
  onQueryChange: (query: string) => void
  placeholder?: string
  leading?: JSX.Element
  trailing?: JSX.Element
  /** Set false to hide the default keyboard hint when help is provided for a group of fields. */
  description?: JSX.Element
  maxTags?: number
  validateTag?: (tag: string) => boolean
  inputRef?: (element: HTMLInputElement) => void
}

/** ui-sdk text entry and individually named removal buttons; no executable option markup. */
export function TagsInput(source: TagsInputProps) {
  const props = resolveControlSlots(source)
  const generatedId = createUniqueId()
  const id = () => props.id ?? `salp-tags-${generatedId}`
  let input: HTMLInputElement | undefined
  const editable = () => !props.disabled && !props.readOnly
  const remove = (index: number) => {
    if (!editable()) return
    props.onValueChange(props.value.filter((_, current) => current !== index))
    input?.focus({ preventScroll: true })
  }
  const commit = (text = props.query) => {
    if (!editable()) return false
    const tags = [...props.value]
    const pending: string[] = []
    for (const tag of text
      .split(',')
      .map(value => value.trim())
      .filter(Boolean)) {
      if (tags.includes(tag)) continue
      if (
        (props.maxTags !== undefined && tags.length >= props.maxTags) ||
        props.validateTag?.(tag) === false
      )
        pending.push(tag)
      else tags.push(tag)
    }
    if (tags.length === props.value.length) return false
    props.onValueChange(tags)
    props.onQueryChange(pending.join(', '))
    return true
  }
  const help = () =>
    source.description === false
      ? undefined
      : (props.description ??
        'Press Enter or comma to add a tag. Backspace removes the last tag when the input is empty.')
  const focusTag = (index: number) => {
    const button =
      input?.parentElement?.querySelectorAll<HTMLButtonElement>('.salp-tag-remove')[index]
    if (button && !button.disabled) button.focus({ preventScroll: true })
    else input?.focus({ preventScroll: true })
  }
  return (
    <div
      class={`${c.tags} ${props.class ?? ''}`}
      data-size={props.size ?? 'md'}
      data-disabled={props.disabled ? '' : undefined}
      data-readonly={props.readOnly ? '' : undefined}
      data-invalid={props.invalid || props.error ? '' : undefined}
    >
      <Show when={props.label}>
        <label class={c.label} for={id()}>
          {props.label}
        </label>
      </Show>
      <div class={c.tagsControl}>
        <Show when={props.leading}>
          <span class={c.leading} aria-hidden="true">
            {props.leading}
          </span>
        </Show>
        <ul
          class={`${c.tagsList} min-w-0 max-w-full`}
          aria-label={props.ariaLabel ? `${props.ariaLabel} tags` : 'Tags'}
        >
          <For each={props.value}>
            {(tag, index) => (
              <li class={`${c.tag} max-w-full`}>
                <TooltipArea content={tag} class="min-w-0 truncate">
                  {tag}
                </TooltipArea>
                <UiButton
                  class={`${c.tagRemove} shrink-0`}
                  aria-label={`Remove ${tag}`}
                  disabled={props.disabled || props.readOnly}
                  onClick={() => remove(index())}
                  onKeyDown={(event: KeyboardEvent) => {
                    if (!editable()) return
                    if (event.key === 'ArrowLeft' && index() > 0) {
                      event.preventDefault()
                      focusTag(index() - 1)
                    } else if (event.key === 'ArrowRight') {
                      event.preventDefault()
                      focusTag(index() + 1)
                    } else if (event.key === 'Backspace' || event.key === 'Delete') {
                      event.preventDefault()
                      remove(index())
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      input?.focus({ preventScroll: true })
                    }
                  }}
                >
                  <Icon name="x" />
                </UiButton>
                <Show when={props.name}>
                  <input type="hidden" name={props.name} value={tag} disabled={props.disabled} />
                </Show>
              </li>
            )}
          </For>
        </ul>
        <UiInput
          id={id()}
          ref={(element: HTMLInputElement) => {
            input = element
            props.inputRef?.(element)
          }}
          class={c.tagsEntry}
          value={props.query}
          aria-label={props.ariaLabel}
          aria-describedby={
            [help() ? `${id()}-help` : '', props.error ? `${id()}-error` : '']
              .filter(Boolean)
              .join(' ') || undefined
          }
          aria-invalid={props.invalid || props.error ? 'true' : undefined}
          placeholder={props.placeholder}
          disabled={props.disabled}
          readonly={props.readOnly}
          required={props.required && props.value.length === 0}
          onValueChange={(value, details) => {
            if (!editable()) return details.cancel()
            props.onQueryChange(value)
          }}
          onPaste={(event: ClipboardEvent & { currentTarget: HTMLInputElement }) => {
            const pasted = event.clipboardData?.getData('text/plain')
            if (!editable() || !pasted?.includes(',')) return
            event.preventDefault()
            const element = event.currentTarget
            const text =
              element.value.slice(0, element.selectionStart ?? element.value.length) +
              pasted +
              element.value.slice(element.selectionEnd ?? element.value.length)
            if (!commit(text)) props.onQueryChange(text)
          }}
          onKeyDown={(event: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
            if (event.isComposing || !editable()) return
            if ((event.key === 'Enter' || event.key === ',') && props.query.trim()) {
              event.preventDefault()
              commit()
            } else if (event.key === 'Backspace' && !props.query && props.value.length) {
              event.preventDefault()
              remove(props.value.length - 1)
            } else if (
              event.key === 'ArrowLeft' &&
              event.currentTarget.selectionStart === 0 &&
              event.currentTarget.selectionEnd === 0 &&
              props.value.length
            ) {
              event.preventDefault()
              focusTag(props.value.length - 1)
            } else if (event.key === 'Escape' && props.query) {
              event.preventDefault()
              props.onQueryChange('')
            }
          }}
        />
        <Show when={props.trailing}>
          <span class={c.trailing}>{props.trailing}</span>
        </Show>
      </div>
      <Show when={help()}>
        <p class={c.description} id={`${id()}-help`}>
          {help()}
        </p>
      </Show>
      <Show when={props.error}>
        <p class={c.error} id={`${id()}-error`}>
          {props.error}
        </p>
      </Show>
      <span class={c.srOnly} aria-live="polite">
        {props.value.length} tags
      </span>
    </div>
  )
}
