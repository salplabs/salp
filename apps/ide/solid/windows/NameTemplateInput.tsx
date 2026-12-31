import { flush, For, Show } from 'solid-js'
import { Button, Input } from '@salplabs/ui'
import type { NamePlaceholder } from '~/shared/profileEdits'

const LABELS: Record<NamePlaceholder, string> = {
  project: 'Project',
  pack: 'Pack',
  packType: 'Type',
  profile: 'Profile',
  label: 'Label',
  world: 'World',
  version: 'Version'
}

/** `text` put into `value` between `start` and `end`, set apart from what precedes it. */
export function insertPlaceholder(
  value: string,
  start: number,
  end: number,
  text: string,
  separator: string
): { value: string; caret: number } {
  const before = value.slice(0, start)
  const joined = before && !/[-_./\s([]$/.test(before) ? `${before}${separator}` : before
  return { value: `${joined}${text}${value.slice(end)}`, caret: joined.length + text.length }
}

/** A name template with its placeholders to insert and the names it makes. */
export function NameTemplateInput(props: {
  label?: string
  ariaLabel: string
  value: string
  /** What names look like without a template. */
  placeholder: string
  /** The placeholders that have a value here. */
  placeholders: readonly NamePlaceholder[]
  /** Goes before an inserted placeholder. */
  separator: string
  /** The names it makes, `from` saying of what. */
  names: readonly { from?: string; name: string }[]
  onValueChange(value: string): void
}) {
  let input: HTMLInputElement | undefined
  const insert = (placeholder: NamePlaceholder) => {
    const focused = !!input && input.ownerDocument.activeElement === input
    // Without a caret it goes at the end.
    const caret = (position: number | null | undefined) =>
      focused ? (position ?? props.value.length) : props.value.length
    const next = insertPlaceholder(
      props.value,
      caret(input?.selectionStart),
      caret(input?.selectionEnd),
      `[${placeholder}]`,
      props.separator
    )
    props.onValueChange(next.value)
    // The field shows the new value before its caret moves behind the insert.
    flush()
    input?.focus({ preventScroll: true })
    input?.setSelectionRange(next.caret, next.caret)
  }
  const clash = () => new Set(props.names.map(({ name }) => name)).size < props.names.length
  return (
    <div class="flex w-full min-w-0 flex-col gap-1.5">
      <Input
        label={props.label}
        ariaLabel={props.ariaLabel}
        size="sm"
        placeholder={props.placeholder}
        value={props.value}
        inputRef={element => (input = element)}
        onValueChange={value => props.onValueChange(value)}
      />
      <div class="flex flex-wrap gap-1" role="group" aria-label={`Insert into ${props.ariaLabel}`}>
        <For each={props.placeholders}>
          {placeholder => (
            <Button
              size="xs"
              variant="outline"
              aria-label={`Insert ${LABELS[placeholder]}`}
              onPointerDown={(event: PointerEvent) => event.preventDefault()}
              onClick={() => insert(placeholder)}
            >
              {LABELS[placeholder]}
            </Button>
          )}
        </For>
      </div>
      <Show when={props.names.length}>
        <ul
          aria-label={`${props.ariaLabel} preview`}
          class="flex flex-col gap-0.5 text-xs break-all text-[var(--salp-text-muted)]"
        >
          <For each={props.names} keyed={false}>
            {item => (
              <li>
                <Show when={item().from}>{from => <>{from()} → </>}</Show>
                <span class="font-mono text-[var(--salp-text)]">{item().name}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={clash()}>
        <p class="text-xs text-[var(--salp-warning)]">
          Two packs get the same name. Insert Pack or Type to tell them apart.
        </p>
      </Show>
    </div>
  )
}
