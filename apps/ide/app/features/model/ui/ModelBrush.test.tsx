import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it } from 'vitest'
import { ModelBrush } from './ModelBrush'
import type { ModelPreviewController } from './useModelRuntime'

it('picks up and puts down the brush, and puts it down when Paint closes', () => {
  const [brush, setBrush] = createSignal<{ color: readonly number[]; size: number } | null>(null)
  const exposed = {
    canPaint: () => true,
    brush,
    setBrush: (next: { color: readonly number[]; size: number } | null) => void setBrush(next)
  }
  const view = render(() => (
    <ModelBrush preview={{ exposed } as unknown as ModelPreviewController} />
  ))
  fireEvent.click(screen.getByRole('button', { name: 'Paint on model' }))
  flush()
  expect(brush()).toEqual({ color: [255, 255, 255, 255], size: 1 })
  fireEvent.click(screen.getByRole('button', { name: 'Paint on model' }))
  flush()
  expect(brush()).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Paint on model' }))
  flush()
  expect(brush()).not.toBeNull()
  view.unmount()
  flush()
  expect(brush()).toBeNull()
})
