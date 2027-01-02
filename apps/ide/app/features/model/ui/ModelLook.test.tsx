import { editJsonc, type Jsonc } from '@salplabs/json-source'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelLook } from './ModelLook'
import { TextureThumb, type LookController } from './ModelLookShared'
import { renderControllerRules, ruleReach } from './ModelLookRules'
import { colorHex, hexColor } from './ModelLookTints'
import type { ModelPreviewController } from './useModelRuntime'
import { pick } from '../../../../test/modelLook'

vi.mock('./ModelExpressionField', () => import('../../../../test/modelLook'))

function emptyLayers() {
  return {
    textureLayers: () => [],
    hiddenLayers: () => new Set<string>(),
    setLayerHidden: vi.fn(),
    highlightBones: vi.fn(),
    boneNames: () => ['body', 'head', 'chest', 'leg0', 'leg1'],
    renderFrame: () => ({ textures: [], passes: [] }),
    evaluateEntity: () => null,
    textureThumbnail: async () => null
  }
}

it('does not enable reordering grouped rules paired with an empty object', () => {
  const look = {
    id: 'controller.render.test',
    controller: () => ({ materials: [{ a: 'one', b: 'two' }, {}] }),
    model: () => ({
      materials: [
        { pattern: 'a', value: 'one' },
        { pattern: 'b', value: 'two' }
      ]
    })
  } as unknown as LookController
  expect(renderControllerRules(look, 'materials').movable()).toBe(false)
})

it("shows each render controller's state, arrays as galleries and rules with values now", async () => {
  const released = vi.fn()
  const exposed = {
    entity: () => ({
      definition: {
        description: {
          textures: { white: 'textures/entity/llama/white', brown: 'textures/entity/llama/brown' },
          materials: { default: 'llama' },
          render_controllers: [
            'controller.render.llama',
            { 'controller.render.llama_decor': 'query.is_chested' }
          ]
        },
        controllers: {},
        renderControllers: {
          'controller.render.llama': {
            arrays: { textures: { 'Array.skins': ['Texture.white', 'Texture.brown'] } },
            textures: ['Array.skins[query.variant]'],
            materials: [{ '*': 'Material.default' }],
            part_visibility: [{ '*': true }, { chest: 'query.is_chested' }]
          },
          'controller.render.llama_decor': { geometry: 'Geometry.decor' }
        }
      }
    }),
    highlightBones: vi.fn(),
    boneNames: () => ['body', 'head', 'chest', 'leg0', 'leg1'],
    entityOwnerPath: () => 'RP/entity/llama.entity.json',
    canWriteProject: () => false,
    textureLayers: () => ['textures/entity/llama/brown', 'textures/entity/llama/decor'],
    hiddenLayers: () => new Set<string>(),
    setLayerHidden: vi.fn(),
    renderFrame: () => ({ textures: ['textures/entity/llama/brown'], passes: [] }),
    evaluateEntity: (expression: string) => (expression === 'query.is_chested' ? 0 : null),
    textureThumbnail: async (path: string) => ({ url: `blob:${path}`, release: released })
  }
  const view = render(() => (
    <ModelLook preview={{ exposed } as unknown as ModelPreviewController} />
  ))
  const body = screen.getByRole('region', { name: 'Render controller controller.render.llama' })
  await waitFor(() =>
    expect(
      screen.getByRole('region', { name: 'Render controller controller.render.llama_decor' })
        .textContent
    ).toContain('Hidden')
  )
  expect(body.textContent).toContain('Showing')
  expect(body.textContent).toContain('llama')
  const gallery = screen.getByRole('list', { name: 'Array.skins' })
  await waitFor(() => expect(gallery.querySelectorAll('img')).toHaveLength(2))
  // The skin the controller picks now is marked.
  await waitFor(() =>
    expect(gallery.querySelector('[aria-current="true"]')?.textContent).toContain(
      'textures/entity/llama/brown'
    )
  )
  // The upper layer can be left out; the base always draws.
  fireEvent.click(screen.getByRole('switch', { name: 'Draw textures/entity/llama/decor' }))
  expect(exposed.setLayerHidden).toHaveBeenCalledWith('textures/entity/llama/decor', true)
  expect(screen.queryByRole('switch', { name: 'Draw textures/entity/llama/brown' })).toBeNull()
  const visibility = screen.getByRole('list', {
    name: 'Visible parts of controller.render.llama'
  })
  const chest = visibility.querySelector('[aria-label="visibility rule chest"]')!
  await waitFor(() => expect(chest.textContent).toContain('Hidden'))
  // Each rule says how many of the bones it matches it decides.
  await waitFor(() => expect(chest.textContent).toContain('1 bone'))
  const materials = screen.getByRole('list', { name: 'Materials of controller.render.llama' })
  expect(materials.textContent).toContain('5 bones')
  // A literal condition is its own value, not an error.
  expect(visibility.querySelector('[aria-label="visibility rule *"]')!.textContent).toContain(
    'Shown'
  )
  // Pointing at a rule outlines the bones its pattern matches.
  fireEvent.pointerEnter(chest)
  expect(exposed.highlightBones).toHaveBeenLastCalledWith('chest')
  fireEvent.pointerLeave(chest)
  expect(exposed.highlightBones).toHaveBeenLastCalledWith(null)
  // The layer shows the skin it draws now.
  expect(screen.getByRole('textbox', { name: 'Layer 1' })).toHaveProperty(
    'value',
    'Array.skins[query.variant]'
  )
  view.unmount()
  // Two gallery thumbnails and the layer's.
  expect(released).toHaveBeenCalledTimes(3)
})

it('reorders, moves and removes texture array entries in the render controller file', async () => {
  const file = 'RP/render_controllers/llama.render_controllers.json'
  let text = JSON.stringify(
    {
      format_version: '1.8.0',
      render_controllers: {
        'controller.render.llama': {
          arrays: {
            textures: { 'Array.skins': ['Texture.white', 'Texture.brown', 'Texture.gray'] }
          },
          textures: ['Array.skins[query.variant]']
        }
      }
    },
    null,
    2
  )
  const skins = () =>
    JSON.parse(text).render_controllers['controller.render.llama'].arrays.textures['Array.skins']
  const [definitions, setDefinitions] = createSignal(JSON.parse(text).render_controllers)
  const reloaded = vi.fn(async () => void setDefinitions(JSON.parse(text).render_controllers))
  const exposed = {
    entity: () => ({
      definition: {
        description: {
          textures: {
            white: 'textures/llama/white',
            brown: 'textures/llama/brown',
            gray: 'textures/llama/gray'
          },
          render_controllers: ['controller.render.llama']
        },
        controllers: {},
        renderControllers: definitions()
      }
    }),
    entityOwnerPath: () => 'RP/entity/llama.entity.json',
    canWriteProject: () => true,
    renderControllerToEdit: vi.fn(async () => ({ path: file, users: [] })),
    editRenderController: vi.fn(async (_id: string, change: (file: Jsonc) => Jsonc | null) => {
      const next = editJsonc(text, change)
      if (next === null) return 'does not fit'
      text = next
      await reloaded()
      return null
    }),
    ...emptyLayers()
  }
  render(() => <ModelLook preview={{ exposed } as unknown as ModelPreviewController} />)
  // A handle is picked up with Space, moved with Home or the arrows, and put down with Space.
  const move = (name: string, key: string) => {
    const handle = screen.getByRole('button', { name: `Move ${name}` })
    fireEvent.keyDown(handle, { key: ' ' })
    flush()
    fireEvent.keyDown(handle, { key })
    flush()
    fireEvent.keyDown(handle, { key: ' ' })
    flush()
  }
  await screen.findByRole('button', { name: 'Move Texture.gray' })
  move('Texture.gray', 'Home')
  await waitFor(() => expect(skins()).toEqual(['Texture.gray', 'Texture.white', 'Texture.brown']))
  expect(exposed.editRenderController).toHaveBeenCalledWith(
    'controller.render.llama',
    expect.any(Function)
  )
  expect(reloaded).toHaveBeenCalled()
  flush()
  move('Texture.white', 'ArrowDown')
  await waitFor(() => expect(skins()).toEqual(['Texture.gray', 'Texture.brown', 'Texture.white']))
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Remove Texture.brown from Array.skins' }))
  await waitFor(() => expect(skins()).toEqual(['Texture.gray', 'Texture.white']))
})

it("shows a vanilla controller's skins without editing, and offers a copy", async () => {
  const onDuplicated = vi.fn()
  const exposed = {
    entity: () => ({
      definition: {
        description: {
          textures: { default: 'textures/pig', baby: 'textures/pig_baby' },
          render_controllers: ['controller.render.pig']
        },
        controllers: {},
        renderControllers: {
          'controller.render.pig': {
            arrays: { textures: { 'Array.skins': ['Texture.default', 'Texture.baby'] } },
            textures: ['Array.skins[0]']
          }
        }
      }
    }),
    entityOwnerPath: () => 'RP/entity/llama.entity.json',
    canWriteProject: () => true,
    renderControllerToEdit: vi.fn(async () => ({
      error: 'Vanilla controller. Duplicate it to edit.'
    })),
    duplicateRenderController: vi.fn(async () => ({ id: 'controller.render.my_pig' })),
    ...emptyLayers()
  }
  render(() => (
    <ModelLook
      preview={{ exposed } as unknown as ModelPreviewController}
      onDuplicated={onDuplicated}
    />
  ))
  expect(await screen.findByText('Vanilla controller. Duplicate it to edit.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Move / })).toBeNull()
  expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }))
  await waitFor(() => expect(onDuplicated).toHaveBeenCalledWith('controller.render.my_pig'))
  expect(exposed.duplicateRenderController).toHaveBeenCalledWith('controller.render.pig')
})

it('edits a shared controller, naming the entities the edit changes too', async () => {
  const exposed = {
    entity: () => ({
      definition: {
        description: { render_controllers: ['controller.render.pig'] },
        controllers: {},
        renderControllers: {
          'controller.render.pig': {
            arrays: { textures: { 'Array.skins': ['Texture.default'] } },
            textures: ['Array.skins[0]']
          }
        }
      }
    }),
    entityOwnerPath: () => 'RP/entity/llama.entity.json',
    canWriteProject: () => true,
    renderControllerToEdit: vi.fn(async () => ({
      path: 'RP/render_controllers/pig.render_controllers.json',
      users: ['RP/entity/cow.entity.json', 'RP/entity/sheep.entity.json']
    })),
    ...emptyLayers()
  }
  render(() => <ModelLook preview={{ exposed } as unknown as ModelPreviewController} />)
  expect(
    await screen.findByText('Shared with 2 other entities. Changes affect them too.')
  ).toBeTruthy()
  expect(screen.getByRole('list', { name: 'Also drawn by' }).textContent).toContain(
    'cow.entity.json'
  )
  expect(screen.getByRole('button', { name: 'Move Texture.default' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Duplicate' })).toBeTruthy()
})

/** A llama whose controller and entity files the studio edits, reloading after each write. */
function editableLlama() {
  let controllerText = JSON.stringify(
    {
      format_version: '1.8.0',
      render_controllers: {
        'controller.render.llama': {
          arrays: { textures: { 'Array.skins': ['Texture.white'] } },
          textures: ['Array.skins[query.variant]'],
          materials: [{ '*': 'Material.default' }]
        }
      }
    },
    null,
    2
  )
  let entityText = JSON.stringify(
    {
      'minecraft:client_entity': {
        description: {
          identifier: 'demo:llama',
          textures: { white: 'textures/llama/white', decor: 'textures/llama/decor' },
          geometry: { default: 'geometry.llama', decor: 'geometry.llama.decor' },
          materials: { default: 'llama', decor: 'llama_decor' },
          render_controllers: ['controller.render.llama']
        }
      }
    },
    null,
    2
  )
  const read = () => ({
    description: JSON.parse(entityText)['minecraft:client_entity'].description,
    renderControllers: JSON.parse(controllerText).render_controllers
  })
  const [state, setState] = createSignal(read())
  const exposed = {
    entity: () => ({
      definition: { ...state(), controllers: {} }
    }),
    entityOwnerPath: () => 'RP/entity/llama.entity.json',
    canWriteProject: () => true,
    renderControllerToEdit: vi.fn(async () => ({
      path: 'RP/render_controllers/llama.render_controllers.json',
      users: []
    })),
    editRenderController: vi.fn(async (_id: string, change: (file: Jsonc) => Jsonc | null) => {
      const next = editJsonc(controllerText, change)
      if (next === null) return 'does not fit'
      controllerText = next
      setState(read())
      return null
    }),
    editEntity: vi.fn(async (change: (file: Jsonc) => Jsonc | null) => {
      const next = editJsonc(entityText, change)
      if (next === null) return 'does not fit'
      entityText = next
      setState(read())
      return null
    }),
    ...emptyLayers()
  }
  return {
    exposed,
    controller: () => JSON.parse(controllerText).render_controllers['controller.render.llama'],
    entries: () => JSON.parse(entityText)['minecraft:client_entity'].description.render_controllers
  }
}

const commit = (field: string, value: string) => {
  const input = screen.getByRole('textbox', { name: field })
  fireEvent.input(input, { target: { value } })
  fireEvent.blur(input, { target: { value } })
  flush()
}

it('edits when a controller draws, its geometry, its layers and its arrays', async () => {
  const llama = editableLlama()
  render(() => (
    <ModelLook preview={{ exposed: llama.exposed } as unknown as ModelPreviewController} />
  ))
  await screen.findByRole('button', { name: 'Move Texture.white' })

  commit('When controller.render.llama draws', 'query.is_chested')
  await waitFor(() =>
    expect(llama.entries()).toEqual([{ 'controller.render.llama': 'query.is_chested' }])
  )
  commit('When controller.render.llama draws', '')
  await waitFor(() => expect(llama.entries()).toEqual(['controller.render.llama']))

  const section = screen.getByRole('region', { name: 'Render controller controller.render.llama' })
  await pick('Pick the geometry controller.render.llama draws', 'Geometry.decor')
  await waitFor(() => expect(llama.controller().geometry).toBe('Geometry.decor'))
  // The panel stays as the entity reloads, so focus and folds stay too.
  expect(screen.getByRole('region', { name: 'Render controller controller.render.llama' })).toBe(
    section
  )
  // Any Molang can be written instead of picking.
  await pick('Pick the geometry controller.render.llama draws', 'Molang expression…')
  commit('Geometry controller.render.llama draws', '')
  await waitFor(() => expect(llama.controller().geometry).toBeUndefined())

  await pick('Add a layer to controller.render.llama', 'Texture.decor')
  await waitFor(() =>
    expect(llama.controller().textures).toEqual(['Array.skins[query.variant]', 'Texture.decor'])
  )
  commit('Layer 1', 'Array.skins[0]')
  await waitFor(() => expect(llama.controller().textures[0]).toBe('Array.skins[0]'))
  fireEvent.click(screen.getByRole('button', { name: 'Remove layer 2' }))
  await waitFor(() => expect(llama.controller().textures).toEqual(['Array.skins[0]']))

  await pick('Add to Array.skins', 'decor')
  await waitFor(() =>
    expect(llama.controller().arrays.textures['Array.skins']).toEqual([
      'Texture.white',
      'Texture.decor'
    ])
  )
  // Renaming an array renames what reads it.
  fireEvent.click(screen.getByRole('button', { name: 'Rename Array.skins' }))
  flush()
  const rename = screen.getByRole('textbox', { name: 'New name for Array.skins' })
  fireEvent.input(rename, { target: { value: 'Array.coats' } })
  flush()
  fireEvent.keyDown(rename, { key: 'Enter' })
  await waitFor(() => expect(llama.controller().textures).toEqual(['Array.coats[0]']))

  // A new geometry array starts with every geometry the entity declares.
  await pick("New array's kind", 'Geometry')
  fireEvent.input(screen.getByRole('textbox', { name: "New array's name" }), {
    target: { value: 'shapes' }
  })
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Add array' }))
  await waitFor(() =>
    expect(llama.controller().arrays.geometries).toEqual({
      'Array.shapes': ['Geometry.default', 'Geometry.decor']
    })
  )
  fireEvent.click(screen.getByRole('button', { name: 'Remove Array.shapes' }))
  await waitFor(() => expect(llama.controller().arrays.geometries).toBeUndefined())
})

it('edits material and visibility rules in the order the game applies them', async () => {
  const llama = editableLlama()
  render(() => (
    <ModelLook preview={{ exposed: llama.exposed } as unknown as ModelPreviewController} />
  ))
  await screen.findByRole('button', { name: 'Move Texture.white' })
  const add = (kind: string, bones: string) => {
    const field = screen.getByRole('combobox', { name: `New ${kind}'s bones` })
    fireEvent.input(field, { target: { value: bones } })
    flush()
    fireEvent.click(screen.getByRole('button', { name: `Add ${kind}` }))
  }

  add('material rule', 'leg*')
  await waitFor(() =>
    expect(llama.controller().materials).toEqual([
      { '*': 'Material.default' },
      { 'leg*': 'Material.default' }
    ])
  )
  await pick('Material of material rule 2', 'Material.decor')
  await waitFor(() => expect(llama.controller().materials[1]).toEqual({ 'leg*': 'Material.decor' }))
  // The later rule decides the legs; the first keeps the rest.
  const materials = () =>
    screen.getByRole('list', { name: 'Materials of controller.render.llama' }).textContent
  await waitFor(() => expect(materials()).toContain('3 bones'))
  const pattern = screen.getByRole('combobox', { name: 'Bones of material rule 2' })
  fireEvent.input(pattern, { target: { value: 'leg0' } })
  flush()
  fireEvent.keyDown(pattern, { key: 'Enter' })
  await waitFor(() => expect(llama.controller().materials[1]).toEqual({ leg0: 'Material.decor' }))
  // Moving the catch-all last overrides the leg rule.
  const handle = await screen.findByRole('button', { name: 'Move material rule 1' })
  fireEvent.keyDown(handle, { key: ' ' })
  flush()
  fireEvent.keyDown(handle, { key: 'ArrowDown' })
  flush()
  fireEvent.keyDown(handle, { key: ' ' })
  flush()
  await waitFor(() =>
    expect(llama.controller().materials).toEqual([
      { leg0: 'Material.decor' },
      { '*': 'Material.default' }
    ])
  )
  await waitFor(() => expect(materials()).toContain('Overridden'))
  fireEvent.click(screen.getByRole('button', { name: 'Remove material rule 1' }))
  await waitFor(() => expect(llama.controller().materials).toEqual([{ '*': 'Material.default' }]))

  // A controller without visibility rules gets its first.
  add('visibility rule', 'chest')
  await waitFor(() => expect(llama.controller().part_visibility).toEqual([{ chest: true }]))
  commit('Condition of visibility rule 1', 'query.is_chested')
  await waitFor(() =>
    expect(llama.controller().part_visibility).toEqual([{ chest: 'query.is_chested' }])
  )
})

it('counts the bones each rule decides, later rules winning', () => {
  expect(
    ruleReach(
      [
        { pattern: '*', value: 'true' },
        { pattern: 'leg*', value: 'false' },
        { pattern: 'tail', value: 'false' }
      ],
      ['body', 'leg0', 'leg1']
    )
  ).toEqual([
    { matched: 3, decided: 1 },
    { matched: 2, decided: 2 },
    { matched: 0, decided: 0 }
  ])
})

it('edits tints, uv animation and lighting', async () => {
  const llama = editableLlama()
  render(() => (
    <ModelLook preview={{ exposed: llama.exposed } as unknown as ModelPreviewController} />
  ))
  await screen.findByRole('button', { name: 'Move Texture.white' })

  // Tints stay folded until a controller sets some.
  fireEvent.click(screen.getByRole('button', { name: /^Tints/ }))
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Add colour tint' }))
  await waitFor(() => expect(llama.controller().color).toEqual({ r: 1, g: 1, b: 1, a: 1 }))
  commit('Colour g', 'variable.tint')
  await waitFor(() =>
    expect(llama.controller().color).toEqual({ r: 1, g: 'variable.tint', b: 1, a: 1 })
  )
  // A swatch shows only while red, green and blue are numbers.
  expect(screen.queryByRole('textbox', { name: 'Colour swatch' })).toBeNull()
  commit('Colour g', '0.5')
  await waitFor(() => expect(llama.controller().color.g).toBe(0.5))
  fireEvent.click(screen.getByRole('button', { name: 'Remove colour tint' }))
  await waitFor(() => expect(llama.controller().color).toBeUndefined())

  fireEvent.click(screen.getByRole('button', { name: 'Add UV animation' }))
  await waitFor(() => expect(llama.controller().uv_anim).toEqual({ offset: [0, 0], scale: [1, 1] }))
  commit('UV offset v', 'math.mod(query.life_time, 1)')
  await waitFor(() =>
    expect(llama.controller().uv_anim.offset).toEqual([0, 'math.mod(query.life_time, 1)'])
  )

  // Lighting stays folded until a controller sets some.
  expect(screen.queryByText('Filter lighting shows only in game.')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^Lighting/ }))
  flush()
  expect(screen.getByText('Filter lighting shows only in game.')).toBeTruthy()
  fireEvent.click(screen.getByRole('switch', { name: 'Ignore lighting' }))
  await waitFor(() => expect(llama.controller().ignore_lighting).toBe(true))
  commit('Light colour multiplier', '2')
  await waitFor(() => expect(llama.controller().light_color_multiplier).toBe(2))
  fireEvent.click(screen.getByRole('switch', { name: 'Ignore lighting' }))
  await waitFor(() => expect(llama.controller().ignore_lighting).toBeUndefined())
})

it('converts tints between channels and hex', () => {
  expect(colorHex({ r: '1', g: '0.5', b: '0', a: '1' })).toBe('#ff8000')
  expect(colorHex({ r: 'v.red', g: '0', b: '0', a: '1' })).toBeNull()
  expect(hexColor('#ff8000', 'q.hurt')).toEqual({ r: '1', g: '0.502', b: '0', a: 'q.hurt' })
  expect(hexColor('nope', '1')).toBeNull()
})

it('loads a missing thumbnail when the project index becomes ready', async () => {
  const [ready, setReady] = createSignal(false)
  const textureThumbnail = vi.fn(async () => (ready() ? { url: 'blob:ready', release() {} } : null))
  const preview = {
    exposed: { projectIndexReady: ready, textureThumbnail }
  } as unknown as ModelPreviewController
  const view = render(() => <TextureThumb preview={preview} path="textures/entity/pig" />)
  await waitFor(() => expect(textureThumbnail).toHaveBeenCalledOnce())
  setReady(true)
  flush()
  await waitFor(() => expect(view.container.querySelector('img')?.src).toBe('blob:ready'))
})
