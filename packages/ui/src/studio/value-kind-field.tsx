import type { JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'
import { TooltipArea } from '../tooltip-area'
import { ToolbarToggleButton } from '../toolbar'
import { SegmentedControl } from './segmented-control'
import { classes } from '../classes'

export type ValueKindOption<T extends string> = {
  value: T
  label: string
  icon: string
  /** Why this kind does nothing here; the option is off and the reason is shown. */
  refusal?: string | null
}

export type ValueKindFieldProps<T extends string> = {
  label: string
  kind: T
  kinds: readonly ValueKindOption<T>[]
  onKindChange(kind: T): void
  /** The strip under the row, where the kind is chosen. */
  open: boolean
  onOpenChange(open: boolean): void
  /** One or more rows of fields for the current kind. */
  children: JSX.Element
  /** Put the fields under the label, for rows that need the full width. */
  wide?: boolean
  /** Always visible below the fields, such as a small plot. */
  preview?: JSX.Element
  /** Short sentences in the strip, such as when the value is read. */
  notes?: readonly string[]
  /** What the value writes into the source. */
  writes?: string | null
  /** Extra settings of the current kind, in the strip. */
  settings?: JSX.Element
  /** Buttons at the end of the strip, such as Remove. */
  actions?: JSX.Element
  error?: string | null
  /** The value is the default, not something the author wrote. */
  implied?: boolean
  readOnly?: boolean
}

/**
 * A value that can be written in several ways. The row shows the fields of the
 * current kind; the button at its end opens a strip to choose another kind.
 */
export function ValueKindField<T extends string>(props: ValueKindFieldProps<T>) {
  const current = () => props.kinds.find(entry => entry.value === props.kind)
  const refusals = () => [
    ...new Set(props.kinds.flatMap(entry => (entry.refusal ? [entry.refusal] : [])))
  ]
  return (
    <div data-slot="value-kind-field" role="group" aria-label={props.label} class="min-w-0">
      <div class="grid min-w-0 grid-cols-[4.5rem_minmax(0,1fr)_auto] items-start gap-x-1.5">
        <TooltipArea
          class={classes(
            'truncate text-2xs leading-6 text-[var(--salp-text-muted)]',
            props.wide && 'col-span-2'
          )}
          content={props.implied ? `${props.label} (Default)` : props.label}
        >
          {props.label}
        </TooltipArea>
        <div
          class={classes(
            'flex min-w-0 flex-col gap-1',
            props.wide && 'order-last col-span-3',
            props.implied && 'opacity-60'
          )}
        >
          {props.children}
          {props.preview}
        </div>
        <ToolbarToggleButton
          label={`${props.label}: ${current()?.label ?? props.kind}`}
          tooltip={current()?.label ?? 'Value kind'}
          icon={current()?.icon ?? 'settings-2'}
          size="xs"
          pressed={props.open}
          onPressedChange={open => props.onOpenChange(open)}
        />
      </div>
      <Show when={props.error}>
        {message => (
          <p role="alert" class="mt-0.5 text-3xs text-[var(--salp-danger)]">
            {message()}
          </p>
        )}
      </Show>
      <Show when={props.open}>
        <div
          data-slot="value-kind-strip"
          class="mt-1 flex min-w-0 flex-col gap-1.5 rounded-md border border-[var(--salp-border)] bg-[var(--salp-surface-muted)]/40 p-1.5"
        >
          <SegmentedControl
            label={`${props.label} kind`}
            value={props.kind}
            options={props.kinds.map(entry => ({
              value: entry.value,
              label: entry.label,
              disabled: !!entry.refusal && entry.value !== props.kind
            }))}
            disabled={props.readOnly}
            onValueChange={kind => props.onKindChange(kind)}
          />
          {props.settings}
          <div class="space-y-0.5 text-3xs leading-4 text-[var(--salp-text-muted)]">
            <For each={props.notes ?? []}>{note => <p>{note}</p>}</For>
            <For each={refusals().filter(reason => !props.notes?.includes(reason))}>
              {reason => <p>{reason}</p>}
            </For>
            <Show when={props.writes}>
              {text => (
                <p class="min-w-0 break-words">
                  Writes <code class="font-mono text-[var(--salp-text)]">{text()}</code>
                </p>
              )}
            </Show>
          </div>
          <Show when={props.actions}>
            <div class="flex flex-wrap items-center gap-1">{props.actions}</div>
          </Show>
        </div>
      </Show>
    </div>
  )
}
