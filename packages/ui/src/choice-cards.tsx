import { classes } from './classes'
import { createUniqueId, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Checkbox, CheckboxGroup } from '@ui-sdk/solid/checkbox'
import { Radio, RadioGroup } from '@ui-sdk/solid/radio'
import { Badge, Icon, type Tone } from './primitives'
import { TONE } from './primitives.styles'

export type ChoiceCardOption = {
  value: string
  label: string
  description?: string
  icon?: string
  image?: string
  badge?: string
  tone?: Tone
  disabled?: boolean
}
type Common = {
  options: readonly ChoiceCardOption[]
  ariaLabel: string
  disabled?: boolean
  compact?: boolean
  columns?: 2 | 3 | 4
  class?: JSX.ClassValue
}
export type ChoiceCardsProps = Common &
  (
    | { multiple: true; value: readonly string[]; onValueChange(value: string[]): void }
    | { multiple?: false; value: string | null; onValueChange(value: string): void }
  )
const columns = {
  2: 'sm:grid-cols-2',
  3: 'sm:grid-cols-2 lg:grid-cols-3',
  4: 'sm:grid-cols-2 lg:grid-cols-4'
}

/** Accessible single- or multiple-choice cards for presets and rich options. */
export function ChoiceCards(props: ChoiceCardsProps) {
  const id = createUniqueId()
  const cardClass = () =>
    classes('salp-choice-cards grid min-w-0 gap-2.5', columns[props.columns ?? 2], props.class)
  const selected = (value: string) =>
    props.multiple ? props.value.includes(value) : props.value === value
  const card = (option: () => ChoiceCardOption, index: () => number) => (attributes: object) => (
    <button
      {...(attributes as JSX.ButtonHTMLAttributes<HTMLButtonElement>)}
      aria-label={option().label}
      aria-describedby={
        option().description && !props.compact ? `${id}-${index()}-description` : undefined
      }
      data-choice={option().value}
      data-selected={selected(option().value) ? '' : undefined}
      class="salp-choice-card group/choice relative flex min-w-0 cursor-pointer select-none items-start gap-3 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] p-3 pe-9 text-start text-[var(--salp-text)] transition-[background-color,box-shadow,border-color] hover:border-[var(--salp-border-accented)] hover:bg-[var(--salp-state-hover)] hover:shadow-[var(--salp-shadow-raised)] data-selected:border-[color-mix(in_srgb,var(--salp-accent)_70%,var(--salp-border))] data-selected:bg-[color-mix(in_srgb,var(--salp-accent)_5%,var(--salp-surface))] data-selected:shadow-[0_0_0_1px_color-mix(in_srgb,var(--salp-accent)_70%,transparent)] outline-none focus-visible:bg-[var(--salp-state-focus)] focus-visible:shadow-[var(--salp-shadow-raised)] disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
    >
      <span
        class={classes(
          'grid size-9 shrink-0 place-items-center overflow-hidden rounded-md bg-[color-mix(in_srgb,var(--salp-color)_10%,var(--salp-surface))] text-[var(--salp-color)]',
          TONE[option().tone ?? 'primary']
        )}
        aria-hidden="true"
      >
        <Show
          when={option().image}
          fallback={<Icon name={option().icon ?? 'circle-dot'} size={20} />}
        >
          {image => (
            <img src={image()} alt="" class="size-full object-cover [image-rendering:pixelated]" />
          )}
        </Show>
      </span>
      <span class="min-w-0 flex-1">
        <span class="flex flex-wrap items-center gap-1.5">
          <span class="text-sm font-medium text-[var(--salp-text-highlighted)]">
            {option().label}
          </span>
          <Show when={option().badge}>
            <Badge size="xs" tone={option().tone ?? 'primary'} label={option().badge} />
          </Show>
        </span>
        <Show when={option().description && !props.compact}>
          <span
            id={`${id}-${index()}-description`}
            class="mt-0.5 block text-xs leading-5 text-[var(--salp-text-muted)]"
          >
            {option().description}
          </span>
        </Show>
      </span>
      <span
        aria-hidden="true"
        class="absolute end-2.5 top-3 grid size-4 place-items-center rounded-full border border-[var(--salp-border)] text-transparent group-data-selected/choice:border-transparent group-data-selected/choice:bg-[var(--salp-accent)] group-data-selected/choice:text-[var(--salp-text-inverted)]"
      >
        <Icon name="check" size={12} />
      </span>
    </button>
  )
  return (
    <Show
      when={props.multiple}
      fallback={
        <RadioGroup
          aria-label={props.ariaLabel}
          value={props.multiple ? null : props.value}
          onValueChange={value => {
            if (!props.multiple && value !== null) props.onValueChange(value)
          }}
          disabled={props.disabled}
          loop
          class={cardClass()}
        >
          <For each={props.options} keyed={option => option.value}>
            {(option, index) => (
              <Radio
                value={option().value}
                disabled={option().disabled}
                render={card(option, index)}
              />
            )}
          </For>
        </RadioGroup>
      }
    >
      <CheckboxGroup
        aria-label={props.ariaLabel}
        value={props.multiple ? [...props.value] : []}
        onValueChange={value => {
          if (props.multiple) props.onValueChange(value)
        }}
        disabled={props.disabled}
        class={cardClass()}
      >
        <For each={props.options} keyed={option => option.value}>
          {(option, index) => (
            <Checkbox
              value={option().value}
              disabled={option().disabled}
              render={card(option, index)}
            />
          )}
        </For>
      </CheckboxGroup>
    </Show>
  )
}
