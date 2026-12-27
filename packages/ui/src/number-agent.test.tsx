import { render } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createSignal } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { settled } from '../test/settled'
import { NumberField, Slider } from './controls'

const agent = createAgent()

it('lets an agent set a number field and a slider by label, within their bounds', async () => {
  const [count, setCount] = createSignal<number | null>(2)
  const [volume, setVolume] = createSignal(5)
  const view = render(() => (
    <>
      <NumberField label="Copies" value={count()} min={1} max={10} onValueChange={setCount} />
      <Slider label="Volume" value={volume()} min={0} max={10} onValueChange={setVolume} />
    </>
  ))
  await settled()
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
  const labels = entries.map(entry => entry.label)
  for (const label of ['Copies', 'Volume'])
    expect(labels, `${label} is missing from the snapshot`).toContain(label)

  const result = await agent.act({
    steps: [
      { ref: 'Copies', action: 'setValue', args: [7] },
      { ref: 'Volume', action: 'setValue', args: [3] }
    ]
  })
  expect(result.ok, result.error?.message).toBe(true)
  await settled()
  expect(count()).toBe(7)
  expect(volume()).toBe(3)
  view.unmount()
})
