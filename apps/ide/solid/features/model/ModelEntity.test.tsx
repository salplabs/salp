import { editJsonc, type Jsonc } from '@salplabs/json-source'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelEntity } from './ModelEntity'
import type { PartsSelection } from './ModelParts'
import type { ModelPreviewController } from './useModelRuntime'

const file = `{
  "format_version": "1.10.0",
  "minecraft:client_entity": {
    "description": {
      "identifier": "demo:pig",
      "geometry": { "default": "geometry.pig", "saddle": "geometry.pig.saddle" },
      "spawn_egg": { "base_color": "#f0a5a2", "overlay_color": "#db635f" }
    }
  }
}`

function setup() {
  const [text, setText] = createSignal(file)
  const description = () =>
    JSON.parse(text())['minecraft:client_entity'].description as Record<string, unknown>
  const exposed = {
    entity: () => ({ definition: { description: description(), controllers: {} } }),
    canWriteProject: () => true,
    itemTextureNames: vi.fn(async () => ['pig_egg', 'cow_egg']),
    editEntity: vi.fn(async (change: (file: Jsonc) => Jsonc | null) => {
      const next = editJsonc(text(), change)
      if (next === null) return 'does not fit'
      setText(next)
      return null
    })
  }
  const selection = { setNotice: vi.fn() } as unknown as PartsSelection
  render(() => (
    <ModelEntity preview={{ exposed } as unknown as ModelPreviewController} selection={selection} />
  ))
  return { description, exposed }
}

it('switches the spawn egg between colours and a texture, writing the file', async () => {
  const { description } = setup()
  fireEvent.click(screen.getByRole('radio', { name: 'Texture' }))
  await waitFor(() =>
    expect(description().spawn_egg).toEqual({ texture: 'spawn_egg', texture_index: 0 })
  )
  // Picked from the names item_texture.json declares, or typed.
  const texture = await screen.findByRole('combobox', { name: 'Spawn egg texture' })
  fireEvent.input(texture, { target: { value: 'pig' } })
  flush()
  fireEvent.click(await screen.findByRole('option', { name: 'pig_egg' }))
  await waitFor(() =>
    expect(description().spawn_egg).toEqual({ texture: 'pig_egg', texture_index: 0 })
  )
  fireEvent.input(texture, { target: { value: 'demo_egg' } })
  flush()
  fireEvent.click(await screen.findByRole('option', { name: /Use demo_egg/ }))
  await waitFor(() =>
    expect(description().spawn_egg).toEqual({ texture: 'demo_egg', texture_index: 0 })
  )
})

it('writes held item and armour flags, leaving defaults out of the file', async () => {
  const { description, exposed } = setup()
  fireEvent.click(screen.getByRole('switch', { name: 'Hide armour' }))
  await waitFor(() => expect(description().hide_armor).toBe(true))
  fireEvent.click(screen.getByRole('switch', { name: 'Hide armour' }))
  await waitFor(() => expect('hide_armor' in description()).toBe(false))
  expect(exposed.editEntity).toHaveBeenCalledTimes(2)
})

it('writes a run of arrow-key steps as one change', async () => {
  vi.useFakeTimers()
  try {
    const { description, exposed } = setup()
    const scale = screen.getByRole('spinbutton', { name: 'Held item scale' })
    for (let step = 0; step < 3; step++) {
      fireEvent.keyDown(scale, { key: 'ArrowUp' })
      flush()
    }
    expect(exposed.editEntity).not.toHaveBeenCalled()
    vi.advanceTimersByTime(500)
    await vi.waitFor(() => expect(exposed.editEntity).toHaveBeenCalledTimes(1))
    expect(description().held_item_scale).toBeCloseTo(1.15)
  } finally {
    vi.useRealTimers()
  }
})
