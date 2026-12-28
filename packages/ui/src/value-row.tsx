import { createSignal, createUniqueId, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Collapsible } from './collapsible'
import { SettingRow } from './settings'
import { classes } from './classes'

export type ValueRowProps = {
  label: string
  /** One muted line under the label, such as where the value comes from. */
  description?: string
  /** The value differs from where it started: a marker, and `changedLabel` for screen readers. */
  changed?: boolean
  /** Read after the label when changed, such as `changed from 20`. */
  changedLabel?: string
  /** The control that edits the value; name it with its own aria-label. */
  control: JSX.Element
  error?: JSX.Element
  /** Puts the value back; offered while `changed`. */
  onReset?: () => void
  /** The reset action's accessible name, such as `Reset Health to 20`. */
  resetLabel?: string
  /** The reset action's short hint. Defaults to `Reset`. */
  resetTooltip?: string
  resetIcon?: string
  disabled?: boolean
  /** `nested` is a quieter row inside another row's overrides. */
  density?: 'default' | 'nested'
  /** Per-scope rows (more ValueRows), behind a disclosure labelled `overridesLabel`. */
  overrides?: JSX.Element
  overridesLabel?: JSX.Element
  overridesOpen?: boolean
  onOverridesOpenChange?: (open: boolean) => void
  class?: string
}

/**
 * One editable value: a compact {@link SettingRow} (label, control, a changed
 * marker with reset, an inline error) with optional overrides (the same value
 * per scope) behind a disclosure.
 */
export function ValueRow(props: ValueRowProps) {
  const [open, setOpen] = createSignal(false)
  return (
    <SettingRow
      label={props.label}
      description={props.description}
      modified={props.changed}
      modifiedLabel={props.changedLabel}
      onReset={props.onReset}
      resetLabel={props.resetLabel ?? `Reset ${props.label}`}
      resetTooltip={props.resetTooltip}
      resetIcon={props.resetIcon}
      error={props.error}
      disabled={props.disabled}
      density={props.density === 'nested' ? 'nested' : 'compact'}
      class={props.class}
      footer={
        <Show when={props.overrides}>
          <Collapsible
            label={props.overridesLabel ?? 'Per scope'}
            open={props.overridesOpen ?? open()}
            onOpenChange={next => {
              setOpen(next)
              props.onOverridesOpenChange?.(next)
            }}
            density="compact"
            padding="none"
            class="ps-2"
          >
            <div class="flex flex-col gap-1 py-1" data-slot="overrides">
              {props.overrides}
            </div>
          </Collapsible>
        </Show>
      }
    >
      {props.control}
    </SettingRow>
  )
}

export type ValueGroupProps = {
  /** The section's name, such as `Combat`. */
  title: JSX.Element
  children: JSX.Element
  class?: string
}

/** A titled group of ValueRows in one bordered list. */
export function ValueGroup(props: ValueGroupProps) {
  const id = `salp-value-group-${createUniqueId()}`
  return (
    <div role="group" aria-labelledby={id} class={classes('flex flex-col gap-1', props.class)}>
      <h3
        id={id}
        class="px-1 text-2xs font-semibold uppercase tracking-wide text-[var(--salp-text-dimmed)]"
      >
        {props.title}
      </h3>
      <div class="divide-y divide-[var(--salp-divider-color)] rounded-lg border border-[var(--salp-divider-color)]">
        {props.children}
      </div>
    </div>
  )
}
