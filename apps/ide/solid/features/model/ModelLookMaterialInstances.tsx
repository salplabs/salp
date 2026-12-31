import { createSignal, createUniqueId, For, Show } from 'solid-js'
import { IdentifierField } from './ModelIdentifierField'
import { Button, InspectorSection, Select, Switch, ToolbarButton } from '@salplabs/ui'
import {
  BLOCK_FACES,
  BLOCK_RENDER_METHODS,
  BLOCK_TINT_METHODS,
  type BlockMaterialFlag,
  type BlockMaterialInstance,
  type BlockVisualEdits
} from '@salplabs/editor-model'
import { NameField } from './ModelLookCard'
import { TextureThumb, type LookCard } from './ModelLookShared'

const OWN = '__own__'
const UNSET = '__unset__'
const FLAGS: { flag: BlockMaterialFlag | 'ambient_occlusion'; label: string; fallback: boolean }[] =
  [
    { flag: 'ambient_occlusion', label: 'Ambient occlusion', fallback: true },
    { flag: 'face_dimming', label: 'Face dimming', fallback: true },
    { flag: 'isotropic', label: 'Isotropic', fallback: false }
  ]

/** Options for a select that keeps a value written outside them. */
const withCurrent = (options: { value: string; label: string }[], current: string | null) =>
  current && !options.some(option => option.value === current)
    ? [...options, { value: current, label: current }]
    : options

function MaterialRow(props: {
  card: LookCard
  instance: BlockMaterialInstance
  keys: () => string[]
  edits: BlockVisualEdits
  /** Terrain texture short names to their files. */
  textures: () => Record<string, string>
  faces: string
}) {
  const editable = () => props.card.editable()
  /** Tint and lighting are rarely changed; they open on request. */
  const [more, setMore] = createSignal(false)
  const key = () => props.instance.key
  const set = (field: Parameters<BlockVisualEdits['setMaterialField']>[2], value: unknown) =>
    props.card.change(text =>
      props.edits.setMaterialField(
        text,
        key(),
        field,
        value as string | number | boolean | undefined
      )
    )
  return (
    <div
      role="group"
      aria-label={`Material ${key()}`}
      class="salp-hover-scope flex min-w-0 flex-col gap-1 py-1"
    >
      <div class="flex min-w-0 items-center gap-1">
        <NameField
          label={`Name of material ${key()}`}
          value={key()}
          list={props.faces}
          disabled={!editable()}
          onCommit={next =>
            props.card.change(text => props.edits.renameMaterial(text, key(), next))
          }
        />
        <Select
          ariaLabel={`Material ${key()} uses`}
          size="xs"
          class="min-w-0 flex-1"
          disabled={!editable()}
          value={props.instance.alias ?? OWN}
          options={[
            { value: OWN, label: 'Own texture' },
            ...props
              .keys()
              .filter(other => other !== key())
              .map(other => ({ value: other, label: `Same as ${other}` }))
          ]}
          onValueChange={next => {
            if (!next || next === (props.instance.alias ?? OWN)) return
            props.card.change(text =>
              props.edits.setMaterialAlias(text, key(), next === OWN ? null : next)
            )
          }}
        />
        <Show when={editable()}>
          <ToolbarButton
            label={`Remove material ${key()}`}
            tooltip="Remove"
            icon="x"
            size="xs"
            class="salp-hover-actions"
            onClick={() => props.card.change(text => props.edits.removeMaterial(text, key()))}
          />
        </Show>
      </div>
      <Show when={!props.instance.alias}>
        <div class="flex min-w-0 items-center gap-2">
          <TextureThumb
            preview={props.card.preview}
            path={
              props.instance.texture ? (props.textures()[props.instance.texture] ?? null) : null
            }
          />
          <div class="flex min-w-0 flex-1 flex-col gap-1">
            <Select
              ariaLabel={`Texture of material ${key()}`}
              placeholder="Pick a terrain texture…"
              size="xs"
              class="w-full"
              disabled={!editable()}
              value={props.instance.texture}
              options={withCurrent(
                Object.keys(props.textures())
                  .sort()
                  .map(name => ({ value: name, label: name })),
                props.instance.texture
              )}
              onValueChange={next => {
                if (next && next !== props.instance.texture) set('texture', next)
              }}
            />
            <div class="flex min-w-0 items-center gap-1">
              <Select
                ariaLabel={`Render method of material ${key()}`}
                size="xs"
                class="min-w-0 flex-1"
                disabled={!editable()}
                value={props.instance.renderMethod ?? UNSET}
                options={[
                  { value: UNSET, label: 'Opaque' },
                  ...withCurrent(
                    BLOCK_RENDER_METHODS.map(method => ({ value: method, label: method })),
                    props.instance.renderMethod
                  )
                ]}
                onValueChange={next => {
                  if (next && next !== (props.instance.renderMethod ?? UNSET))
                    set('render_method', next === UNSET ? undefined : next)
                }}
              />
              <ToolbarButton
                label={`More options for material ${key()}`}
                tooltip="More"
                icon="sliders-horizontal"
                size="xs"
                active={more()}
                aria-expanded={more() ? 'true' : 'false'}
                onClick={() => setMore(!more())}
              />
            </div>
            <Show when={more()}>
              <Select
                ariaLabel={`Tint of material ${key()}`}
                size="xs"
                class="w-full"
                disabled={!editable()}
                value={props.instance.tintMethod ?? UNSET}
                options={[
                  { value: UNSET, label: 'No tint' },
                  ...withCurrent(
                    BLOCK_TINT_METHODS.filter(method => method !== 'none').map(method => ({
                      value: method,
                      label: method
                    })),
                    props.instance.tintMethod
                  )
                ]}
                onValueChange={next => {
                  if (next && next !== (props.instance.tintMethod ?? UNSET))
                    set('tint_method', next === UNSET ? undefined : next)
                }}
              />
            </Show>
          </div>
        </div>
        <Show when={more()}>
          <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-11">
            <For each={FLAGS}>
              {({ flag, label, fallback }) => {
                const value = () =>
                  flag === 'ambient_occlusion'
                    ? props.instance.ambientOcclusion === null
                      ? fallback
                      : props.instance.ambientOcclusion !== 'false' &&
                        props.instance.ambientOcclusion !== '0'
                    : (props.instance.flags[flag] ?? fallback)
                return (
                  <label class="flex items-center gap-1 text-3xs text-[var(--salp-text-muted)]">
                    <Switch
                      ariaLabel={`${label} of material ${key()}`}
                      size="sm"
                      disabled={!editable()}
                      checked={value()}
                      // Back at the game's default, the field goes.
                      onCheckedChange={checked =>
                        set(flag, checked === fallback ? undefined : checked)
                      }
                    />
                    {label}
                  </label>
                )
              }}
            </For>
          </div>
        </Show>
      </Show>
    </div>
  )
}

/**
 * A block visual's material instances: for each face or named instance, its
 * terrain texture, render method, tint and lighting switches, or the
 * instance it reuses. The studio draws the tint and face dimming; ambient
 * occlusion and isotropic are only saved for the game.
 */
export function ModelLookMaterialInstances(props: {
  card: LookCard
  materials: () => BlockMaterialInstance[]
  edits: BlockVisualEdits
  textures: () => Record<string, string>
}) {
  const faces = `faces-${createUniqueId()}`
  const keys = () => props.materials().map(instance => instance.key)
  const [name, setName] = createSignal('')
  const add = (value = name()) => {
    const key = value.trim()
    if (!key) return
    const texture = props.materials().find(instance => instance.texture)?.texture
    props.card.change(text => props.edits.addMaterial(text, key, texture ? { texture } : {}))
    setName('')
  }
  return (
    <InspectorSection
      label="Materials"
      icon="palette"
      density="dense"
      collapsible
      description="A texture for each face; * covers the rest."
    >
      <datalist id={faces}>
        <For each={BLOCK_FACES.filter(face => !keys().includes(face))}>
          {face => <option value={face} />}
        </For>
      </datalist>
      <For each={keys()}>
        {key => (
          <Show when={props.materials().find(instance => instance.key === key)}>
            {instance => (
              <MaterialRow
                card={props.card}
                instance={instance()}
                keys={keys}
                edits={props.edits}
                textures={props.textures}
                faces={faces}
              />
            )}
          </Show>
        )}
      </For>
      <Show when={props.card.editable()}>
        <div class="flex min-w-0 items-center gap-1 pt-1">
          <div class="min-w-0 flex-1">
            <IdentifierField
              label="New material's face or instance"
              placeholder="up"
              choices={BLOCK_FACES.filter(face => !keys().includes(face))}
              emptyLabel="Every face has one"
              query={name()}
              onQueryChange={setName}
              onCommit={value => add(value)}
            />
          </div>
          <Button
            size="xs"
            variant="soft"
            icon="plus"
            aria-label="Add material"
            disabled={!name().trim() || keys().includes(name().trim())}
            onClick={() => add()}
          >
            Add
          </Button>
        </div>
      </Show>
    </InspectorSection>
  )
}
