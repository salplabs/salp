import { render } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createSignal } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { CommandPalette } from './command-palette'

const agent = createAgent()

it('lets an agent read the palette results, search them and move the highlight', async () => {
  const searched = vi.fn()
  const view = render(() => {
    const [query, setQuery] = createSignal('')
    return (
      <CommandPalette
        open
        onOpenChange={() => {}}
        query={query()}
        onQueryChange={next => {
          searched(next)
          setQuery(next)
        }}
        items={[
          { id: 'save', label: 'Save project', description: 'Write every open file' },
          { id: 'open', label: 'Open file' }
        ]}
        onSelect={() => {}}
      />
    )
  })
  await settled()
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
  const command = entries.find(entry => entry.component === 'command')!
  expect(command.label).toBe('Commands')
  expect(command.value).toBe('save')
  expect(command.items?.map(item => item.label)).toEqual(['Save project', 'Open file'])

  const result = await agent.act({
    steps: [
      { ref: command.ref, action: 'setQuery', args: ['open'] },
      { ref: command.ref, action: 'setValue', args: ['open'] }
    ]
  })
  expect(result.ok, result.error?.message).toBe(true)
  await vi.waitFor(() => expect(searched).toHaveBeenCalledExactlyOnceWith('open'))
  await settled()
  expect(document.querySelector('[data-highlighted]')?.textContent).toContain('Open file')
  view.unmount()
})
