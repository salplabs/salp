import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createSignal } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { settled } from '../test/settled'
import { ColorPlane } from './color-plane'

it('steps hue and brightness from the keyboard in hex, and names its parts for agents', async () => {
  const [color, setColor] = createSignal('#ff0000')
  render(() => (
    <ColorPlane
      ariaLabel="Brush color"
      areaLabel="Saturation and brightness"
      hueLabel="Hue"
      value={color()}
      onValueChange={setColor}
    />
  ))
  await settled()
  const hue = screen.getByRole('slider', { name: 'Hue' })
  fireEvent.keyDown(hue, { key: 'ArrowUp' })
  await settled()
  expect(color()).toMatch(/^#[0-9a-f]{6}$/)
  expect(color()).not.toBe('#ff0000')
  const area = screen.getByRole('slider', { name: 'Saturation and brightness' })
  const before = color()
  fireEvent.keyDown(area, { key: 'ArrowDown', shiftKey: true })
  await settled()
  expect(color()).not.toBe(before)
  const entries = createAgent()
    .snapshot()
    .filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
})
