import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { advance, settle, mockMorphLayout } from '../../test/morph'
import { MorphDock } from './dock'
import { MorphDockPill } from './dock-pill'
import { Button } from '../primitives'
import { Menu } from '../overlays'

const { animate } = vi.hoisted(() => ({
  animate: vi.fn((_element: HTMLElement, _frames: unknown, _options: unknown) => ({
    finished: Promise.resolve(),
    stop: vi.fn()
  }))
}))
vi.mock('../animate', () => ({ animate }))
mockMorphLayout(animate)

function Dock(props: {
  dismiss?: 'popover' | 'panel'
  ready?: boolean
  open?: (set: (open: boolean) => void) => void
}) {
  const [open, setOpen] = createSignal(false)
  props.open?.(setOpen)
  return (
    <MorphDock
      open={open()}
      onOpenChange={setOpen}
      label="Background tasks"
      dismiss={props.dismiss}
      ready={props.ready}
      pill={trigger => <Button {...trigger}>3 tasks</Button>}
      header={<span>Tasks</span>}
    >
      <button>First task</button>
    </MorphDock>
  )
}

it('names and controls its panel, and moves focus into it once it unfolds', async () => {
  const view = render(() => <Dock />)
  await advance(200)
  const pill = view.getByRole('button', { name: '3 tasks' })
  expect(pill.getAttribute('aria-expanded')).toBe('false')
  expect(pill.hasAttribute('aria-controls')).toBe(false)
  pill.focus()
  fireEvent.click(pill)
  await settle()
  const panel = view.getByRole('region', { name: 'Background tasks' })
  expect(pill.getAttribute('aria-expanded')).toBe('true')
  expect(pill.getAttribute('aria-controls')).toBe(panel.id)
  await advance(600)
  expect(document.activeElement).toBe(view.getByRole('button', { name: 'First task' }))
  view.unmount()
})

it('reports and dismisses only an unfolded panel while its content is not ready', async () => {
  const [ready, setReady] = createSignal(false)
  let setOpen!: (open: boolean) => void
  const view = render(() => <Dock ready={ready()} open={set => (setOpen = set)} />)
  await advance(200)
  setOpen(true)
  await advance(600)
  const pill = view.getByRole('button', { name: '3 tasks' })
  expect(view.queryByRole('region', { name: 'Background tasks' })).toBeNull()
  expect(pill.getAttribute('aria-expanded')).toBe('false')
  expect(pill.hasAttribute('aria-controls')).toBe(false)
  // No layer while folded: an outside press must not cancel the pending open.
  fireEvent.pointerDown(document.body)
  fireEvent.keyDown(document.body, { key: 'Escape' })
  await settle()
  setReady(true)
  await advance(600)
  const panel = view.getByRole('region', { name: 'Background tasks' })
  expect(pill.getAttribute('aria-expanded')).toBe('true')
  expect(pill.getAttribute('aria-controls')).toBe(panel.id)
  view.unmount()
})

it('cancels a pending open from its pill by click or Escape', async () => {
  let setOpen!: (open: boolean) => void
  let opened!: () => boolean
  function Probe() {
    const [open, set] = createSignal(false)
    setOpen = set
    opened = open
    return (
      <MorphDock
        open={open()}
        onOpenChange={set}
        label="Background tasks"
        ready={false}
        pill={trigger => <Button {...trigger}>3 tasks</Button>}
      >
        <button>First task</button>
      </MorphDock>
    )
  }
  const view = render(() => <Probe />)
  await advance(200)
  const pill = view.getByRole('button', { name: '3 tasks' })
  setOpen(true)
  await settle()
  fireEvent.click(pill)
  await settle()
  expect(opened()).toBe(false)
  expect(pill.getAttribute('aria-expanded')).toBe('false')
  setOpen(true)
  await settle()
  fireEvent.keyDown(pill, { key: 'Escape' })
  await settle()
  expect(opened()).toBe(false)
  fireEvent.click(pill)
  await settle()
  expect(opened()).toBe(true)
  view.unmount()
})

it('folds on Escape and returns focus to the pill', async () => {
  const view = render(() => <Dock />)
  await advance(200)
  view.getByRole('button', { name: '3 tasks' }).focus()
  fireEvent.click(view.getByRole('button', { name: '3 tasks' }))
  await advance(600)
  const inside = view.getByRole('button', { name: 'First task' })
  expect(document.activeElement).toBe(inside)
  fireEvent.keyDown(inside, { key: 'Escape' })
  await advance(800)
  expect(view.queryByRole('region', { name: 'Background tasks' })).toBeNull()
  const pill = view.getByRole('button', { name: '3 tasks' })
  expect(pill.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(pill)
  view.unmount()
})

it('returns focus to an opener outside the dock', async () => {
  let setOpen!: (open: boolean) => void
  const view = render(() => (
    <>
      <button>Editor</button>
      <Dock open={set => (setOpen = set)} />
    </>
  ))
  await advance(200)
  const editor = view.getByRole('button', { name: 'Editor' })
  editor.focus()
  setOpen(true)
  await advance(600)
  expect(document.activeElement).toBe(view.getByRole('button', { name: 'First task' }))
  setOpen(false)
  await settle()
  expect(document.activeElement).toBe(editor)
  view.unmount()
})

it('stays open beside the page when it is a panel', async () => {
  const view = render(() => (
    <>
      <button>Elsewhere</button>
      <Dock dismiss="panel" />
    </>
  ))
  await advance(200)
  fireEvent.click(view.getByRole('button', { name: '3 tasks' }))
  await advance(600)
  fireEvent.pointerDown(view.getByRole('button', { name: 'Elsewhere' }))
  fireEvent.pointerUp(view.getByRole('button', { name: 'Elsewhere' }))
  fireEvent.click(view.getByRole('button', { name: 'Elsewhere' }))
  await advance(800)
  expect(view.getByRole('region', { name: 'Background tasks' })).toBeDefined()
  view.unmount()
})

it('mounts its panel content once per opening, data attributes included', async () => {
  let mounts = 0
  function Content() {
    mounts++
    return <button>Composer</button>
  }
  let setOpen!: (open: boolean) => void
  const view = render(() => {
    const [open, set] = createSignal(false)
    setOpen = set
    return (
      <MorphDock
        open={open()}
        onOpenChange={set}
        data-agent-summon
        pill={trigger => <Button {...trigger}>Ask</Button>}
      >
        <Content />
      </MorphDock>
    )
  })
  await advance(200)
  expect(view.container.querySelector('[data-agent-summon]')).toBeTruthy()
  expect(mounts).toBe(0)
  setOpen(true)
  await advance(600)
  expect(mounts).toBe(1)
  view.unmount()
})

it('is only its pill while folded; the header belongs to the unfolded panel', async () => {
  const view = render(() => <Dock />)
  await advance(200)
  expect(view.queryByText('Tasks')).toBeNull()
  expect(view.container.querySelector('[data-morph-header]')?.textContent ?? '').toBe('')
  fireEvent.click(view.getByRole('button', { name: '3 tasks' }))
  await advance(600)
  const header = view.getByText('Tasks')
  expect(header.closest('[data-morph-panel]')).not.toBeNull()
  view.unmount()
})

it('sits flush with its bar while folded unless it floats', async () => {
  const surface = (view: ReturnType<typeof render>) =>
    view.container.querySelector('[data-morph-surface]')!.className
  const flush = render(() => <Dock />)
  await advance(200)
  expect(surface(flush)).toContain('[&:not([data-expanded])]:bg-transparent')
  flush.unmount()
  const floating = render(() => (
    <MorphDock
      open={false}
      onOpenChange={() => {}}
      folded="floating"
      pill={trigger => <Button {...trigger}>3 tasks</Button>}
    >
      <button>First task</button>
    </MorphDock>
  ))
  await advance(200)
  expect(surface(floating)).not.toContain('bg-transparent')
  floating.unmount()
})

it('leaves the hover to a flush dock, so docked pills look alike', async () => {
  const view = render(() => (
    <MorphDock
      open={false}
      onOpenChange={() => {}}
      pill={trigger => (
        <MorphDockPill {...trigger} icon="download" size="sm">
          2
        </MorphDockPill>
      )}
    >
      <button>First task</button>
    </MorphDock>
  ))
  await advance(200)
  const dock = view.container.querySelector('[data-morph-dock]')!
  expect(dock.getAttribute('data-morph-folded')).toBe('flush')
  const pill = view.getByRole('button', { name: '2' }).className
  // Only a floating dock's pill hovers itself; a flush dock's surface owns the hover.
  expect(pill).toContain('in-data-[morph-folded=floating]:hover:bg-[var(--salp-state-hover)]')
  expect(pill).not.toMatch(/(^| )hover:bg-/)
  view.unmount()
})

it('leaves Escape to a menu inside it although its source publishes again', async () => {
  const [state, setState] = createSignal({ open: true })
  const change = vi.fn()
  const view = render(() => (
    <MorphDock
      open={state().open}
      onOpenChange={change}
      label="Background tasks"
      pill={trigger => <Button {...trigger}>3 tasks</Button>}
      header={<span>Tasks</span>}
    >
      <Menu label="Sort" groups={[[{ id: 'name', label: 'Name' }]]} />
    </MorphDock>
  ))
  await settle()
  await advance(600)
  fireEvent.click(view.getByRole('button', { name: 'Sort' }))
  await settle()
  const item = screen.getByRole('menuitem', { name: 'Name' })
  setState({ open: true })
  await settle()
  fireEvent.keyDown(item, { key: 'Escape' })
  await settle()
  expect(change).not.toHaveBeenCalled()
  expect(screen.queryByRole('menuitem', { name: 'Name' })).toBeNull()
  view.unmount()
})
