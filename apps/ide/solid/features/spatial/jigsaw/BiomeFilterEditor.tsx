import { createMemo, For, Show } from 'solid-js'
import { Menu, Select, ToolbarButton, type MenuItem } from '@salplabs/ui'
import {
  BIOME_TAG_TEST,
  BIOME_TESTS,
  biomeTag,
  biomeTest,
  changeTest,
  isNegated,
  testKind,
  testName,
  type BiomeGroup,
  type BiomeMatch,
  type BiomeNode,
  type BiomeTest
} from '../../../../app/features/structure/jigsaw/biomeFilters'
import { BIOME_CHOICES } from '../../../../app/features/structure/jigsaw/jigsawSetup'
import { JigsawCombobox, JigsawNumber } from './JigsawFields'

const MATCHES: { value: BiomeMatch; label: string }[] = [
  { value: 'any_of', label: 'Any of these' },
  { value: 'all_of', label: 'All of these' },
  { value: 'none_of', label: 'None of these' }
]
const TAGS = BIOME_CHOICES.map(({ value, label }) => ({
  value,
  label: value,
  description: label,
  searchText: label
}))

/** What the "+" of a group offers besides a biome. */
export function biomeMenu(group: BiomeGroup, onChange: (group: BiomeGroup) => void): MenuItem[][] {
  const add = (node: BiomeNode) => onChange({ ...group, children: [...group.children, node] })
  return [
    BIOME_TESTS.map(test => ({
      id: test.value,
      label: test.label,
      onSelect: () =>
        add(
          biomeTest(
            test.value,
            test.value === BIOME_TAG_TEST
              ? 'overworld'
              : test.value === 'is_biome'
                ? 'plains'
                : test.kind === 'boolean'
                  ? true
                  : test.kind === 'number'
                    ? 0.5
                    : test.kind[0]
          )
        )
    })),
    MATCHES.map(match => ({
      id: match.value,
      label: `Group: ${match.label.toLowerCase()}`,
      onSelect: () => add({ kind: 'group', match: match.value, children: [biomeTag('overworld')] })
    }))
  ]
}

/** Conditions on the biome, and groups of them inside each other. */
export function BiomeFilterEditor(props: {
  value: BiomeGroup
  disabled: boolean
  onChange(value: BiomeGroup): void
  /** Set for a group inside another one. */
  onRemove?(): void
}) {
  const replace = (index: number, node: BiomeNode | null) => {
    const children = props.value.children.flatMap((child, at) =>
      at === index ? (node ? [node] : []) : [child]
    )
    // An emptied inner group says nothing.
    if (!children.length && props.onRemove) props.onRemove()
    else props.onChange({ ...props.value, children })
  }
  const taken = createMemo(() =>
    props.value.children.map(child =>
      child.kind === 'test' && testName(child) === BIOME_TAG_TEST ? child.raw.value : null
    )
  )
  return (
    <div role="group" aria-label="Biome conditions" class="space-y-1.5">
      <Show
        when={props.onRemove || props.value.children.length > 1 || props.value.match === 'none_of'}
      >
        <div class="flex items-center gap-1">
          <Select
            size="xs"
            class="min-w-0 flex-1"
            ariaLabel="Match"
            value={props.value.match}
            options={MATCHES}
            disabled={props.disabled}
            onValueChange={value => {
              const match = MATCHES.find(entry => entry.value === value)?.value
              if (match) props.onChange({ ...props.value, match })
            }}
          />
          <Show when={props.onRemove}>
            {remove => (
              <>
                <Menu
                  ariaLabel="Add to this group"
                  disabled={props.disabled}
                  groups={biomeMenu(props.value, props.onChange)}
                  renderTrigger={attributes => (
                    <ToolbarButton
                      {...attributes}
                      size="xs"
                      icon="plus"
                      label="Add to this group"
                      tooltip="Add"
                    />
                  )}
                />
                <ToolbarButton
                  size="xs"
                  icon="trash-2"
                  label="Remove this group"
                  tooltip="Remove"
                  disabled={props.disabled}
                  onClick={() => remove()()}
                />
              </>
            )}
          </Show>
        </div>
      </Show>
      <For each={props.value.children} keyed={false}>
        {(child, index) => (
          <Show
            when={child().kind === 'group' ? (child() as BiomeGroup) : null}
            fallback={
              <ConditionRow
                value={child() as BiomeTest}
                disabled={props.disabled}
                onChange={node => replace(index, node)}
              />
            }
          >
            {group => (
              <div class="border-l-2 border-[var(--salp-border)] ps-2">
                <BiomeFilterEditor
                  value={group()}
                  disabled={props.disabled}
                  onChange={node => replace(index, node)}
                  onRemove={() => replace(index, null)}
                />
              </div>
            )}
          </Show>
        )}
      </For>
      <Select
        size="xs"
        class="w-full"
        ariaLabel="Add a biome"
        placeholder="Add a biome…"
        value={null}
        options={BIOME_CHOICES.filter(choice => !taken().includes(choice.value))}
        disabled={props.disabled}
        onValueChange={value => {
          if (value)
            props.onChange({
              ...props.value,
              children: [...props.value.children, biomeTag(value)]
            })
        }}
      />
    </div>
  )
}

const OPERATORS = [
  { value: '==', label: 'is' },
  { value: '!=', label: 'is not' }
]
const COMPARISONS = [
  ...OPERATORS,
  { value: '<', label: 'below' },
  { value: '<=', label: 'at most' },
  { value: '>', label: 'above' },
  { value: '>=', label: 'at least' }
]
function ConditionRow(props: {
  value: BiomeTest
  disabled: boolean
  /** Null removes the condition. */
  onChange(value: BiomeTest | null): void
}) {
  const name = () => testName(props.value)
  const kind = () => testKind(name())
  const label = () => BIOME_TESTS.find(test => test.value === name())?.label ?? name()
  const shown = () => String(props.value.raw.value ?? '')
  const operator = () =>
    isNegated(props.value)
      ? '!='
      : ['=', 'equals'].includes(String(props.value.raw.operator))
        ? '=='
        : String(props.value.raw.operator ?? '==')
  const set = (value: unknown) => props.onChange(changeTest(props.value, { value }))
  const choices = () => {
    const current = kind()
    return Array.isArray(current) ? (current as readonly string[]) : null
  }
  return (
    <div class="space-y-1">
      <Show when={name() !== BIOME_TAG_TEST}>
        <p class="text-3xs text-[var(--salp-text-muted)]">{label()}</p>
      </Show>
      <div class="flex items-center gap-1">
        <Select
          size="xs"
          class="w-18 shrink-0"
          ariaLabel={`${label()} comparison`}
          value={operator()}
          options={kind() === 'number' ? COMPARISONS : OPERATORS}
          disabled={props.disabled}
          onValueChange={value => {
            if (value) props.onChange(changeTest(props.value, { operator: value }))
          }}
        />
        <Show when={name() === BIOME_TAG_TEST}>
          <JigsawCombobox
            hideLabel
            label={label()}
            value={shown()}
            options={
              TAGS.some(tag => tag.value === shown())
                ? TAGS
                : [{ value: shown(), label: shown() }, ...TAGS]
            }
            createLabel={query => `Use tag ${query.trim()}`}
            disabled={props.disabled}
            onCommit={value => {
              if (value && value !== shown()) set(value)
            }}
          />
        </Show>
        <Show when={name() !== BIOME_TAG_TEST && kind() === 'text'}>
          <JigsawCombobox
            hideLabel
            label={label()}
            value={shown()}
            options={shown() ? [shown()] : []}
            disabled={props.disabled}
            onCommit={value => {
              if (value && value !== shown()) set(value)
            }}
          />
        </Show>
        <Show when={kind() === 'number'}>
          <JigsawNumber
            hideLabel
            decimals
            label={label()}
            value={typeof props.value.raw.value === 'number' ? props.value.raw.value : null}
            disabled={props.disabled}
            onCommit={value => {
              if (value !== null) set(value)
            }}
          />
        </Show>
        <Show when={kind() === 'boolean' || choices()}>
          <Select
            size="xs"
            class="min-w-0 flex-1"
            ariaLabel={label()}
            value={shown() || 'true'}
            options={
              choices()?.map(value => ({ value, label: value })) ?? [
                { value: 'true', label: 'Yes' },
                { value: 'false', label: 'No' }
              ]
            }
            disabled={props.disabled}
            onValueChange={value => {
              if (value) set(choices() ? value : value === 'true')
            }}
          />
        </Show>
        <ToolbarButton
          size="xs"
          icon="x"
          label={`Remove ${shown() || label()}`}
          tooltip="Remove"
          disabled={props.disabled}
          onClick={() => props.onChange(null)}
        />
      </div>
    </div>
  )
}
