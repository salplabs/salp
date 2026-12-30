import { type Jsonc } from '@salpland/json-source'
import { createSignal, For, Show } from 'solid-js'
import {
  Icon,
  InspectorSection,
  PropertyRow,
  ReorderHandle,
  ReorderItem,
  ReorderList,
  Select,
  Switch,
  TagsInput,
  ToolbarButton
} from '@salpland/ui'
import {
  appendDescriptionItem,
  moveDescriptionItem,
  setDescriptionValue,
  type DescriptionPath
} from '../../../app/features/model/entityDescriptionEdits'
import type { PartsSelection } from './ModelParts'
import type { ModelPreviewController } from './useModelRuntime'
import { ModelExpressionField } from './ModelExpressionField'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** An `animate` entry: a short name, and the condition (or weight) it plays under. */
type AnimateEntry = { name: string; condition: string | null }

const animateEntry = (value: unknown): AnimateEntry | null => {
  if (typeof value === 'string') return { name: value, condition: null }
  if (!isObject(value)) return null
  const [name, condition] = Object.entries(value)[0] ?? []
  return typeof name === 'string'
    ? { name, condition: condition === undefined ? null : String(condition) }
    : null
}
const entryValue = (entry: AnimateEntry) =>
  entry.condition?.trim() ? { [entry.name]: entry.condition } : entry.name

const AXES = ['scaleX', 'scaleY', 'scaleZ'] as const

const VARIABLE = /^(?:variable|v)\.[a-z_][a-z0-9_]*$/i

/**
 * Molang lines run in order, reorderable: the entity's `initialize` (once)
 * or `pre_animation` (every frame) scripts.
 */
function ScriptLines(props: {
  label: string
  description: string
  lines: string[]
  path: DescriptionPath
  filePath?: string
  editable: boolean
  set: (path: DescriptionPath, value: unknown) => void
  edit: (change: (text: Jsonc) => Jsonc | null) => void
}) {
  return (
    <InspectorSection
      label={props.label}
      icon="scroll-text"
      meta={props.lines.length ? String(props.lines.length) : undefined}
      description={props.description}
      density="dense"
      collapsible
      revealActions
      actions={
        <ToolbarButton
          label={`Add a line to ${props.label}`}
          tooltip="Add line"
          icon="plus"
          size="xs"
          disabled={!props.editable}
          onClick={() => props.edit(text => appendDescriptionItem(text, props.path, ''))}
        />
      }
    >
      <ReorderList
        aria-label={props.label}
        value={props.lines.map((line, index) => `${index}:${line}`)}
        disabled={!props.editable}
        itemLabel={key => key.slice(key.indexOf(':') + 1) || 'Empty line'}
        onValueChange={(_next, moved) =>
          props.edit(text => moveDescriptionItem(text, props.path, moved.from, moved.to))
        }
        class="flex flex-col gap-1"
      >
        {key => {
          const index = Number(key.slice(0, key.indexOf(':')))
          return (
            <ReorderItem
              value={key}
              aria-label={props.lines[index] || 'Empty line'}
              class="flex min-w-0 items-center gap-1"
            >
              <ReorderHandle
                value={key}
                aria-label={`Move line ${index + 1}`}
                class="flex size-5 shrink-0 cursor-grab items-center justify-center text-[var(--salp-text-dimmed)]"
              >
                <Icon name="grip-vertical" size="xs" />
              </ReorderHandle>
              <div class="min-w-0 flex-1">
                <ModelExpressionField
                  label={`${props.label} line ${index + 1}`}
                  identity={`${props.path.join('.')}.${index}`}
                  value={props.lines[index] ?? ''}
                  filePath={props.filePath}
                  placeholder="variable.size = 1;"
                  disabled={!props.editable}
                  onCommit={value => props.set([...props.path, index], value)}
                />
              </div>
              <ToolbarButton
                label={`Remove line ${index + 1}`}
                tooltip="Remove"
                icon="x"
                size="xs"
                disabled={!props.editable}
                onClick={() => props.set([...props.path, index], undefined)}
              />
            </ReorderItem>
          )
        }}
      </ReorderList>
    </InspectorSection>
  )
}

/**
 * The entity's scripts: what it starts playing (`animate`, each entry under
 * an optional condition), the Molang it runs once and every frame, its
 * scale, its public variables and whether it updates offscreen.
 */
export function ModelScripts(props: {
  preview: ModelPreviewController
  selection: PartsSelection
}) {
  const exposed = () => props.preview.exposed
  const description = (): Json => {
    const value = exposed().entity()?.definition?.description
    return isObject(value) ? value : {}
  }
  const scripts = (): Json =>
    isObject(description().scripts) ? (description().scripts as Json) : {}
  const editable = () => exposed().canWriteProject()
  const filePath = () => exposed().entityOwnerPath() ?? undefined
  const edit = (change: (text: Jsonc) => Jsonc | null) =>
    void exposed().editEntity(change).then(props.selection.setNotice)
  const set = (path: DescriptionPath, value: unknown) =>
    edit(text => setDescriptionValue(text, path, value))

  const animate = () =>
    (Array.isArray(scripts().animate) ? (scripts().animate as unknown[]) : []).map(animateEntry)
  const shortNames = () =>
    isObject(description().animations) ? Object.keys(description().animations as Json) : []
  // Every entry keeps its place in the file; one that is not text shows as its JSON.
  const lines = (key: string) =>
    Array.isArray(scripts()[key])
      ? (scripts()[key] as unknown[]).map(line =>
          typeof line === 'string' ? line : JSON.stringify(line)
        )
      : []
  const scaleValue = (key: string) => (scripts()[key] === undefined ? '' : String(scripts()[key]))
  const [perAxis, setPerAxis] = createSignal(false)
  const axes = () => perAxis() || AXES.some(key => scripts()[key] !== undefined)
  const variables = () =>
    isObject(scripts().variables) ? Object.keys(scripts().variables as Json) : []
  const [query, setQuery] = createSignal('')

  return (
    <div class="flex min-w-0 flex-col">
      <InspectorSection
        label="Animate"
        icon="play"
        meta={animate().length ? String(animate().length) : undefined}
        description="What the entity plays, in order, each while its condition holds."
        density="dense"
        collapsible
      >
        <ReorderList
          aria-label="Animate"
          value={animate().map((entry, index) => `${index}:${entry?.name ?? ''}`)}
          disabled={!editable()}
          itemLabel={key => key.slice(key.indexOf(':') + 1)}
          onValueChange={(_next, moved) =>
            edit(text => moveDescriptionItem(text, ['scripts', 'animate'], moved.from, moved.to))
          }
          class="flex flex-col gap-1.5"
        >
          {key => {
            const index = Number(key.slice(0, key.indexOf(':')))
            const entry = () => animate()[index] ?? { name: '', condition: null }
            const update = (next: AnimateEntry) =>
              set(['scripts', 'animate', index], entryValue(next))
            return (
              <ReorderItem
                value={key}
                aria-label={entry().name}
                class="flex min-w-0 flex-col gap-1 rounded-md border border-[var(--salp-divider-color)] p-1"
              >
                <div class="flex min-w-0 items-center gap-1">
                  <ReorderHandle
                    value={key}
                    aria-label={`Move ${entry().name}`}
                    class="flex size-5 shrink-0 cursor-grab items-center justify-center text-[var(--salp-text-dimmed)]"
                  >
                    <Icon name="grip-vertical" size="xs" />
                  </ReorderHandle>
                  <Select
                    ariaLabel={`Short name of animate entry ${index + 1}`}
                    class="min-w-0 flex-1"
                    size="xs"
                    value={entry().name}
                    options={[...new Set([entry().name, ...shortNames()])].map(name => ({
                      value: name,
                      label: name
                    }))}
                    disabled={!editable()}
                    onValueChange={name => {
                      if (name) update({ ...entry(), name })
                    }}
                  />
                  <ToolbarButton
                    label={`Remove ${entry().name} from animate`}
                    tooltip="Remove"
                    icon="x"
                    size="xs"
                    disabled={!editable()}
                    onClick={() => set(['scripts', 'animate', index], undefined)}
                  />
                </div>
                <ModelExpressionField
                  label={`Condition for ${entry().name}`}
                  identity={`scripts.animate.${index}`}
                  value={entry().condition ?? ''}
                  filePath={filePath()}
                  placeholder="Always"
                  disabled={!editable()}
                  onCommit={condition => update({ ...entry(), condition })}
                />
              </ReorderItem>
            )
          }}
        </ReorderList>
        <Show when={editable() && shortNames().length}>
          <Select
            ariaLabel="Add to animate"
            size="xs"
            class="w-full"
            placeholder="Add to animate…"
            value={null}
            options={shortNames().map(name => ({ value: name, label: name }))}
            onValueChange={name => {
              if (name) edit(text => appendDescriptionItem(text, ['scripts', 'animate'], name))
            }}
          />
        </Show>
      </InspectorSection>

      <ScriptLines
        label="Initialize"
        description="Runs once, when the entity is created."
        lines={lines('initialize')}
        path={['scripts', 'initialize']}
        filePath={filePath()}
        editable={editable()}
        set={set}
        edit={edit}
      />
      <ScriptLines
        label="Pre-animation"
        description="Runs every frame, before the entity animates."
        lines={lines('pre_animation')}
        path={['scripts', 'pre_animation']}
        filePath={filePath()}
        editable={editable()}
        set={set}
        edit={edit}
      />

      <InspectorSection
        label="Scale"
        icon="scaling"
        description={axes() ? 'Each axis multiplies the scale above it.' : undefined}
        density="dense"
        collapsible
        actions={
          <Switch
            label="Per axis"
            size="sm"
            checked={axes()}
            disabled={!editable()}
            onCheckedChange={on => {
              setPerAxis(on)
              // Back to one scale: the axes' own factors go.
              if (!on && AXES.some(key => scripts()[key] !== undefined))
                edit(text =>
                  AXES.reduce<Jsonc | null>(
                    (next, key) => next && setDescriptionValue(next, ['scripts', key], undefined),
                    text
                  )
                )
            }}
          />
        }
      >
        <PropertyRow label="Scale">
          <div class="min-w-0 flex-1">
            <ModelExpressionField
              label="Scale"
              identity="scripts.scale"
              value={scaleValue('scale')}
              filePath={filePath()}
              placeholder="1"
              disabled={!editable()}
              onCommit={value => set(['scripts', 'scale'], value.trim() || undefined)}
            />
          </div>
        </PropertyRow>
        <Show when={axes()}>
          <For each={AXES}>
            {key => (
              <PropertyRow label={key.slice(-1)}>
                <div class="min-w-0 flex-1">
                  <ModelExpressionField
                    label={`Scale ${key.slice(-1)}`}
                    identity={`scripts.${key}`}
                    value={scaleValue(key)}
                    filePath={filePath()}
                    placeholder="1"
                    disabled={!editable()}
                    onCommit={value => set(['scripts', key], value.trim() || undefined)}
                  />
                </div>
              </PropertyRow>
            )}
          </For>
        </Show>
      </InspectorSection>

      <InspectorSection
        label="Public variables"
        icon="variable"
        description="Variables other entities and the server can read, such as variable.attack_time."
        density="dense"
        collapsible
      >
        <TagsInput
          ariaLabel="Public variables"
          size="xs"
          description="Enter or comma adds one."
          value={variables()}
          query={query()}
          onQueryChange={setQuery}
          placeholder="variable.name"
          disabled={!editable()}
          validateTag={tag => VARIABLE.test(tag)}
          onValueChange={tags =>
            set(
              ['scripts', 'variables'],
              tags.length ? Object.fromEntries(tags.map(tag => [tag, 'public'])) : undefined
            )
          }
        />
      </InspectorSection>

      <InspectorSection label="Offscreen" icon="eye-off" density="dense" collapsible>
        <Switch
          label="Update bones and effects offscreen"
          size="sm"
          checked={scripts().should_update_bones_and_effects_offscreen === true}
          disabled={!editable()}
          onCheckedChange={on =>
            set(['scripts', 'should_update_bones_and_effects_offscreen'], on || undefined)
          }
        />
        <Switch
          label="Update effects offscreen"
          size="sm"
          checked={scripts().should_update_effects_offscreen === true}
          disabled={!editable()}
          onCheckedChange={on =>
            set(['scripts', 'should_update_effects_offscreen'], on || undefined)
          }
        />
      </InspectorSection>
    </div>
  )
}
