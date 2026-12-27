import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import {
  JigsawCreationWindow,
  StructureCreationWindow,
  WorldCreationWindow
} from './VoxelCreationWindows'
import { CreationWindowsGate } from './NativeWindows'
import { TextureCreationWindow } from './TextureCreationWindow'
import { TextureSetupWindow } from './TextureSetupWindow'
import type { CreationCommands, CreationSnapshot } from './creationContracts'

const commands = () =>
  ({
    close: vi.fn(),
    structure: vi.fn(),
    jigsaw: vi.fn(),
    world: vi.fn(),
    texture: vi.fn(),
    animation: vi.fn(),
    textureSet: vi.fn()
  }) satisfies CreationCommands

it('submits the native structure form once and rejects invalid or busy keyboard submission', async () => {
  const actions = commands()
  let pending!: (value: boolean) => unknown
  render(() => {
    const [busy, setBusy] = createSignal(false)
    pending = setBusy
    return (
      <StructureCreationWindow
        state={{
          open: true,
          directory: 'BP/structures',
          name: '',
          busy: busy(),
          error: null
        }}
        commands={actions}
      />
    )
  })
  flush()
  const name = (await screen.findByRole('textbox', { name: 'File name' })) as HTMLInputElement
  expect(name.form).toBeTruthy()
  fireEvent.input(name, { target: { value: 'invalid/path' } })
  flush()
  fireEvent.submit(name.form!)
  expect(actions.structure).not.toHaveBeenCalled()
  fireEvent.input(name, { target: { value: 'House' } })
  flush()
  fireEvent.click(screen.getByRole('button', { name: /^Create$/ }))
  expect(actions.structure).toHaveBeenCalledExactlyOnceWith({
    directory: 'BP/structures',
    name: 'House.mcstructure',
    size: { x: 8, y: 8, z: 8 },
    initialBlock: 'minecraft:air'
  })
  pending(true)
  flush()
  fireEvent.submit(name.form!)
  fireEvent.keyDown(name, { key: 'Enter', metaKey: true })
  expect(actions.structure).toHaveBeenCalledOnce()
})

it('loads the windows when the jigsaw structure is the first one opened', async () => {
  const idle = { open: false, busy: false, error: null }
  const state: CreationSnapshot = {
    namespace: null,
    texture: { ...idle, target: { mode: 'normal', directory: '', resourceRoot: 'RP' } },
    structure: { ...idle, directory: '', name: '' },
    jigsaw: { ...idle, open: true, directory: 'BP/worldgen/structures' },
    world: { ...idle, directory: '', target: 'project' },
    setup: { ...idle, kind: 'animation', path: '', width: 0, height: 0 }
  }
  const model = { getSnapshot: () => state, subscribe: () => () => {}, commands: commands() }
  render(() => <CreationWindowsGate model={model} />)
  const name = await screen.findByRole('textbox', { name: 'Name' })
  await waitFor(() => expect(document.activeElement).toBe(name))
})

it('turns a jigsaw structure name into a file name', async () => {
  const actions = commands()
  render(() => (
    <JigsawCreationWindow
      state={{ open: true, directory: 'BP/worldgen/structures', busy: false, error: null }}
      commands={actions}
    />
  ))
  flush()
  const name = (await screen.findByRole('textbox', { name: 'Name' })) as HTMLInputElement
  fireEvent.submit(name.form!)
  fireEvent.input(name, { target: { value: 'ruins/tower' } })
  flush()
  fireEvent.submit(name.form!)
  expect(actions.jigsaw).not.toHaveBeenCalled()
  fireEvent.input(name, { target: { value: 'Ruined Tower' } })
  flush()
  fireEvent.submit(name.form!)
  expect(actions.jigsaw).toHaveBeenCalledExactlyOnceWith({
    directory: 'BP/worldgen/structures',
    name: 'ruined_tower'
  })
})

it('uses the same guarded form action for world Enter and Mod+Enter', async () => {
  const actions = commands()
  render(() => (
    <WorldCreationWindow
      state={{ open: true, directory: 'worlds', target: 'project', busy: false, error: null }}
      commands={actions}
    />
  ))
  flush()
  const name = (await screen.findByRole('textbox', { name: 'World name' })) as HTMLInputElement
  fireEvent.input(name, { target: { value: 'demo-world' } })
  flush()
  fireEvent.submit(name.form!)
  fireEvent.keyDown(name, { key: 'Enter', ctrlKey: true })
  expect(actions.world).toHaveBeenCalledTimes(2)
  expect(actions.world).toHaveBeenLastCalledWith({
    directory: 'worlds',
    name: 'demo-world',
    generator: 'superflat'
  })
})

it('offers the server generators when creating a server world', async () => {
  const actions = commands()
  render(() => (
    <WorldCreationWindow
      state={{ open: true, directory: 'worlds', target: 'server', busy: false, error: null }}
      commands={actions}
    />
  ))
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
  expect(actions.world).toHaveBeenLastCalledWith({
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
  render(() => (
    <TextureCreationWindow
      state={{
        open: true,
        target: { mode, directory: 'RP/textures', resourceRoot: 'RP' },
        busy: false,
        error: null
      }}
      namespace="demo"
      commands={commands()}
    />
  ))
  flush()
  expect(await screen.findByText(title)).toBeTruthy()
})

it('creates an item texture set without linking an unchecked atlas', async () => {
  const actions = commands()
  render(() => (
    <TextureCreationWindow
      state={{
        open: true,
        target: { mode: 'item', directory: 'RP/textures/items', resourceRoot: 'RP' },
        busy: false,
        error: null
      }}
      namespace="demo"
      commands={actions}
    />
  ))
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
  expect(actions.texture).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ linkJson: false, textureSet: true })
  )
  expect(screen.queryByText('RP/textures/item_texture.json')).toBeNull()
})

it('keeps texture input validation on both native submission paths', async () => {
  const actions = commands()
  render(() => (
    <TextureCreationWindow
      state={{
        open: true,
        target: { mode: 'normal', directory: 'RP/textures', resourceRoot: 'RP' },
        busy: false,
        error: null
      }}
      namespace="demo"
      commands={actions}
    />
  ))
  flush()
  const name = (await screen.findByRole('textbox', { name: 'Texture name' })) as HTMLInputElement
  fireEvent.keyDown(name, { key: 'Enter', metaKey: true })
  expect(actions.texture).not.toHaveBeenCalled()
  fireEvent.input(name, { target: { value: 'stone' } })
  flush()
  fireEvent.submit(name.form!)
  expect(actions.texture).toHaveBeenCalledOnce()
  expect(actions.texture).toHaveBeenCalledWith(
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
  const actions = commands()
  render(() => (
    <StructureCreationWindow
      state={{
        open: true,
        directory: 'BP/structures',
        name: 'house',
        busy: false,
        error: null
      }}
      commands={actions}
    />
  ))
  flush()
  expect(await screen.findByText('BP/structures/house.mcstructure')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'File name' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^Create$/ }))
  expect(actions.structure).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ directory: 'BP/structures', name: 'house.mcstructure' })
  )
})

it('does not ask again for a texture name and format typed in the Explorer', async () => {
  const actions = commands()
  render(() => (
    <TextureCreationWindow
      state={{
        open: true,
        target: {
          mode: 'normal',
          directory: 'RP/textures',
          resourceRoot: 'RP',
          name: 'stone.png',
          extension: 'tga'
        },
        busy: false,
        error: null
      }}
      namespace="demo"
      commands={actions}
    />
  ))
  flush()
  expect(await screen.findByText('RP/textures/stone.png.tga')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'Texture name' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Format' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^Create$/ }))
  expect(actions.texture).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ name: 'stone.png.tga', extension: 'tga' })
  )
})

it('submits inferred texture animation through the shared keyboard primary action', async () => {
  const actions = commands()
  render(() => (
    <TextureSetupWindow
      state={{
        open: true,
        kind: 'animation',
        path: 'RP/textures/stone.png',
        width: 16,
        height: 64,
        busy: false,
        error: null
      }}
      commands={actions}
    />
  ))
  flush()
  const frames = await screen.findByRole('textbox', { name: 'Frame count' })
  fireEvent.keyDown(frames, { key: 'Enter', metaKey: true })
  expect(actions.animation).toHaveBeenCalledExactlyOnceWith({ frameCount: 4, ticksPerFrame: 10 })
})

it.each([
  ['Texture name', 'textures/items/ruby.png'],
  ['Folder', 'RP/textures/items']
])('links an item texture placed by its typed %s', async (field, value) => {
  const actions = commands()
  render(() => (
    <TextureCreationWindow
      state={{
        open: true,
        target: { mode: 'normal', directory: 'RP', resourceRoot: 'RP' },
        busy: false,
        error: null
      }}
      namespace="demo"
      commands={actions}
    />
  ))
  flush()
  const name = (await screen.findByRole('textbox', { name: 'Texture name' })) as HTMLInputElement
  expect(screen.queryByRole('checkbox', { name: /^Link in/ })).toBeNull()
  fireEvent.input(name, { target: { value: 'ruby' } })
  fireEvent.input(screen.getByRole('textbox', { name: field }), { target: { value } })
  flush()
  expect(screen.getByRole('checkbox', { name: 'Link in item_texture.json' })).toBeTruthy()
  expect(screen.getByText('RP/textures/items/ruby.png')).toBeTruthy()
  fireEvent.submit(name.form!)
  expect(actions.texture).toHaveBeenCalledWith(
    expect.objectContaining({
      target: { mode: 'item', directory: 'RP/textures/items', resourceRoot: 'RP' },
      directory: 'RP/textures/items',
      linkJson: true
    })
  )
})
