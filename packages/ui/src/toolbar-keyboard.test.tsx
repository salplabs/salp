import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { exposeButtonsToAgents } from './agent-buttons'
import { ToggleButton } from './toggle-button'
import { Toolbar, ToolbarButton, ToolbarToggleButton } from './toolbar'

exposeButtonsToAgents()
const agent = createAgent()

function Fixture(props: { saved: () => void }) {
  const [wrap, setWrap] = createSignal(false)
  const [regex, setRegex] = createSignal(false)
  return (
    <Toolbar ariaLabel="Find options">
      <ToolbarButton icon="save" label="Save search" onClick={props.saved} />
      <ToggleButton pressed={wrap()} onPressedChange={setWrap}>
        Wrap
      </ToggleButton>
      <ToolbarToggleButton
        icon="regex"
        label="Regular expression"
        pressed={regex()}
        onPressedChange={setRegex}
      />
    </Toolbar>
  )
}

it('gives a toolbar one tab stop and moves between its items with arrow keys', async () => {
  const saved = vi.fn()
  render(() => <Fixture saved={saved} />)
  flush()
  await Promise.resolve()
  flush()
  const save = screen.getByRole('button', { name: 'Save search' })
  const wrap = screen.getByRole('button', { name: 'Wrap', pressed: false })
  const regex = screen.getByRole('button', { name: 'Regular expression', pressed: false })
  expect(screen.getByRole('toolbar', { name: 'Find options' })).toBeTruthy()
  expect([save, wrap, regex].filter(item => item.tabIndex === 0)).toEqual([save])

  save.focus()
  fireEvent.keyDown(save, { key: 'ArrowRight' })
  flush()
  expect(document.activeElement).toBe(wrap)
  fireEvent.keyDown(wrap, { key: 'ArrowRight' })
  flush()
  expect(document.activeElement).toBe(regex)
  fireEvent.keyDown(regex, { key: 'ArrowLeft' })
  flush()
  expect(document.activeElement).toBe(wrap)
  expect([save, wrap, regex].filter(item => item.tabIndex === 0)).toEqual([wrap])

  fireEvent.click(wrap)
  flush()
  expect(wrap.getAttribute('aria-pressed')).toBe('true')
  expect(saved).not.toHaveBeenCalled()
})

it('lets an agent press toolbar actions and set toggles by name', async () => {
  const saved = vi.fn()
  const view = render(() => <Fixture saved={saved} />)
  flush()
  await Promise.resolve()
  const labels = agent
    .snapshot()
    .filter(entry => !entry.offPage)
    .map(entry => entry.label)
  for (const label of ['Save search', 'Wrap', 'Regular expression'])
    expect(labels, `${label} is missing from the snapshot`).toContain(label)
  const result = await agent.act({
    steps: [
      { ref: 'Save search', action: 'press' },
      { ref: 'Regular expression', action: 'setPressed', args: [true] }
    ]
  })
  expect(result.ok, result.error?.message).toBe(true)
  flush()
  expect(saved).toHaveBeenCalledOnce()
  expect(
    screen.getByRole('button', { name: 'Regular expression' }).getAttribute('aria-pressed')
  ).toBe('true')
  view.unmount()
})
