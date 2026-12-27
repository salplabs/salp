import { createSignal, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Combobox,
  InspectorSection,
  NumberScrubField,
  PropertyRow,
  Select,
  type SelectOption
} from '@salpland/ui'
import { toIdentifier } from '../../../../app/features/structure/jigsaw/jigsawSetup'
import { useObservedValue } from '../../../utils/useObservedValue'
import { poolItems, type InspectorScope } from './inspectorModel'

/** A label beside its control, with an optional line that explains it. */
export function JigsawRow(props: { label: string; description?: string; children: JSX.Element }) {
  return (
    <div class="space-y-0.5">
      <PropertyRow label={props.label} class="grid-cols-[6.25rem_minmax(0,1fr)]!">
        {props.children}
      </PropertyRow>
      <Show when={props.description}>
        <JigsawNote>{props.description}</JigsawNote>
      </Show>
    </div>
  )
}
export function JigsawNote(props: { children: JSX.Element }) {
  return <p class="text-3xs leading-4 text-[var(--salp-text-muted)]">{props.children}</p>
}

/** A dense section that stays open or closed while the selection moves on. */
export function JigsawSection(props: {
  scope: InspectorScope
  label: string
  icon: string
  /** What the section says, readable while it is closed. */
  meta?: JSX.Element
  description?: string
  defaultOpen?: boolean
  actions?: JSX.Element
  children: JSX.Element
}) {
  const { sections } = untrack(() => props.scope)
  return (
    <InspectorSection
      label={props.label}
      icon={props.icon}
      meta={props.meta}
      description={props.description}
      density="dense"
      collapsible
      open={sections.open(props.label) ?? props.defaultOpen ?? true}
      onOpenChange={open => sections.setOpen(props.label, open)}
      actions={props.actions}
    >
      {props.children}
    </InspectorSection>
  )
}

/** One of a few named values. */
export function JigsawSelect(props: {
  label: string
  value: string | null
  options: readonly SelectOption[]
  onValueChange(value: string | null): void
  description?: string
  placeholder?: string
  disabled?: boolean
  clearable?: boolean
}) {
  return (
    <JigsawRow label={props.label} description={props.description}>
      <Select
        size="xs"
        class="min-w-0 flex-1"
        ariaLabel={props.label}
        value={props.value}
        options={props.options}
        placeholder={props.placeholder}
        clearable={props.clearable}
        disabled={props.disabled}
        onValueChange={props.onValueChange}
      />
    </JigsawRow>
  )
}

/** Field drafts never write project files until a completed edit or scrub gesture. */
export function JigsawNumber(props: {
  label: string
  value: number | null
  onCommit(value: number | null): void
  disabled?: boolean
  min?: number
  max?: number
  description?: string
  placeholder?: string
  class?: string
  unit?: string
  /** Keep a fraction; most jigsaw numbers count blocks. */
  decimals?: boolean
  /** For rows that name the value another way. */
  hideLabel?: boolean
}) {
  const [draft, setDraft] = createSignal<number | null>(null, { ownedWrite: true })
  let current: number | null = null
  let requested: number | null | undefined
  useObservedValue(
    () => props.value,
    value => {
      current = value
      requested = undefined
      setDraft(value)
    }
  )
  const commit = () => {
    if (props.disabled || current === props.value || current === requested) return
    requested = current
    props.onCommit(current === null || props.decimals ? current : Math.trunc(current))
  }
  const control = () => (
    <div
      class={props.class ?? 'min-w-0 flex-1'}
      onFocusOut={event => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        )
          commit()
      }}
      onKeyDown={event => {
        if (event.key === 'Enter') {
          event.preventDefault()
          commit()
        }
      }}
    >
      <NumberScrubField
        size="xs"
        class="w-full"
        ariaLabel={props.label}
        value={draft()}
        onValueChange={value => {
          current = value
          setDraft(value)
        }}
        onClear={() => {
          current = null
          setDraft(null)
        }}
        min={props.min}
        max={props.max}
        unit={props.unit}
        placeholder={props.placeholder}
        disabled={props.disabled}
        onScrubEnd={(value, cancelled) => {
          if (!cancelled) {
            current = value
            commit()
          }
        }}
      />
    </div>
  )
  return (
    <Show when={!props.hideLabel} fallback={control()}>
      <JigsawRow label={props.label} description={props.description}>
        {control()}
      </JigsawRow>
    </Show>
  )
}
/** A value picked from suggestions, or typed when it is none of them. */
export function JigsawCombobox(props: {
  label: string
  value: string
  options: readonly (string | SelectOption)[]
  onCommit(value: string): void
  /** For rows that name the value another way. */
  hideLabel?: boolean
  /** The field adds to a list, so it is empty again after every choice. */
  adds?: boolean
  /** Names what choosing unlisted text does; it is kept as typed without one. */
  createLabel?(query: string): string
  description?: string
  placeholder?: string
  disabled?: boolean
  clearable?: boolean
  /** Thousands of options, such as blocks: only the visible ones are mounted. */
  long?: boolean
}) {
  const [query, setQuery] = createSignal('')
  const shown = () => {
    const option = props.options.find(
      option => typeof option !== 'string' && option.value === props.value
    )
    return typeof option === 'object' ? option.label : props.value
  }
  useObservedValue(shown, setQuery)
  const commit = (value: string) => {
    props.onCommit(value)
    if (props.adds) setQuery('')
  }
  const control = () => (
    <Combobox
      size="xs"
      class="min-w-0 flex-1"
      ariaLabel={props.label}
      value={props.value || null}
      options={props.options.map(option =>
        typeof option === 'string' ? { label: option, value: option } : option
      )}
      query={query()}
      onQueryChange={setQuery}
      placeholder={props.placeholder}
      clearable={props.clearable}
      disabled={props.disabled}
      virtualization={props.long ? { rowHeight: 28, maxHeight: 280 } : undefined}
      createLabel={props.createLabel}
      onValueChange={value => commit(value ?? '')}
      onCreate={value => commit(value.trim())}
    />
  )
  return (
    <Show when={!props.hideLabel} fallback={control()}>
      <JigsawRow label={props.label} description={props.description}>
        {control()}
      </JigsawRow>
    </Show>
  )
}

/** A pool of the pack, or a new one made by typing its name. */
export function PoolField(props: {
  scope: InspectorScope
  label: string
  value: string
  onPick(identifier: string): void
  exclude?: string
  description?: string
  placeholder?: string
  disabled?: boolean
  clearable?: boolean
  hideLabel?: boolean
  adds?: boolean
}) {
  const e = untrack(() => props.scope.editor)
  const identifier = (text: string) => toIdentifier(text, e.namespace())
  const pick = async (text: string) => {
    if (!text) return props.onPick('')
    const known = poolItems(e).some(item => item.value === text)
    const pool = known ? text : identifier(text)
    // The new pool must exist before anything names it; the caller's edit follows it.
    if (!known && !e.model()?.pools.has(pool))
      if (!(await e.createPool(pool, undefined, { select: false }))) return
    props.onPick(pool)
  }
  return (
    <JigsawCombobox
      label={props.label}
      value={props.value}
      options={poolItems(e).filter(item => item.value !== props.exclude)}
      createLabel={query =>
        `${e.model()?.pools.has(identifier(query)) ? 'Use' : 'New pool'} ${identifier(query)}`
      }
      description={props.description}
      placeholder={props.placeholder ?? 'Choose, or type a new name'}
      disabled={props.disabled}
      clearable={props.clearable}
      hideLabel={props.hideLabel}
      adds={props.adds}
      onCommit={text => props.scope.write(() => pick(text))}
    />
  )
}

/** The block a connector leaves behind. */
export function TurnsIntoField(props: {
  scope: InspectorScope
  value: string
  onCommit(value: string): void
  disabled?: boolean
}) {
  return (
    <JigsawCombobox
      long
      label="Turns into"
      value={props.value || 'minecraft:air'}
      options={props.scope.blocks?.() ?? []}
      description="The block left behind after generation."
      disabled={props.disabled}
      onCommit={value => props.onCommit(value || 'minecraft:air')}
    />
  )
}
