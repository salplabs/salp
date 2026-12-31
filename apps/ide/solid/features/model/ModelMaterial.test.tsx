import { editJsonc, type Jsonc } from '@salplabs/json-source'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { NAMED_MATERIALS } from '@salplabs/model-viewer/core'
import { ModelMaterial } from './ModelMaterial'
import type { PartsSelection } from './ModelParts'
import type { ModelPreviewController } from './useModelRuntime'

it('edits the material a short name stands for and says how it draws', async () => {
  const [text, setText] = createSignal(
    '{ "minecraft:client_entity": { "description": { "materials": { "default": "entity_alphatest" } } } }'
  )
  const exposed = {
    entity: () => ({
      definition: { description: JSON.parse(text())['minecraft:client_entity'].description }
    }),
    canWriteProject: () => true,
    materialTraits: async (name: string) => NAMED_MATERIALS.traits(name),
    materialNames: async () => ['entity_alphablend', 'entity_alphatest', 'ghost'],
    editEntity: async (change: (file: Jsonc) => Jsonc | null) => {
      setText(editJsonc(text(), change)!)
      return null
    }
  }
  render(() => (
    <ModelMaterial
      preview={{ exposed } as unknown as ModelPreviewController}
      selection={{ setNotice: vi.fn() } as unknown as PartsSelection}
      name="default"
    />
  ))
  const traits = await screen.findByLabelText('How it draws')
  expect(traits.textContent).toContain('Alpha cutout')
  expect(traits.textContent).toContain('Both sides')

  // Picked from vanilla's materials (and the project's).
  const field = screen.getByRole('combobox', { name: 'Material for default' })
  fireEvent.input(field, { target: { value: 'alphablend' } })
  flush()
  fireEvent.click(await screen.findByRole('option', { name: 'entity_alphablend' }))
  await waitFor(() =>
    expect(screen.getByLabelText('How it draws').textContent).toContain('See-through')
  )
  expect(JSON.parse(text())['minecraft:client_entity'].description.materials).toEqual({
    default: 'entity_alphablend'
  })
})
