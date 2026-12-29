import { render } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { expect, it } from 'vite-plus/test'
import { exposeButtonsToAgents } from './agent-buttons'
import { settled } from '../test/settled'
import { MenuGroup } from './menu-group'
import { ContextMenu, Menu } from './overlays'

exposeButtonsToAgents()
const agent = createAgent()

it('lets an agent find menus by name and open them', async () => {
  const view = render(() => (
    <>
      <MenuGroup ariaLabel="Application menus">
        <Menu label="File" groups={[[{ id: 'new', label: 'New file' }]]} />
        <Menu label="Edit" groups={[[{ id: 'undo', label: 'Undo' }]]} />
      </MenuGroup>
      <ContextMenu ariaLabel="Asset actions" groups={[[{ id: 'copy', label: 'Copy' }]]}>
        <span>Asset</span>
      </ContextMenu>
    </>
  ))
  await settled()
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
  const labels = entries.map(entry => entry.label)
  for (const label of ['File', 'Edit'])
    expect(labels, `${label} is missing from the snapshot`).toContain(label)

  const result = await agent.act({ steps: [{ ref: 'File', action: 'press' }] })
  expect(result.ok, result.error?.message).toBe(true)
  await settled()
  expect(view.getByText('File').closest('button')?.getAttribute('aria-expanded')).toBe('true')
  view.unmount()
})
