import { render } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { exposeButtonsToAgents } from './agent-buttons'
import { Tooltip } from './overlays/tooltip'
import { Button } from './primitives'
import { ToolbarButton } from './toolbar'
import { TooltipArea } from './tooltip-area'

exposeButtonsToAgents()
const agent = createAgent()

it('lets an agent find every migrated control by name and press it', async () => {
  const saved = vi.fn()
  const exported = vi.fn()
  const view = render(() => (
    <>
      <Button onClick={exported}>Export</Button>
      <ToolbarButton icon="save" label="Save resource" onClick={saved} />
      <ToolbarButton icon="trash-2" label="Delete resource" disabled />
      <Tooltip content="Open the files panel" ariaLabel="Files" />
      <TooltipArea content="2 incoming, 3 outgoing">2↓ 3↑</TooltipArea>
    </>
  ))
  flush()
  await Promise.resolve()

  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
  const labels = entries.map(entry => entry.label)
  for (const label of ['Export', 'Save resource', 'Delete resource', 'Files'])
    expect(labels, `${label} is missing from the snapshot`).toContain(label)

  const result = await agent.act({
    steps: [
      { ref: 'Save resource', action: 'press' },
      { ref: 'Export', action: 'press' }
    ]
  })
  expect(result.ok, result.error?.message).toBe(true)
  expect(saved).toHaveBeenCalledOnce()
  expect(exported).toHaveBeenCalledOnce()

  expect((await agent.act({ steps: [{ ref: 'Delete resource', action: 'press' }] })).ok).toBe(false)
  view.unmount()
})
