import { createEffect, createMemo, createSignal, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Input, Textarea, ToolbarButton } from '@salpland/ui'

interface SearchToolbarProps {
  text: string
  replacement: string
  status: string
  disabled: boolean
  replaceDisabled?: boolean
  readonly?: boolean
  invalid?: boolean
  error?: boolean
  /** Which field gets the focus with every new `request`. */
  focus?: 'search' | 'replace' | 'none'
  request?: number
  multiline?: boolean
  expanded?: boolean
  onExpandedChange?(open: boolean): void
  findLabel?: string
  replaceLabel?: string
  findOptions?: JSX.Element
  replaceOptions?: JSX.Element
  onText(value: string): void
  onReplacement(value: string): void
  onFind?(direction: -1 | 1): void
  onSelectAll?(): void
  onReplace(): void
  onReplaceAll(): void
  onClose(): void
  onKey?(event: KeyboardEvent): boolean
}

export function SearchToolbar(props: SearchToolbarProps) {
  let form: HTMLFormElement | undefined
  const [expanded, setExpanded] = createSignal(() => props.expanded ?? false)
  const replaceDisabled = () => props.disabled || props.replaceDisabled
  const canReplace = () => !props.readonly
  // A scalar key: every keystroke publishes a new model, but only a new open request may refocus and select.
  const focusKey = createMemo(() => `${props.request}:${props.focus ?? 'search'}`)
  createEffect(focusKey, key => {
    const target = key.split(':')[1]
    // Replace shortcuts reveal the replace row, as in VS Code; plain find leaves the user's choice alone.
    if (target === 'replace') setExpanded(true)
    // The replace row renders on the next flush, so focus after it.
    queueMicrotask(() => {
      const input = form?.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name=${target}]`)
      input?.focus({ preventScroll: true })
      input?.select()
    })
  })
  return (
    <form
      ref={element => {
        form = element
      }}
      aria-label="Find and replace in file"
      class="flex items-start gap-1 p-1.5 text-xs"
      onSubmit={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.isComposing) return
        if (props.onKey?.(event) || (!props.onKey && event.key === 'Escape')) {
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Escape' && !props.onKey) props.onClose()
        } else if (
          event.key === 'Enter' &&
          (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
        ) {
          if (event.target instanceof HTMLTextAreaElement && event.altKey) return
          event.preventDefault()
          // Match the toolbar: Enter is a no-op when the query is invalid or has no matches.
          if (props.disabled) return
          if (event.target.name === 'replace') {
            if (canReplace() && !replaceDisabled()) props.onReplace()
          } else props.onFind?.(event.shiftKey ? -1 : 1)
        }
      }}
    >
      <Show when={canReplace()}>
        <ToolbarButton
          icon={expanded() ? 'chevron-down' : 'chevron-right'}
          label={expanded() ? 'Hide replace' : 'Show replace'}
          size="xs"
          variant="ghost"
          class="mt-0.5 shrink-0"
          aria-expanded={expanded() ? 'true' : 'false'}
          onClick={() => {
            if (props.onExpandedChange) props.onExpandedChange(!expanded())
            else setExpanded(open => !open)
          }}
        />
      </Show>
      <div class="flex min-w-0 flex-1 flex-col gap-1">
        <div class="flex items-center gap-0.5">
          <SearchField
            multiline={props.multiline}
            value={props.text}
            onValueChange={props.onText}
            name="search"
            ariaLabel={props.findLabel ?? 'Find in file'}
            placeholder={props.findLabel ?? 'Find'}
            invalid={props.invalid}
            trailing={props.findOptions}
          />
          <Show when={props.onFind}>
            <span
              role="status"
              class={`min-w-14 shrink-0 px-1 text-center tabular-nums ${props.error ? 'text-[var(--salp-danger)]' : 'text-[var(--salp-text-muted)]'}`}
            >
              {props.status || 'No results'}
            </span>
            <ToolbarButton
              icon="arrow-up"
              label="Previous match"
              shortcuts={['Shift', 'Enter']}
              size="xs"
              variant="ghost"
              disabled={props.disabled}
              onClick={() => props.onFind?.(-1)}
            />
            <ToolbarButton
              icon="arrow-down"
              label="Next match"
              shortcuts={['Enter']}
              size="xs"
              variant="ghost"
              disabled={props.disabled}
              onClick={() => props.onFind?.(1)}
            />
          </Show>
          <Show when={props.onSelectAll}>
            <ToolbarButton
              icon="text-select"
              label="Select all"
              aria-label="Select all matches"
              shortcuts={['Alt', 'Enter']}
              size="xs"
              variant="ghost"
              disabled={props.disabled}
              onClick={() => props.onSelectAll?.()}
            />
          </Show>
          <ToolbarButton
            icon="x"
            label="Close"
            shortcuts={['Esc']}
            size="xs"
            variant="ghost"
            onClick={props.onClose}
          />
        </div>
        <Show when={canReplace() && expanded()}>
          <div class="flex items-center gap-0.5">
            <SearchField
              multiline={props.multiline}
              value={props.replacement}
              onValueChange={props.onReplacement}
              name="replace"
              ariaLabel="Replace with"
              placeholder="Replace"
            />
            {props.replaceOptions}
            <ToolbarButton
              icon="replace"
              label={props.replaceLabel ?? 'Replace'}
              aria-label={props.replaceLabel ?? 'Replace'}
              shortcuts={['Enter']}
              size="xs"
              variant="ghost"
              disabled={replaceDisabled()}
              onClick={props.onReplace}
            />
            <ToolbarButton
              icon="replace-all"
              label="Replace all"
              aria-label="Replace all"
              size="xs"
              variant="ghost"
              disabled={replaceDisabled()}
              onClick={props.onReplaceAll}
            />
          </div>
        </Show>
      </div>
    </form>
  )
}

function SearchField(props: {
  multiline?: boolean
  name: string
  ariaLabel: string
  placeholder: string
  value: string
  invalid?: boolean
  trailing?: JSX.Element
  onValueChange(value: string): void
}) {
  return (
    <Show
      when={props.multiline}
      fallback={
        <Input {...props} size="sm" class="min-w-0 flex-1" inputProps={{ spellcheck: false }} />
      }
    >
      <Textarea
        {...props}
        rows={1}
        maxRows={4}
        autoResize
        size="sm"
        class="min-w-0 flex-1"
        // As high as an input until there is more than one line.
        inputProps={{
          spellcheck: false,
          class: 'min-h-[var(--control-height)]! resize-none! py-1!'
        }}
      />
    </Show>
  )
}
