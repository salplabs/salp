import { createSignal, For, Show } from 'solid-js'
import {
  Badge,
  Button,
  Icon,
  Input,
  InspectorSection,
  ReorderHandle,
  ReorderItem,
  ReorderList,
  Select,
  ToolbarButton,
  classes
} from '@salpland/ui'
import {
  arrayName,
  RENDER_CONTROLLER_ARRAY_GROUPS,
  type RenderControllerArray,
  type RenderControllerArrayGroup
} from '@salpland/editor-model'
import {
  definedAs,
  resourceName,
  TextureThumb,
  type Json,
  type LookController
} from './ModelLookShared'

const GROUPS: Record<
  RenderControllerArrayGroup,
  { label: string; prefix: string; icon: string; resources: (look: LookController) => Json }
> = {
  textures: {
    label: 'Texture array',
    prefix: 'Texture',
    icon: 'images',
    resources: look => look.textures()
  },
  geometries: {
    label: 'Geometry array',
    prefix: 'Geometry',
    icon: 'box',
    resources: look => look.geometries()
  },
  materials: {
    label: 'Material array',
    prefix: 'Material',
    icon: 'palette',
    resources: look => look.materials()
  }
}

/** One array as a gallery: reorder, add and remove its entries, rename or remove it. */
function ArrayGallery(props: {
  look: LookController
  group: RenderControllerArrayGroup
  array: RenderControllerArray
  /** Texture files drawn now, to mark the entry the controller picks. */
  drawn: () => readonly string[]
}) {
  const kind = () => GROUPS[props.group]
  const [renaming, setRenaming] = createSignal<string | null>(null)
  const entries = () =>
    props.array.entries.map((entry, index) => {
      const target = definedAs(kind().resources(props.look), resourceName(entry))
      return {
        key: `${index}:${entry}`,
        index,
        entry,
        target: typeof target === 'string' ? target : null
      }
    })
  const unused = () =>
    Object.keys(kind().resources(props.look)).filter(
      name => !props.array.entries.some(entry => resourceName(entry) === name.toLowerCase())
    )
  const commitRename = () => {
    const to = renaming()
    setRenaming(null)
    if (to !== null && to.trim() && to !== props.array.name)
      props.look.edit((edits, text) => edits.renameArray(text, props.group, props.array.name, to))
  }
  return (
    <InspectorSection
      label={kind().label}
      meta={props.array.name}
      icon={kind().icon}
      density="dense"
      collapsible
      revealActions
      actions={
        <Show when={props.look.editable()}>
          <ToolbarButton
            label={`Rename ${props.array.name}`}
            tooltip="Rename"
            icon="pencil"
            size="xs"
            onClick={() => setRenaming(props.array.name)}
          />
          <ToolbarButton
            label={`Remove ${props.array.name}`}
            tooltip="Remove"
            icon="trash-2"
            size="xs"
            onClick={() =>
              props.look.edit((edits, text) =>
                edits.removeArray(text, props.group, props.array.name)
              )
            }
          />
        </Show>
      }
    >
      <Show when={renaming() !== null}>
        <Input
          ariaLabel={`New name for ${props.array.name}`}
          size="xs"
          value={renaming() ?? ''}
          onValueChange={setRenaming}
          inputProps={{
            autofocus: true,
            onKeyDown: event => {
              if (event.key === 'Enter') commitRename()
              if (event.key === 'Escape') setRenaming(null)
            },
            onBlur: commitRename
          }}
        />
      </Show>
      <ReorderList
        aria-label={props.array.name}
        value={entries().map(item => item.key)}
        disabled={!props.look.editable()}
        itemLabel={key => entries().find(item => item.key === key)?.entry}
        onValueChange={(_next, moved) =>
          props.look.edit((edits, text) =>
            edits.moveArrayEntry(text, props.group, props.array.name, moved.from, moved.to)
          )
        }
        class="flex flex-col gap-0.5"
      >
        {key => {
          // A removed row reads what it last showed until it leaves.
          let last: ReturnType<typeof entries>[number] | undefined
          const item = () => (last = entries().find(entry => entry.key === key) ?? last)!
          const current = () =>
            props.group === 'textures' && !!item().target && props.drawn().includes(item().target!)
          return (
            <ReorderItem
              value={key}
              aria-label={item().entry}
              aria-current={current() ? 'true' : undefined}
              class={classes(
                'salp-hover-scope flex min-w-0 items-center gap-2 rounded-md px-1 py-0.5 data-[dragging]:opacity-60',
                current() ? 'bg-[var(--salp-state-selected)]' : 'hover:bg-[var(--salp-state-hover)]'
              )}
            >
              <Show when={props.look.editable()}>
                <ReorderHandle
                  value={key}
                  aria-label={`Move ${item().entry}`}
                  class="flex size-5 shrink-0 cursor-grab items-center justify-center text-[var(--salp-text-dimmed)]"
                >
                  <Icon name="grip-vertical" size="xs" />
                </ReorderHandle>
              </Show>
              <Show when={props.group === 'textures'}>
                <TextureThumb preview={props.look.preview} path={item().target} />
              </Show>
              <span class="min-w-0 flex-1">
                <span class="block truncate font-mono text-2xs">{item().entry}</span>
                <span class="block truncate text-3xs text-[var(--salp-text-dimmed)]">
                  {item().target ?? 'names nothing this entity declares'}
                </span>
              </span>
              <Show when={current()}>
                <Badge size="xs" variant="soft" tone="primary" label="Drawn" />
              </Show>
              <Show when={props.look.editable()}>
                <ToolbarButton
                  label={`Remove ${item().entry} from ${props.array.name}`}
                  tooltip="Remove"
                  icon="x"
                  size="xs"
                  class="salp-hover-actions"
                  onClick={() =>
                    props.look.edit((edits, text) =>
                      edits.removeArrayEntry(text, props.group, props.array.name, item().index)
                    )
                  }
                />
              </Show>
            </ReorderItem>
          )
        }}
      </ReorderList>
      <Show when={props.look.editable() && unused().length}>
        <Select
          ariaLabel={`Add to ${props.array.name}`}
          placeholder={`Add a ${kind().prefix.toLowerCase()}…`}
          size="xs"
          class="w-full"
          value={null}
          options={unused().map(name => ({ value: name, label: name }))}
          onValueChange={name => {
            if (name)
              props.look.edit((edits, text) =>
                edits.addArrayEntry(text, props.group, props.array.name, `${kind().prefix}.${name}`)
              )
          }}
        />
      </Show>
    </InspectorSection>
  )
}

/** Declare a new array: its group and name. */
function NewArray(props: { look: LookController }) {
  const [group, setGroup] = createSignal<RenderControllerArrayGroup>('textures')
  const [name, setName] = createSignal('')
  const valid = () => !!arrayName(name())
  const add = () => {
    if (!valid()) return
    const entries = Object.keys(GROUPS[group()].resources(props.look)).map(
      entry => `${GROUPS[group()].prefix}.${entry}`
    )
    props.look.edit((edits, text) => edits.addArray(text, group(), name(), entries))
    setName('')
  }
  return (
    <div class="flex min-w-0 items-center gap-1 px-2 pb-2">
      <Select
        ariaLabel="New array's kind"
        size="xs"
        class="w-28 shrink-0"
        value={group()}
        options={RENDER_CONTROLLER_ARRAY_GROUPS.map(value => ({
          value,
          label: GROUPS[value].prefix
        }))}
        onValueChange={value => value && setGroup(value as RenderControllerArrayGroup)}
      />
      <Input
        ariaLabel="New array's name"
        placeholder="Array.skins"
        size="xs"
        class="min-w-0 flex-1"
        value={name()}
        onValueChange={setName}
        inputProps={{ onKeyDown: event => event.key === 'Enter' && add() }}
      />
      <Button size="xs" variant="soft" icon="plus" disabled={!valid()} onClick={add}>
        Add array
      </Button>
    </div>
  )
}

/**
 * A controller's arrays of every kind as galleries; a new array starts with
 * every resource of its kind the entity declares.
 */
export function ModelLookArrays(props: { look: LookController; drawn: () => readonly string[] }) {
  return (
    <>
      <For each={RENDER_CONTROLLER_ARRAY_GROUPS}>
        {group => (
          <For each={props.look.model().arrays[group].map(array => array.name)}>
            {name => (
              <Show when={props.look.model().arrays[group].find(array => array.name === name)}>
                {array => (
                  <ArrayGallery
                    look={props.look}
                    group={group}
                    array={array()}
                    drawn={props.drawn}
                  />
                )}
              </Show>
            )}
          </For>
        )}
      </For>
      <Show when={props.look.editable()}>
        <NewArray look={props.look} />
      </Show>
    </>
  )
}
