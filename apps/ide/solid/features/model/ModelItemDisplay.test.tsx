import { render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal } from 'solid-js'
import { expect, it, vi } from 'vitest'
import {
  createItemDisplayPreview,
  type ItemDisplayViewer
} from '../../../app/features/model/runtime/itemDisplayPreview'
import { ModelItemDisplayMenu, ModelItemDisplayStatus } from './ModelItemDisplay'
import type { ModelPreviewController } from './useModelRuntime'

const geometry = (item_display_transforms?: unknown) => ({
  description: { identifier: 'geometry.lamp', texture_width: 16, texture_height: 16 },
  bones: [{ name: 'lamp', cubes: [{ origin: [-8, 0, -8], size: [16, 32, 16], uv: [0, 0] }] }],
  ...(item_display_transforms ? { item_display_transforms } : {})
})

function mount(options: { transforms?: unknown; isBlock?: boolean; format?: string }) {
  const setItemDisplay = vi.fn<NonNullable<ItemDisplayViewer['setItemDisplay']>>()
  const [shown, setShown] = createSignal(geometry(options.transforms))
  let display!: ReturnType<typeof createItemDisplayPreview>
  render(() => {
    display = createItemDisplayPreview({
      viewer: () => ({ setItemDisplay }),
      geometry: shown as never,
      formatVersion: () => options.format ?? '1.21.110',
      isBlock: () => options.isBlock ?? true
    })
    const preview = { exposed: display } as unknown as ModelPreviewController
    return (
      <>
        <ModelItemDisplayMenu preview={preview} />
        <ModelItemDisplayStatus preview={preview} />
      </>
    )
  })
  return { display, setItemDisplay, setShown }
}

it('shows a block in the inventory, and follows its transform while it is edited', async () => {
  const { display, setItemDisplay, setShown } = mount({})
  expect(screen.getByRole('button', { name: 'Show as item' })).toBeTruthy()
  display.showItemDisplay('gui')
  const status = await screen.findByRole('status')
  expect(status.textContent).toContain('Inventory')
  expect(status.textContent).toContain('Turn 30, 225, 0°')
  expect(status.textContent).toContain('game defaults')
  expect(setItemDisplay).toHaveBeenLastCalledWith(
    expect.objectContaining({ key: 'gui', view: 'back' })
  )

  setShown(geometry({ gui: { rotation: [0, 90, 0] } }))
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Turn 0, 90, 0°'))
  expect(screen.getByRole('status').textContent).not.toContain('game defaults')

  display.showItemDisplay(null)
  await waitFor(() => expect(setItemDisplay).toHaveBeenLastCalledWith(null))
  expect(screen.queryByRole('status')).toBeNull()
})

it('says why a context cannot be shown, and keeps the model as it is', async () => {
  const { display, setItemDisplay } = mount({ format: '1.12.0' })
  display.showItemDisplay('ground')
  expect((await screen.findByRole('status')).textContent).toContain('1.21.20')
  expect(setItemDisplay).toHaveBeenLastCalledWith(null)
})

it('stays out of the way of entity geometry', () => {
  mount({ isBlock: false })
  expect(screen.queryByRole('button', { name: 'Show as item' })).toBeNull()
})
