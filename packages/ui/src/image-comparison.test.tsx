import { render, fireEvent } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { ImageComparison } from './image-comparison'
it('controls the image wipe with keyboard increments and clamping', () => {
  const change = vi.fn()
  const view = render(() => {
    const [position, setPosition] = createSignal(50)
    return (
      <ImageComparison
        before="before.png"
        after="after.png"
        position={position()}
        onPositionChange={value => {
          change(value)
          setPosition(value)
        }}
      />
    )
  })
  const slider = view.getByRole('slider', {
    name: 'Texture comparison position'
  }) as HTMLInputElement
  fireEvent.keyDown(slider, { key: 'ArrowRight', shiftKey: true })
  flush()
  expect(slider.value).toBe('60')
  expect(slider.getAttribute('aria-valuetext')).toBe('40% after')
  fireEvent.keyDown(slider, { key: 'Home' })
  flush()
  expect(slider.value).toBe('0')
  const calls = change.mock.calls.length
  fireEvent.keyDown(slider, { key: 'ArrowLeft' })
  flush()
  expect(change).toHaveBeenCalledTimes(calls)
  fireEvent.keyDown(slider, { key: 'End' })
  flush()
  expect(slider.value).toBe('100')
  view.getByAltText('Texture before change')
  view.getByAltText('Texture after change')
  view.unmount()
})
it('shows added or deleted images without an irrelevant comparison handle', () => {
  const view = render(() => (
    <ImageComparison after="added.png" position={50} onPositionChange={() => {}} />
  ))
  expect(view.queryByRole('slider')).toBeNull()
  view.getByAltText('Texture after change')
  view.unmount()
})

it('follows a press and drag anywhere on the stage, clamped to it, until release', async () => {
  const change = vi.fn()
  const view = render(() => (
    <ImageComparison
      before="before.png"
      after="after.png"
      position={50}
      onPositionChange={change}
    />
  ))
  const track = view.container.querySelector<HTMLElement>('[data-slot="slider-track"]')!
  const control = view.container.querySelector<HTMLElement>('[data-slot="slider-control"]')!
  vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({
    left: 10,
    width: 200,
    right: 210,
    top: 0,
    bottom: 100,
    height: 100
  } as DOMRect)
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const at = { pointerId: 7, button: 0, buttons: 1, isPrimary: true, clientY: 50 }
  fireEvent.pointerDown(control, { ...at, clientX: 60 })
  await frame()
  expect(change).toHaveBeenLastCalledWith(25)
  fireEvent.pointerMove(document, { ...at, clientX: 300 })
  await frame()
  expect(change).toHaveBeenLastCalledWith(100)
  fireEvent.pointerUp(document, { ...at, buttons: 0, clientX: 300 })
  await frame()
  const count = change.mock.calls.length
  fireEvent.pointerMove(document, { ...at, buttons: 0, clientX: 10 })
  await frame()
  expect(change).toHaveBeenCalledTimes(count)
  view.unmount()
  vi.restoreAllMocks()
})
