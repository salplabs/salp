import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import {
  JigsawCreationWindow,
  StructureCreationWindow,
  WorldCreationWindow
} from './VoxelCreationWindows'
import { CreationWindows, type Creation } from './CreationWindows'
import { TextureCreationWindow } from './TextureCreationWindow'

type Request<Kind extends keyof Creation> = NonNullable<ReturnType<Creation[Kind]['request']>>
/** The window props for a dialog that is open with `request`. */
function dialog<Kind extends keyof Creation>(
  _kind: Kind,
  request: Request<Kind>,
  values: Partial<Creation[Kind]> = {}
) {
  const dialog = {
    request: () => request,
    isOpen: () => true,
    busy: () => false,
    error: () => null,
    close: vi.fn(),
    create: vi.fn(),
    ...values
  } as unknown as Creation[Kind] & { create: ReturnType<typeof vi.fn> }
  return { dialog, request }
}
const texture = (request: Partial<Request<'texture'>>) =>
  dialog(
    'texture',
    { mode: 'normal', directory: 'RP/textures', resourceRoot: 'RP', ...request },
    { packName: () => 'demo' }
  )

it('submits the native structure form once and rejects invalid or busy keyboard submission', async () => {
  const [busy, setBusy] = createSignal(false)
  const structure = dialog('structure', { directory: 'BP/structures', name: '' }, { busy })
  render(() => <StructureCreationWindow {...structure} />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'File name' })) as HTMLInputElement
  expect(name.form).toBeTruthy()
  fireEvent.input(name, { target: { value: 'invalid/path' } })
  flush()
  fireEvent.submit(name.form!)
  expect(structure.dialog.create).not.toHaveBeenCalled()
  fireEvent.input(name, { target: { value: 'House' } })
  flush()
  fireEvent.click(screen.getByRole('button', { name: /^Create$/ }))
  expect(structure.dialog.create).toHaveBeenCalledExactlyOnceWith({
    directory: 'BP/structures',
    name: 'House.mcstructure',
    size: { x: 8, y: 8, z: 8 },
    initialBlock: 'minecraft:air'
  })
  setBusy(true)
  flush()
  fireEvent.submit(name.form!)
  fireEvent.keyDown(name, { key: 'Enter', metaKey: true })
  expect(structure.dialog.create).toHaveBeenCalledOnce()
})

it('focuses the name of the jigsaw structure when only that window is open', async () => {
  const closed = { request: () => null, isOpen: () => false }
  const creation = {
    texture: closed,
    textureSetup: closed,
    structure: closed,
    jigsaw: dialog('jigsaw', { directory: 'BP/worldgen/structures' }).dialog,
    world: closed
  } as unknown as Creation
  render(() => <CreationWindows creation={creation} />)
  const name = await screen.findByRole('textbox', { name: 'Name' })
  await waitFor(() => expect(document.activeElement).toBe(name))
})

it('turns a jigsaw structure name into a file name', async () => {
  const jigsaw = dialog('jigsaw', { directory: 'BP/worldgen/structures' })
  render(() => <JigsawCreationWindow {...jigsaw} />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'Name' })) as HTMLInputElement
  fireEvent.submit(name.form!)
  fireEvent.input(name, { target: { value: 'ruins/tower' } })
  flush()
  fireEvent.submit(name.form!)
  expect(jigsaw.dialog.create).not.toHaveBeenCalled()
  fireEvent.input(name, { target: { value: 'Ruined Tower' } })
  flush()
  fireEvent.submit(name.form!)
  expect(jigsaw.dialog.create).toHaveBeenCalledExactlyOnceWith({
    directory: 'BP/worldgen/structures',
    name: 'ruined_tower'
  })
})

it('uses the same guarded form action for world Enter and Mod+Enter', async () => {
  const world = dialog('world', { directory: 'worlds', target: 'project' })
  render(() => <WorldCreationWindow {...world} />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'World name' })) as HTMLInputElement
  fireEvent.input(name, { target: { value: 'demo-world' } })
  flush()
  fireEvent.submit(name.form!)
  fireEvent.keyDown(name, { key: 'Enter', ctrlKey: true })
  expect(world.dialog.create).toHaveBeenCalledTimes(2)
  expect(world.dialog.create).toHaveBeenLastCalledWith({
    directory: 'worlds',
    name: 'demo-world',
    generator: 'superflat'
  })
})

it('offers the server generators when creating a server world', async () => {
  const world = dialog('world', { directory: 'worlds', target: 'server' })
  render(() => <WorldCreationWindow {...world} />)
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
  expect(world.dialog.create).toHaveBeenLastCalledWith({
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
  render(() => <TextureCreationWindow {...created} />)
  flush()
  expect(await screen.findByText(title)).toBeTruthy()
})

it('creates an item texture set without linking an unchecked atlas', async () => {
  const created = texture({ mode: 'item', directory: 'RP/textures/items', resourceRoot: 'RP' })
  render(() => <TextureCreationWindow {...created} />)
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
  expect(created.dialog.create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ linkJson: false, textureSet: true })
  )
  expect(screen.queryByText('RP/textures/item_texture.json')).toBeNull()
})

it('keeps texture input validation on both native submission paths', async () => {
  const created = texture({ mode: 'normal', directory: 'RP/textures', resourceRoot: 'RP' })
  render(() => <TextureCreationWindow {...created} />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'Texture name' })) as HTMLInputElement
  fireEvent.keyDown(name, { key: 'Enter', metaKey: true })
  expect(created.dialog.create).not.toHaveBeenCalled()
  fireEvent.input(name, { target: { value: 'stone' } })
  flush()
  fireEvent.submit(name.form!)
  expect(created.dialog.create).toHaveBeenCalledOnce()
  expect(created.dialog.create).toHaveBeenCalledWith(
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
  render(() => <StructureCreationWindow {...structure} />)
  flush()
  expect(await screen.findByText('BP/structures/house.mcstructure')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'File name' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^Create$/ }))
  expect(structure.dialog.create).toHaveBeenCalledExactlyOnceWith(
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
  render(() => <TextureCreationWindow {...created} />)
  flush()
  expect(await screen.findByText('RP/textures/stone.png.tga')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'Texture name' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Format' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^Create$/ }))
  expect(created.dialog.create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ name: 'stone.png.tga', extension: 'tga' })
  )
})

it('creates a texture set from the keyboard and resets the form for the next texture', async () => {
  const stone = { path: 'RP/textures/stone.png', width: 16, height: 64 }
  const [request, setRequest] = createSignal(stone)
  const closed = { request: () => null, isOpen: () => false }
  const setup = dialog('textureSetup', stone, { request })
  const creation = {
    texture: closed,
    textureSetup: setup.dialog,
    structure: closed,
    jigsaw: closed,
    world: closed
  } as unknown as Creation
  render(() => <CreationWindows creation={creation} />)
  flush()
  const box = (name: string) => screen.findByRole('checkbox', { name })
  const maps = { normal: false, heightmap: true, mer: true, mers: false }
  fireEvent.click(await box('Heightmap'))
  flush()
  fireEvent.keyDown(await box('Heightmap'), { key: 'Enter', metaKey: true })
  expect(setup.dialog.create).toHaveBeenCalledExactlyOnceWith(maps)
  setRequest({ ...stone, path: 'RP/textures/dirt.png' })
  flush()
  expect((await box('Heightmap')).getAttribute('aria-checked')).toBe('false')
})

it.each([
  ['Texture name', 'textures/items/ruby.png'],
  ['Folder', 'RP/textures/items']
])('links an item texture placed by its typed %s', async (field, value) => {
  const created = texture({ mode: 'normal', directory: 'RP', resourceRoot: 'RP' })
  render(() => <TextureCreationWindow {...created} />)
  flush()
  const name = (await screen.findByRole('textbox', { name: 'Texture name' })) as HTMLInputElement
  expect(screen.queryByRole('checkbox', { name: /^Link in/ })).toBeNull()
  fireEvent.input(name, { target: { value: 'ruby' } })
  fireEvent.input(screen.getByRole('textbox', { name: field }), { target: { value } })
  flush()
  expect(screen.getByRole('checkbox', { name: 'Link in item_texture.json' })).toBeTruthy()
  expect(screen.getByText('RP/textures/items/ruby.png')).toBeTruthy()
  fireEvent.submit(name.form!)
  expect(created.dialog.create).toHaveBeenCalledWith(
    expect.objectContaining({
      target: { mode: 'item', directory: 'RP/textures/items', resourceRoot: 'RP' },
      directory: 'RP/textures/items',
      linkJson: true
    })
  )
})
