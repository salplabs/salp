import type { JSX } from '@solidjs/web'
import { createMemo, createSignal, createUniqueId, For, Show } from 'solid-js'
import {
  Tooltip,
  Badge,
  Button,
  Icon,
  InspectorSection,
  ReorderHandle,
  ReorderItem,
  ReorderList,
  Select,
  ToolbarButton
} from '@salpland/ui'
import { bonePatternMatcher } from '@salpland/model-viewer/core'
import {
  canMoveBoneRules,
  renderControllerEdits,
  type BoneRule,
  type BoneRuleEdits,
  type RenderControllerRuleKey
} from '@salpland/editor-model'
import { ModelExpressionField } from './ModelExpressionField'
import { IdentifierField } from './ModelIdentifierField'
import { NameField } from './ModelLookCard'
import {
  definedAs,
  resourceName,
  resourceOptions,
  type LookCard,
  type LookController
} from './ModelLookShared'

type Option = { value: string; label: string }

/**
 * A list of bone rules as a Look card shows it: a render controller's
 * `materials` or `part_visibility`, or a block's `bone_visibility`.
 */
export type LookRuleList = {
  label: string
  icon: string
  /** One rule, in labels (`visibility rule`). */
  noun: string
  description: string
  /** Placeholder for a new rule's bones. */
  placeholder: string
  /** The rules as the game reads them now. */
  rules: () => BoneRule[]
  /** Whether they can be reordered as written now. */
  movable: () => boolean
  edits: BoneRuleEdits
  /** A value is a condition (shown or hidden now) or one of `options`. */
  value:
    | { kind: 'condition' }
    | {
        kind: 'pick'
        /** What a value is (`Material`). */
        label: string
        options: () => Option[]
        describe?: (value: string) => string
      }
}

/**
 * Of the bones each rule matches, those it decides: in `ordered` rules no
 * later rule matches them, as later rules win.
 */
export function ruleReach(rules: readonly BoneRule[], bones: readonly string[], ordered = true) {
  const matchers = rules.map(rule => bonePatternMatcher(rule.pattern))
  return rules.map((_, index) => {
    const matched = bones.filter(bone => matchers[index]!.test(bone))
    const decided = ordered
      ? matched.filter(bone => !matchers.slice(index + 1).some(matcher => matcher.test(bone)))
      : matched
    return { matched: matched.length, decided: decided.length }
  })
}

const RENDER_CONTROLLER_RULES: Record<
  RenderControllerRuleKey,
  Pick<LookRuleList, 'label' | 'icon' | 'noun' | 'description'>
> = {
  materials: {
    label: 'Materials',
    icon: 'palette',
    noun: 'material rule',
    description: 'The last matching rule wins.'
  },
  part_visibility: {
    label: 'Visible parts',
    icon: 'eye-off',
    noun: 'visibility rule',
    description: 'The last matching rule wins.'
  }
}

/** A render controller's `materials` or `part_visibility` as a rule list. */
export function renderControllerRules(
  look: LookController,
  key: RenderControllerRuleKey
): LookRuleList {
  const rules = () => (key === 'materials' ? look.model().materials : look.model().partVisibility)
  return {
    ...RENDER_CONTROLLER_RULES[key],
    placeholder: 'leg*',
    rules,
    movable: () => canMoveBoneRules(look.controller()[key]),
    edits: renderControllerEdits(look.id).rules(key),
    value:
      key === 'materials'
        ? {
            kind: 'pick',
            label: 'Material',
            options: () => resourceOptions('Material', look.materials()),
            describe: value => String(definedAs(look.materials(), resourceName(value)) ?? value)
          }
        : { kind: 'condition' }
  }
}

/**
 * A list of bone rules: edit each pattern and value, reorder (when the
 * order matters), add and remove them. Pointing at a rule outlines the bones
 * it matches; each says how many it decides, since a later rule matching
 * the same bone wins.
 */
export function ModelLookRules(props: { card: LookCard; list: LookRuleList }) {
  const list = () => props.list
  const exposed = () => props.card.preview.exposed
  const bonesList = `bones-${createUniqueId()}`
  const keyed = () =>
    list()
      .rules()
      .map((rule, index) => ({ key: `${index}:${rule.pattern}`, index, rule }))
  const reach = createMemo(() =>
    ruleReach(list().rules(), props.card.bones(), list().edits.ordered)
  )
  const movable = () => list().edits.ordered && list().movable()
  const options = () => {
    const value = list().value
    return value.kind === 'pick' ? value.options() : []
  }
  const [pattern, setPattern] = createSignal('')
  const add = (typed = pattern()) => {
    const next = typed.trim()
    if (!next) return
    const value = list().value.kind === 'pick' ? (options()[0]?.value ?? '') : 'true'
    props.card.change(text => list().edits.add(text, next, value))
    setPattern('')
  }
  const editable = () => props.card.editable()

  return (
    <Show when={list().rules().length || editable()}>
      <InspectorSection
        label={list().label}
        icon={list().icon}
        density="dense"
        collapsible
        description={list().description}
      >
        <datalist id={bonesList}>
          <For each={props.card.bones()}>{bone => <option value={bone} />}</For>
        </datalist>
        <ReorderList
          aria-label={`${list().label} of ${props.card.id}`}
          value={keyed().map(item => item.key)}
          disabled={!editable() || !movable()}
          itemLabel={key => keyed().find(item => item.key === key)?.rule.pattern}
          onValueChange={(_next, moved) =>
            props.card.change(text => list().edits.move(text, moved.from, moved.to))
          }
          class="flex flex-col gap-0.5"
        >
          {key => {
            // A removed row reads what it last showed until it leaves.
            let last: ReturnType<typeof keyed>[number] | undefined
            const item = () => (last = keyed().find(entry => entry.key === key) ?? last)!
            const decided = () => reach()[item().index] ?? { matched: 0, decided: 0 }
            const shown = () => props.card.truth(item().rule.value)
            const value = () => list().value
            const reachLabel = () =>
              decided().matched === 0
                ? 'No bones'
                : decided().decided === 0
                  ? 'Overridden'
                  : `${decided().decided} ${decided().decided === 1 ? 'bone' : 'bones'}`
            const hint = () => {
              const current = value()
              return current.kind === 'pick' ? current.describe?.(item().rule.value) : undefined
            }
            const label = (what: string) => `${what} of ${list().noun} ${item().index + 1}`
            return (
              <ReorderItem
                value={key}
                aria-label={`${list().noun} ${item().rule.pattern}`}
                class="salp-hover-scope flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 hover:bg-[var(--salp-state-hover)] data-[dragging]:opacity-60"
                onPointerEnter={() => exposed().highlightBones(item().rule.pattern)}
                onPointerLeave={() => exposed().highlightBones(null)}
              >
                <Show when={editable() && movable()}>
                  <ReorderHandle
                    value={key}
                    aria-label={`Move ${list().noun} ${item().index + 1}`}
                    class="flex size-5 shrink-0 cursor-grab items-center justify-center text-[var(--salp-text-dimmed)]"
                  >
                    <Icon name="grip-vertical" size="xs" />
                  </ReorderHandle>
                </Show>
                <NameField
                  label={label('Bones')}
                  value={item().rule.pattern}
                  list={bonesList}
                  disabled={!editable()}
                  onCommit={next =>
                    props.card.change(text => list().edits.setPattern(text, item().index, next))
                  }
                />
                <div class="min-w-0 flex-1">
                  <Show
                    when={value().kind === 'pick'}
                    fallback={
                      <ModelExpressionField
                        label={label('Condition')}
                        identity={`${props.card.id}.${list().noun}.${item().index}`}
                        value={item().rule.value}
                        filePath={props.card.filePath()}
                        disabled={!editable()}
                        onCommit={next =>
                          props.card.change(text =>
                            list().edits.setValue(text, item().index, next || 'true')
                          )
                        }
                      />
                    }
                  >
                    <Select
                      ariaLabel={label(
                        value().kind === 'pick' ? (value() as { label: string }).label : ''
                      )}
                      size="xs"
                      class="w-full"
                      disabled={!editable()}
                      value={item().rule.value}
                      options={[
                        ...options(),
                        ...(options().some(option => option.value === item().rule.value)
                          ? []
                          : [{ value: item().rule.value, label: item().rule.value }])
                      ]}
                      onValueChange={next => {
                        if (next && next !== item().rule.value)
                          props.card.change(text => list().edits.setValue(text, item().index, next))
                      }}
                    />
                  </Show>
                </div>
                <Show when={value().kind === 'condition'}>
                  <Badge
                    size="xs"
                    variant="soft"
                    tone={shown() === null ? 'danger' : shown() ? 'success' : 'default'}
                    label={shown() === null ? 'Error' : shown() ? 'Shown' : 'Hidden'}
                  />
                </Show>
                <Show when={props.card.bones().length}>
                  <Tooltip
                    type="description"
                    content={hint()}
                    disabled={!hint()}
                    trigger={attributes => (
                      <span
                        {...(attributes as JSX.HTMLAttributes<HTMLSpanElement>)}
                        role="img"
                        aria-label={reachLabel()}
                        tabindex={hint() ? 0 : undefined}
                        class="shrink-0 text-3xs tabular-nums text-[var(--salp-text-dimmed)]"
                      >
                        {reachLabel()}
                      </span>
                    )}
                  />
                </Show>
                <Show when={editable()}>
                  <ToolbarButton
                    label={`Remove ${list().noun} ${item().index + 1}`}
                    tooltip="Remove"
                    icon="x"
                    size="xs"
                    class="salp-hover-actions"
                    onClick={() =>
                      props.card.change(text => list().edits.remove(text, item().index))
                    }
                  />
                </Show>
              </ReorderItem>
            )
          }}
        </ReorderList>
        <Show when={editable()}>
          <div class="flex min-w-0 items-center gap-1 pt-1">
            <div class="min-w-0 flex-1">
              <IdentifierField
                label={`New ${list().noun}'s bones`}
                placeholder={list().placeholder}
                choices={props.card.bones()}
                emptyLabel="The geometry has no bones"
                query={pattern()}
                onQueryChange={setPattern}
                onCommit={value => add(value)}
              />
            </div>
            <Button
              size="xs"
              variant="soft"
              icon="plus"
              aria-label={`Add ${list().noun}`}
              disabled={!pattern().trim()}
              onClick={() => add()}
            >
              Add rule
            </Button>
          </div>
        </Show>
      </InspectorSection>
    </Show>
  )
}
