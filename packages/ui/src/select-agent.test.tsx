import { render } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createSignal } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { Select } from './controls/select'

const agent = createAgent()

it('lets an agent find a select by its label, list its choices and change it', async () => {
  const changed = vi.fn()
  const view = render(() => {
    const [value, setValue] = createSignal<string | null>('entity')
    return (
      <Select
        label="Resource kind"
        clearable
        value={value()}
        onValueChange={next => {
          changed(next)
          setValue(next)
        }}
        options={[
          { value: 'entity', label: 'Entity' },
          { value: 'block', label: 'Block' },
          { value: 'item', label: 'Item', disabled: true }
        ]}
      />
    )
  })
  await settled()
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
  const select = entries.find(entry => entry.component === 'select')
  expect(select?.label).toBe('Resource kind')
  expect(select?.value).toBe('entity')

  const found = await agent.query({ within: 'Resource kind' })
  if ('error' in found) throw new Error(found.error)
  expect(found[0]?.items?.map(item => item.label)).toEqual(['Entity', 'Block', 'Item'])

  const result = await agent.act({
    steps: [{ ref: 'Resource kind', action: 'setValue', args: ['block'] }]
  })
  expect(result.ok, result.error?.message).toBe(true)
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith('block'))
  view.unmount()
})
