import { createMemo, createSignal, For, Show, untrack, type ComponentProps } from 'solid-js'
import { Alert, Button, Empty, InspectorSection, NumberField, Select, Slider } from '@salpland/ui'
import type { TextureSetResource } from '../../../../app/features/texture/textureEditorResource'
import type { TextureStudio } from '../../../../app/features/texture/studio/createTextureStudio'
import type { TextureMaterialSnapshot } from '../contracts'
import { TextureMaterialPreview } from '../TextureMaterialPreview'
import { TextureSetFields, type TextureSetFieldCommands } from '../TextureSetFields'

const mapLabel = (name: string) => name.replaceAll('_', ' ')

/**
 * The texture set behind the texture: a lit 3D preview of every map, which
 * map the canvas paints, and the set's fields. Without a set, one action
 * creates it.
 */
export function StudioMaterial(
  props: {
    set: TextureSetResource | null
    material: TextureMaterialSnapshot | null
    fields: TextureSetFieldCommands
    setUp(): void
  } & Pick<ComponentProps<typeof TextureMaterialPreview>, 'orbit' | 'orbitRef'>
) {
  const [error, setError] = createSignal<string | null>(null)
  const [saving, setSaving] = createSignal<string | null>(null)
  return (
    <Show
      when={props.set && props.material}
      fallback={
        <Empty
          icon="boxes"
          title="No texture set"
          description="A texture set adds normal, height and MER maps for vibrant visuals."
          actions={
            <Button label="Set up texture set" icon="plus" size="xs" onClick={props.setUp} />
          }
        />
      }
    >
      <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
        <TextureMaterialPreview
          material={props.material!}
          orbit={props.orbit}
          orbitRef={props.orbitRef}
        />
        <Show when={error()}>
          <Alert tone="warning" description={error() ?? ''} />
        </Show>
        <Select
          label="Paint map"
          ariaLabel="Texture set map to paint"
          value={props.material!.activeLayer}
          options={props.material!.layers.map(name => ({ value: name, label: mapLabel(name) }))}
          size="xs"
          onValueChange={value => {
            if (!value) return
            const set = untrack(() => props.set!)
            void set.selectLayer(value).then(ok => {
              setError(
                ok
                  ? null
                  : (set.errorForLayer(value) ?? `Could not load the ${mapLabel(value)} map.`)
              )
            })
          }}
        />
        <Show when={props.material!.sourceError}>
          <Alert
            tone="danger"
            title="Texture-set JSON is invalid"
            description={props.material!.sourceError ?? ''}
          />
        </Show>
        <Show when={props.material!.document?.diagnostics.length}>
          <Alert
            tone="warning"
            title="Texture set diagnostics"
            description={props.material!.document?.diagnostics.map(item => item.message).join(' ')}
          />
        </Show>
        <Show when={props.material!.document}>
          {document => (
            <InspectorSection
              label={`Texture set · format ${document().formatVersion || 'not specified'}`}
              density="dense"
            >
              <TextureSetFields
                material={props.material!}
                readOnly={saving() !== null}
                commands={props.fields}
                onError={setError}
                onSaving={setSaving}
              />
            </InspectorSection>
          )}
        </Show>
      </div>
    </Show>
  )
}

type Channel = { label: string; index: 0 | 1 | 2 | 3; gray?: boolean }

/** What each channel of a texture-set map means, for maps that are not colors. */
function mapChannels(name: string | null): Channel[] | null {
  if (!name || name === 'color' || name === 'color_unlit') return null
  if (name === 'normal')
    return [
      { label: 'X', index: 0 },
      { label: 'Y', index: 1 },
      { label: 'Z', index: 2 }
    ]
  if (name.startsWith('metalness_emissive_roughness'))
    return [
      { label: 'Metalness', index: 0 },
      { label: 'Emissive', index: 1 },
      { label: 'Roughness', index: 2 },
      ...(name.endsWith('_subsurface') ? [{ label: 'Subsurface', index: 3 as const }] : [])
    ]
  return [{ label: name === 'heightmap' ? 'Height' : mapLabel(name), index: 0, gray: true }]
}

/** Paint values by meaning on maps such as MER, normal and height instead of by color. */
export function StudioChannels(props: { studio: TextureStudio; map: string | null }) {
  const studio = untrack(() => props.studio)
  const channels = createMemo(() => mapChannels(props.map))
  const value = (index: number) => (studio.primary() >>> (index * 8)) & 0xff
  const update = (channel: Channel, next: number) => {
    const clamped = Math.min(255, Math.max(0, Math.round(next || 0)))
    let color = studio.primary()
    const write = (index: number) => {
      color = (color & ~(0xff << (index * 8))) | (clamped << (index * 8))
    }
    if (channel.gray) [0, 1, 2].forEach(write)
    else write(channel.index)
    studio.commands.setColor('primary', color >>> 0)
  }
  return (
    <Show when={channels()}>
      {list => (
        <InspectorSection label={`${mapLabel(props.map ?? '')} values`} density="dense">
          <div class="flex flex-col gap-2">
            <For each={list()}>
              {channel => (
                <div class="grid grid-cols-[minmax(0,1fr)_3.5rem] items-end gap-2">
                  <Slider
                    label={channel.label}
                    value={value(channel.index)}
                    min={0}
                    max={255}
                    onValueChange={next => update(channel, next)}
                  />
                  <NumberField
                    value={value(channel.index)}
                    ariaLabel={`${channel.label} value`}
                    size="xs"
                    min={0}
                    max={255}
                    onValueChange={next => update(channel, next ?? 0)}
                  />
                </div>
              )}
            </For>
          </div>
        </InspectorSection>
      )}
    </Show>
  )
}
