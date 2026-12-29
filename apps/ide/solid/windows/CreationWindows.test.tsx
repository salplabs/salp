import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import {
  JigsawCreationWindow,
  StructureCreationWindow,
  WorldCreationWindow
} from './VoxelCreationWindows'
import { CreationWindows } from './CreationWindows'
import { TextureCreationWindow } from './TextureCreationWindow'
import { TextureSetupWindow } from './TextureSetupWindow'
import type { CreationDependencies } from '../runtime/serviceContracts'

type Dialogs = Pick<CreationDependencies, 'texture' | 'structure' | 'jigsaw' | 'world'>
/** One creation dialog of the page, open with `values`. */
function dialog<K extends keyof Dialogs>(_kind: K, values: Partial<Dialogs[K]>) {
  return { open: true, creating: false, error: null, create: vi.fn(), ...values } as Dialogs[K] & {
    create: ReturnType<typeof vi.fn>
  }
}
const texture = (target: Partial<Dialogs['texture']['target']>) =>
  dialog('texture', {
    target: { mode: 'normal', directory: 'RP/textures', resourceRoot: 'RP', ...target }
  })

it('submits the native structure form once and rejects invalid or busy keyboard submission', async () => {
  const [creating, setCreating] = createSignal(false)
  const structure = Object.defineProperty(
    dialog('structure', { directory: 'BP/structures', name: '' }),
    'creating',
    { get: creating }
  )
  render(() => <StructureCreationWindow dialog={structure} />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'File name' })) as HTMLInputElement
  expect(name.form).toBeTruthy()
  fireEvent.input(name, { target: { value: 'invalid/path' } })
  flush()
  fireEvent.submit(name.form!)
  expect(structure.create).not.toHaveBeenCalled()
  fireEvent.input(name, { target: { value: 'House' } })
  flush()
  fireEvent.click(screen.getByRole('button', { name: /^Create$/ }))
  expect(structure.create).toHaveBeenCalledExactlyOnceWith({
    directory: 'BP/structures',
    name: 'House.mcstructure',
    size: { x: 8, y: 8, z: 8 },
    initialBlock: 'minecraft:air'
  })
  setCreating(true)
  flush()
  fireEvent.submit(name.form!)
  fireEvent.keyDown(name, { key: 'Enter', metaKey: true })
  expect(structure.create).toHaveBeenCalledOnce()
})

it('focuses the name of the jigsaw structure when only that window is open', async () => {
  const page = {
    command: { projectNamespace: null },
    library: { workspace: { project: () => null } },
    texture: { ...texture({}), open: false, setupOpen: false },
    structure: dialog('structure', { open: false, directory: '', name: '' }),
    jigsaw: dialog('jigsaw', { directory: 'BP/worldgen/structures' }),
    world: dialog('world', { open: false, directory: '', target: 'project' })
  } as unknown as CreationDependencies
  render(() => <CreationWindows page={page} />)
  const name = await screen.findByRole('textbox', { name: 'Name' })
  await waitFor(() => expect(document.activeElement).toBe(name))
})

it('turns a jigsaw structure name into a file name', async () => {
  const jigsaw = dialog('jigsaw', { directory: 'BP/worldgen/structures' })
  render(() => <JigsawCreationWindow dialog={jigsaw} />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'Name' })) as HTMLInputElement
  fireEvent.submit(name.form!)
  fireEvent.input(name, { target: { value: 'ruins/tower' } })
  flush()
  fireEvent.submit(name.form!)
  expect(jigsaw.create).not.toHaveBeenCalled()
  fireEvent.input(name, { target: { value: 'Ruined Tower' } })
  flush()
  fireEvent.submit(name.form!)
  expect(jigsaw.create).toHaveBeenCalledExactlyOnceWith({
    directory: 'BP/worldgen/structures',
    name: 'ruined_tower'
  })
})

it('uses the same guarded form action for world Enter and Mod+Enter', async () => {
  const world = dialog('world', { directory: 'worlds', target: 'project' })
  render(() => <WorldCreationWindow dialog={world} />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'World name' })) as HTMLInputElement
  fireEvent.input(name, { target: { value: 'demo-world' } })
  flush()
  fireEvent.submit(name.form!)
  fireEvent.keyDown(name, { key: 'Enter', ctrlKey: true })
  expect(world.create).toHaveBeenCalledTimes(2)
  expect(world.create).toHaveBeenLastCalledWith({
    directory: 'worlds',
    name: 'demo-world',
    generator: 'superflat'
  })
})

it('offers the server generators when creating a server world', async () => {
  const world = dialog('world', { directory: 'worlds', target: 'server' })
  render(() => <WorldCreationWindow dialog={world} />)
  flush()
  expect(screen.getByText('Create a server world')).toBeTruthy()
  const name = (await screen.findByRole('textbox', { name: 'World name' })) as HTMLInputElement
  const generator = screen.getByRole('combobox', { name: 'Generator' })
  expect(generator.textContent).toBe('Flat')
  fireEvent.keyDown(generator, { key: 'ArrowDown' })
  await waitFor(() => expect(document.querySelector('[role=option][data-key=normal]')).toBeTruthy())
  fireEvent.click(document.querySelector('[role=option][data-key=normal]')!)
  flush()
  fireEvent.submit(name.form!)
  expect(world.create).toHaveBeenLastCalledWith({
    directory: 'worlds',
    name: 'Test World',
    generator: 'normal'
  })
})

it.each([
  ['normal', 'Create a texture'],
  ['item', 'Create an item texture'],
  ['block', 'Create a block texture']
] as const)('titles %s texture creation "%s"', async (mode, title) => {
  const created = texture({ mode, directory: 'RP/textures', resourceRoot: 'RP' })
  render(() => <TextureCreationWindow dialog={created} namespace="demo" />)
  flush()
  expect(await screen.findByText(title)).toBeTruthy()
})

it('creates an item texture set without linking an unchecked atlas', async () => {
  const created = texture({ mode: 'item', directory: 'RP/textures/items', resourceRoot: 'RP' })
  render(() => <TextureCreationWindow dialog={created} namespace="demo" />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'Texture name' })) as HTMLInputElement
  fireEvent.input(name, { target: { value: 'ruby' } })
  flush()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Link in item_texture.json' }))
  flush()
  fireEvent.click(screen.getByRole('checkbox', { name: /Create texture set/ }))
  flush()
  expect(screen.getByText('RP/textures/items/ruby.texture_set.json')).toBeTruthy()
  fireEvent.submit(name.form!)
  expect(created.create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ linkJson: false, textureSet: true })
  )
  expect(screen.queryByText('RP/textures/item_texture.json')).toBeNull()
})

it('keeps texture input validation on both native submission paths', async () => {
  const created = texture({ mode: 'normal', directory: 'RP/textures', resourceRoot: 'RP' })
  render(() => <TextureCreationWindow dialog={created} namespace="demo" />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'Texture name' })) as HTMLInputElement
  fireEvent.keyDown(name, { key: 'Enter', metaKey: true })
  expect(created.create).not.toHaveBeenCalled()
  fireEvent.input(name, { target: { value: 'stone' } })
  flush()
  fireEvent.submit(name.form!)
  expect(created.create).toHaveBeenCalledOnce()
  expect(created.create).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'stone',
      directory: 'RP/textures',
      width: 16,
      height: 16,
      extension: 'png'
    })
  )
})

it('does not ask again for a structure name typed in the Explorer', async () => {
  const structure = dialog('structure', { directory: 'BP/structures', name: 'house' })
  render(() => <StructureCreationWindow dialog={structure} />)
  flush()
  expect(await screen.findByText('BP/structures/house.mcstructure')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'File name' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^Create$/ }))
  expect(structure.create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ directory: 'BP/structures', name: 'house.mcstructure' })
  )
})

it('does not ask again for a texture name and format typed in the Explorer', async () => {
  const created = texture({
    mode: 'normal',
    directory: 'RP/textures',
    resourceRoot: 'RP',
    name: 'stone.png',
    extension: 'tga'
  })
  render(() => <TextureCreationWindow dialog={created} namespace="demo" />)
  flush()
  expect(await screen.findByText('RP/textures/stone.png.tga')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'Texture name' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Format' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^Create$/ }))
  expect(created.create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ name: 'stone.png.tga', extension: 'tga' })
  )
})

it('submits inferred texture animation through the shared keyboard primary action', async () => {
  const createAnimation = vi.fn()
  const animated = {
    ...texture({}),
    setupOpen: true,
    setupKind: 'animation' as const,
    setupPath: 'RP/textures/stone.png',
    setupWidth: 16,
    setupHeight: 64,
    createAnimation
  }
  render(() => <TextureSetupWindow dialog={animated} />)
  flush()
  const frames = await screen.findByRole('textbox', { name: 'Frame count' })
  fireEvent.keyDown(frames, { key: 'Enter', metaKey: true })
  expect(createAnimation).toHaveBeenCalledExactlyOnceWith({ frameCount: 4, ticksPerFrame: 10 })
})

it.each([
  ['Texture name', 'textures/items/ruby.png'],
  ['Folder', 'RP/textures/items']
])('links an item texture placed by its typed %s', async (field, value) => {
  const created = texture({ mode: 'normal', directory: 'RP', resourceRoot: 'RP' })
  render(() => <TextureCreationWindow dialog={created} namespace="demo" />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'Texture name' })) as HTMLInputElement
  expect(screen.queryByRole('checkbox', { name: /^Link in/ })).toBeNull()
  fireEvent.input(name, { target: { value: 'ruby' } })
  fireEvent.input(screen.getByRole('textbox', { name: field }), { target: { value } })
  flush()
  expect(screen.getByRole('checkbox', { name: 'Link in item_texture.json' })).toBeTruthy()
  expect(screen.getByText('RP/textures/items/ruby.png')).toBeTruthy()
  fireEvent.submit(name.form!)
  expect(created.create).toHaveBeenCalledWith(
    expect.objectContaining({
      target: { mode: 'item', directory: 'RP/textures/items', resourceRoot: 'RP' },
      directory: 'RP/textures/items',
      linkJson: true
    })
  )
})
