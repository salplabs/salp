import { render } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createSignal } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { Combobox } from './controls/combobox'

const agent = createAgent()

it('lets an agent search a combobox by its label and choose an option', async () => {
  const changed = vi.fn()
  const view = render(() => {
    const [value, setValue] = createSignal<string | null>(null)
    const [query, setQuery] = createSignal('')
    return (
      <Combobox
        label="Resource"
        clearable
        value={value()}
        onValueChange={next => {
          changed(next)
          setValue(next)
        }}
        query={query()}
        onQueryChange={setQuery}
        options={[
          { value: 'entity', label: 'Entity' },
          { value: 'block', label: 'Block', searchText: 'tile' },
          { value: 'item', label: 'Item' }
        ]}
      />
    )
  })
  await settled()
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
  expect(entries.find(entry => entry.component === 'combobox')?.label).toBe('Resource')

  const found = await agent.query({ within: 'Resource', text: 'Block' })
  if ('error' in found) throw new Error(found.error)
  expect(found[0]?.items?.map(item => item.label)).toEqual(['Block'])

  const result = await agent.act({
    steps: [{ ref: 'Resource', action: 'setValue', args: ['block'] }]
  })
  expect(result.ok, result.error?.message).toBe(true)
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith('block'))
  view.unmount()
})
