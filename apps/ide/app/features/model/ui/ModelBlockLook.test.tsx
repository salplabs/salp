import { editJsonc, type Jsonc } from '@salplabs/json-source'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelBlockLook } from './ModelBlockLook'
import type { ModelPreviewController } from './useModelRuntime'
import { pick } from '../../../../test/modelLook'

vi.mock('./ModelExpressionField', () => import('../../../../test/modelLook'))

const FILE = 'BP/blocks/lantern.json'

/** A lantern block whose file the studio edits, read again after each write. */
function lantern(options: { writable?: boolean } = {}) {
  let text = JSON.stringify(
    {
      format_version: '1.26.0',
      'minecraft:block': {
        description: { identifier: 'demo:lantern', states: { 'demo:lit': [false, true] } },
        components: {
          'minecraft:geometry': 'geometry.lantern',
          'minecraft:material_instances': {
            '*': { texture: 'lantern', render_method: 'alpha_test' },
            north: '*'
          }
        },
        permutations: [
          {
            condition: "q.block_state('demo:lit')",
            components: { 'minecraft:material_instances': { '*': { texture: 'lantern_lit' } } }
          }
        ]
      }
    },
    null,
    2
  )
  const [document, setDocument] = createSignal<unknown>(JSON.parse(text))
  const exposed = {
    blockDocument: document,
    blockFile: () => (options.writable === false ? null : FILE),
    canWriteProject: () => true,
    editBlock: vi.fn(async (change: (file: Jsonc) => Jsonc | null) => {
      const next = editJsonc(text, change)
      if (next === null) return 'does not fit'
      text = next
      setDocument(JSON.parse(text))
      return null
    }),
    evaluateBlock: (expression: string | null | undefined) =>
      expression === "q.block_state('demo:lit')" ? false : true,
    terrainTextures: () => ({
      lantern: 'textures/blocks/lantern',
      lantern_lit: 'textures/blocks/lantern_lit',
      lantern_top: 'textures/blocks/lantern_top'
    }),
    blockGeometries: () => [
      'minecraft:geometry.full_block',
      'geometry.lantern',
      'geometry.lantern_hanging'
    ],
    boneNames: () => ['lantern', 'chain'],
    highlightBones: vi.fn(),
    textureThumbnail: async () => null
  }
  return {
    exposed,
    preview: { exposed } as unknown as ModelPreviewController,
    components: () => JSON.parse(text)['minecraft:block'].components,
    permutations: () => JSON.parse(text)['minecraft:block'].permutations
  }
}

it("edits the placed look's geometry, visible parts and material instances", async () => {
  const block = lantern()
  render(() => <ModelBlockLook preview={block.preview} id="placed" />)

  await pick('Pick the geometry placed draws', 'geometry.lantern_hanging')
  await waitFor(() =>
    expect(block.components()['minecraft:geometry']).toBe('geometry.lantern_hanging')
  )
  // The first visible-part rule turns the geometry name into an object.
  fireEvent.input(screen.getByRole('combobox', { name: "New visibility rule's bones" }), {
    target: { value: 'chain' }
  })
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Add visibility rule' }))
  await waitFor(() =>
    expect(block.components()['minecraft:geometry']).toEqual({
      identifier: 'geometry.lantern_hanging',
      bone_visibility: { chain: true }
    })
  )

  await pick('Texture of material *', 'lantern_top')
  await waitFor(() =>
    expect(block.components()['minecraft:material_instances']['*'].texture).toBe('lantern_top')
  )
  await pick('Render method of material *', 'blend')
  // Tint and lighting open on request.
  fireEvent.click(screen.getByRole('button', { name: 'More options for material *' }))
  flush()
  await pick('Tint of material *', 'grass')
  fireEvent.click(screen.getByRole('switch', { name: 'Isotropic of material *' }))
  await waitFor(() =>
    expect(block.components()['minecraft:material_instances']['*']).toEqual({
      texture: 'lantern_top',
      render_method: 'blend',
      tint_method: 'grass',
      isotropic: true
    })
  )
  // An alias gets its own instance, a copy of what it reused.
  await pick('Material north uses', 'Own texture')
  await waitFor(() =>
    expect(block.components()['minecraft:material_instances'].north).toEqual(
      block.components()['minecraft:material_instances']['*']
    )
  )
  fireEvent.input(screen.getByRole('combobox', { name: "New material's face or instance" }), {
    target: { value: 'up' }
  })
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Add material' }))
  await waitFor(() =>
    expect(block.components()['minecraft:material_instances'].up).toEqual({
      texture: 'lantern_top'
    })
  )
  fireEvent.click(screen.getByRole('button', { name: 'Remove material up' }))
  await waitFor(() => expect(block.components()['minecraft:material_instances'].up).toBeUndefined())
  // Picking a face the block has no material for adds it at once.
  fireEvent.input(screen.getByRole('combobox', { name: "New material's face or instance" }), {
    target: { value: 'do' }
  })
  flush()
  fireEvent.click(await screen.findByRole('option', { name: 'down' }))
  await waitFor(() =>
    expect(block.components()['minecraft:material_instances'].down).toEqual({
      texture: 'lantern_top'
    })
  )
})

it("edits a permutation's condition, showing whether it applies now", async () => {
  const block = lantern()
  render(() => <ModelBlockLook preview={block.preview} id="permutation:0" />)
  const section = screen.getByRole('region', {
    name: "Block visual q.block_state('demo:lit')"
  })
  expect(section.textContent).toContain('Hidden')
  const field = screen.getByRole('textbox', { name: 'When permutation:0 draws' })
  fireEvent.blur(field, { target: { value: "q.block_state('demo:lit') == 1" } })
  await waitFor(() =>
    expect(block.permutations()[0].condition).toBe("q.block_state('demo:lit') == 1")
  )
})

it('gives an undeclared embedded look its own copy and a flower pot', async () => {
  const block = lantern()
  render(() => <ModelBlockLook preview={block.preview} id="embedded" />)
  expect(screen.getByText("Uses the placed block's look.")).toBeTruthy()
  expect(screen.queryByRole('combobox', { name: 'Texture of material *' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Give it its own' }))
  await waitFor(() =>
    expect(block.components()['minecraft:embedded_visual']).toEqual({
      geometry: 'geometry.lantern',
      material_instances: block.components()['minecraft:material_instances']
    })
  )
  expect(await screen.findByRole('combobox', { name: 'Texture of material *' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Add' }))
  await waitFor(() => expect(block.components()['minecraft:flower_pottable']).toEqual({}))
})

it('shows a vanilla block without editing it', () => {
  const block = lantern({ writable: false })
  render(() => <ModelBlockLook preview={block.preview} id="placed" />)
  expect(screen.getByText('Vanilla block. It can’t be edited here.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Add material' })).toBeNull()
  expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull()
})
