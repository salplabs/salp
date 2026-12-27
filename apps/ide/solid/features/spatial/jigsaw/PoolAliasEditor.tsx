import { createSignal, For, Match, Show, Switch, untrack } from 'solid-js'
import { ToolbarButton } from '@salpland/ui'
import {
  share,
  type AliasEntry,
  type AliasGroup,
  type PoolAlias
} from '../../../../app/features/structure/jigsaw/poolAliases'
import { toIdentifier } from '../../../../app/features/structure/jigsaw/jigsawSetup'
import { JigsawCombobox, JigsawNote, JigsawNumber, PoolField } from './JigsawFields'
import type { InspectorScope } from './inspectorModel'

const CARD = 'space-y-1.5 rounded-md border border-[var(--salp-border)] p-2'
const replaceAt = <T,>(items: readonly T[], index: number, value: T | null) =>
  items.flatMap((item, at) => (at === index ? (value === null ? [] : [value]) : [item]))

type EditorProps<T> = {
  scope: InspectorScope
  value: T
  disabled: boolean
  onChange(value: T): void
}

/** Names that stand for other pools: alone, or in options that are drawn together. */
export function PoolAliasEditor(
  props: EditorProps<readonly AliasEntry[]> & {
    /** Shows the row for a new name although there are others already. */
    adding: boolean
    onAdded(): void
  }
) {
  return (
    <div class="space-y-1.5">
      <For each={props.value} keyed={false}>
        {(entry, index) => {
          const change = (value: AliasEntry | null) =>
            props.onChange(replaceAt(props.value, index, value))
          return (
            <Switch
              fallback={
                <div class={`flex items-center gap-1 ${CARD}`}>
                  <span class="min-w-0 flex-1">
                    <JigsawNote>The game ignores this entry.</JigsawNote>
                  </span>
                  <RemoveButton
                    label="Remove entry"
                    disabled={props.disabled}
                    onClick={() => change(null)}
                  />
                </div>
              }
            >
              <Match when={entry().kind === 'alias' ? (entry() as PoolAlias) : null}>
                {alias => (
                  <AliasCard
                    scope={props.scope}
                    value={alias()}
                    disabled={props.disabled}
                    onChange={change}
                  />
                )}
              </Match>
              <Match when={entry().kind === 'group' ? (entry() as AliasGroup) : null}>
                {group => (
                  <GroupCard
                    scope={props.scope}
                    value={group()}
                    disabled={props.disabled}
                    onChange={change}
                  />
                )}
              </Match>
            </Switch>
          )
        }}
      </For>
      <Show when={props.adding}>
        <NewAlias
          scope={props.scope}
          disabled={props.disabled}
          onAdd={alias => {
            props.onChange([...props.value, alias])
            props.onAdded()
          }}
        />
      </Show>
    </div>
  )
}

function RemoveButton(props: { label: string; disabled: boolean; onClick(): void }) {
  return (
    <ToolbarButton
      size="xs"
      icon="trash-2"
      label={props.label}
      tooltip="Remove"
      disabled={props.disabled}
      onClick={() => props.onClick()}
    />
  )
}

/** Pools the connectors ask for but the pack does not have are likely names. */
function wantedPools(scope: InspectorScope) {
  const model = scope.editor.model()
  return [
    ...new Set(
      (model?.graph.templates ?? [])
        .flatMap(template => template.connectors.map(connector => connector.data.targetPool))
        .filter(pool => pool && !model!.pools.has(pool))
    )
  ]
}

function NameField(props: {
  scope: InspectorScope
  value: string
  disabled: boolean
  onCommit(value: string): void
}) {
  const identifier = (text: string) =>
    toIdentifier(text, untrack(() => props.scope).editor.namespace())
  return (
    <JigsawCombobox
      hideLabel
      label="Name"
      placeholder="Name, such as walls"
      value={props.value}
      options={[...new Set([props.value, ...wantedPools(props.scope)])].filter(Boolean)}
      createLabel={query => `Name it ${identifier(query)}`}
      disabled={props.disabled}
      onCommit={text => {
        const name = identifier(text)
        if (name && name !== props.value) props.onCommit(name)
      }}
    />
  )
}

function NewAlias(props: {
  scope: InspectorScope
  disabled: boolean
  onAdd(alias: PoolAlias): void
}) {
  const [name, setName] = createSignal('')
  return (
    <div role="group" aria-label="New alias" class={CARD}>
      <div class="flex">
        <NameField
          scope={props.scope}
          value={name()}
          disabled={props.disabled}
          onCommit={setName}
        />
      </div>
      <div class="flex">
        <PoolField
          adds
          hideLabel
          scope={props.scope}
          label="Stands for"
          placeholder="Stands for this pool…"
          value=""
          exclude={name()}
          disabled={props.disabled || !name()}
          onPick={pool => {
            if (pool) props.onAdd({ kind: 'alias', alias: name(), targets: [{ pool, weight: 1 }] })
          }}
        />
      </div>
    </div>
  )
}

function AliasCard(props: {
  scope: InspectorScope
  value: PoolAlias
  disabled: boolean
  onChange(value: PoolAlias | null): void
}) {
  const targets = (next: PoolAlias['targets']) =>
    props.onChange(next.length ? { ...props.value, targets: next } : null)
  return (
    <div role="group" aria-label={props.value.alias} class={CARD}>
      <div class="flex items-center gap-1">
        <NameField
          scope={props.scope}
          value={props.value.alias}
          disabled={props.disabled}
          onCommit={alias => props.onChange({ ...props.value, alias })}
        />
        <RemoveButton
          label={`Remove ${props.value.alias}`}
          disabled={props.disabled}
          onClick={() => props.onChange(null)}
        />
      </div>
      <JigsawNote>{props.value.targets.length > 1 ? 'stands for one of' : 'stands for'}</JigsawNote>
      <For each={props.value.targets} keyed={false}>
        {(target, index) => {
          const change = (value: Partial<{ pool: string; weight: number }> | null) =>
            targets(replaceAt(props.value.targets, index, value && { ...target(), ...value }))
          return (
            <div class="flex items-center gap-1">
              <PoolField
                hideLabel
                scope={props.scope}
                label={`Pool ${index + 1}`}
                value={target().pool}
                exclude={props.value.alias}
                disabled={props.disabled}
                onPick={pool => {
                  if (pool) change({ pool })
                }}
              />
              <Show when={props.value.targets.length > 1}>
                <WeightField
                  label={`Weight of ${target().pool}`}
                  value={target().weight}
                  share={share(target().weight, props.value.targets)}
                  disabled={props.disabled}
                  onCommit={weight => change({ weight })}
                />
                <ToolbarButton
                  size="xs"
                  icon="x"
                  label={`Remove ${target().pool}`}
                  tooltip="Remove"
                  disabled={props.disabled}
                  onClick={() => change(null)}
                />
              </Show>
            </div>
          )
        }}
      </For>
      <div class="flex">
        <PoolField
          adds
          hideLabel
          scope={props.scope}
          label="Add a pool to draw from"
          placeholder="Or another pool, at random…"
          value=""
          exclude={props.value.alias}
          disabled={props.disabled}
          onPick={pool => {
            if (pool) targets([...props.value.targets, { pool, weight: 1 }])
          }}
        />
      </div>
    </div>
  )
}

export function WeightField(props: {
  label: string
  value: number
  share: number
  min?: number
  disabled: boolean
  onCommit(value: number): void
}) {
  return (
    <>
      <span class="w-8 shrink-0 text-end text-3xs tabular-nums text-[var(--salp-text-muted)]">
        {`${props.share}%`}
      </span>
      <JigsawNumber
        hideLabel
        label={props.label}
        value={props.value}
        min={props.min ?? 0}
        class="w-16 shrink-0"
        disabled={props.disabled}
        onCommit={value => {
          if (value !== null) props.onCommit(Math.max(props.min ?? 0, value))
        }}
      />
    </>
  )
}

function GroupCard(props: {
  scope: InspectorScope
  value: AliasGroup
  disabled: boolean
  onChange(value: AliasGroup | null): void
}) {
  const [adding, setAdding] = createSignal<number | null>(null)
  const options = (next: AliasGroup['options']) =>
    props.onChange(next.length ? { ...props.value, options: next } : null)
  return (
    <div role="group" aria-label="Set of aliases" class={CARD}>
      <div class="flex items-center gap-1">
        <span class="min-w-0 flex-1 truncate text-2xs font-medium text-[var(--salp-text)]">
          One of these sets
        </span>
        <ToolbarButton
          size="xs"
          icon="plus"
          label="Add a set"
          tooltip="Add set"
          disabled={props.disabled}
          onClick={() => {
            // A copy: the sets usually name the same aliases and differ in their pools.
            const last = props.value.options.at(-1)
            options([...props.value.options, { weight: 1, aliases: last?.aliases ?? [] }])
          }}
        />
        <RemoveButton
          label="Remove all sets"
          disabled={props.disabled}
          onClick={() => props.onChange(null)}
        />
      </div>
      <For each={props.value.options} keyed={false}>
        {(option, index) => {
          const change = (value: Partial<AliasGroup['options'][number]> | null) =>
            options(replaceAt(props.value.options, index, value && { ...option(), ...value }))
          return (
            <div
              role="group"
              aria-label={`Set ${index + 1}`}
              class="space-y-1.5 border-l-2 border-[var(--salp-border)] ps-2"
            >
              <div class="flex items-center gap-1">
                <span class="min-w-0 flex-1 truncate text-2xs text-[var(--salp-text-muted)]">
                  {`Set ${index + 1}`}
                </span>
                <WeightField
                  label={`Weight of set ${index + 1}`}
                  value={option().weight}
                  share={share(option().weight, props.value.options)}
                  disabled={props.disabled}
                  onCommit={weight => change({ weight })}
                />
                <ToolbarButton
                  size="xs"
                  icon="plus"
                  label={`Add an alias to set ${index + 1}`}
                  tooltip="Add alias"
                  disabled={props.disabled}
                  onClick={() => setAdding(current => (current === index ? null : index))}
                />
                <RemoveButton
                  label={`Remove set ${index + 1}`}
                  disabled={props.disabled}
                  onClick={() => change(null)}
                />
              </div>
              <PoolAliasEditor
                scope={props.scope}
                value={option().aliases}
                disabled={props.disabled}
                adding={adding() === index || !option().aliases.length}
                onAdded={() => setAdding(null)}
                onChange={aliases => change({ aliases })}
              />
            </div>
          )
        }}
      </For>
    </div>
  )
}
