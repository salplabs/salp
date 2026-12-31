import { createEffect, createSignal, Show } from 'solid-js'
import { Badge, InspectorSection, PropertyRow } from '@salplabs/ui'
import type { MaterialTraits } from '@salplabs/model-viewer/core'
import { setDescriptionValue } from '../../../app/features/model/entityDescriptionEdits'
import type { PartsSelection } from './ModelParts'
import type { ModelPreviewController } from './useModelRuntime'
import { createIdentifierChoices, IdentifierField } from './ModelIdentifierField'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const BLEND: Record<MaterialTraits['blend'], string> = {
  opaque: 'Opaque',
  cutout: 'Alpha cutout',
  blend: 'See-through',
  additive: 'Glowing (additive)'
}

/**
 * One of the entity's materials: the material its short name stands for,
 * and how that material draws, so "why is this see-through?" has an answer.
 */
export function ModelMaterial(props: {
  preview: ModelPreviewController
  selection: PartsSelection
  name: string
}) {
  const exposed = () => props.preview.exposed
  const materials = createIdentifierChoices(
    () => props.preview,
    () => 'material',
    () => exposed().materialNames()
  )
  const material = () => {
    const description = exposed().entity()?.definition?.description
    const materials = isObject(description) ? description.materials : undefined
    return isObject(materials) && typeof materials[props.name] === 'string'
      ? (materials[props.name] as string)
      : ''
  }
  const [traits, setTraits] = createSignal<MaterialTraits | null>(null)
  createEffect(material, name => {
    let alive = true
    setTraits(null)
    if (!name) return
    void exposed()
      .materialTraits(name)
      .then(next => {
        if (alive) setTraits(next)
      })
    return () => {
      alive = false
    }
  })

  return (
    <InspectorSection label="Material" icon="palette" density="dense" collapsible>
      <PropertyRow label="Material">
        <IdentifierField
          label={`Material for ${props.name}`}
          value={material()}
          placeholder="entity_alphatest"
          choices={materials()}
          disabled={!exposed().canWriteProject()}
          onCommit={value =>
            void exposed()
              .editEntity(text => setDescriptionValue(text, ['materials', props.name], value))
              .then(props.selection.setNotice)
          }
        />
      </PropertyRow>
      <Show when={traits()}>
        {current => (
          <div aria-label="How it draws" class="flex flex-wrap gap-1">
            <Badge size="xs" variant="soft" label={BLEND[current().blend]} />
            <Badge
              size="xs"
              variant="soft"
              label={current().doubleSided ? 'Both sides' : 'Front faces only'}
            />
            <Show when={current().emissive}>
              <Badge size="xs" variant="soft" tone="warning" label="Glows" />
            </Show>
            <Show when={current().layered}>
              <Badge size="xs" variant="soft" tone="primary" label="Draws texture layers" />
            </Show>
            <Show when={current().colorMask}>
              <Badge size="xs" variant="soft" label="Tint by mask" />
            </Show>
            <Show when={current().glint}>
              <Badge size="xs" variant="soft" label="Enchant glint" />
            </Show>
          </div>
        )}
      </Show>
    </InspectorSection>
  )
}
