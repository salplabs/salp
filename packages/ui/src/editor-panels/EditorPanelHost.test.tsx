import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, onSettled } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { EditorPanelHost } from './EditorPanelHost'
import {
  clampEditorPanelSize,
  createEditorPanelLayoutState,
  setEditorPanelCollapsed,
  setEditorPanelOpen,
  type EditorPanelCommands,
  type EditorPanelDescriptor
} from './model'
const descriptors: EditorPanelDescriptor[] = [
  {
    id: 'outline',
    label: 'Outline',
    placement: 'left',
    defaultSize: 200,
    minSize: 100,
    maxSize: 300,
    collapsible: true,
    location: 'activity-rail'
  },
  {
    id: 'main',
    label: 'Settings',
    placement: 'center',
    defaultSize: 0,
    minSize: 0,
    maxSize: 0,
    flexible: true,
    action: false
  },
  {
    id: 'issues',
    label: 'Issues',
    placement: 'bottom',
    defaultSize: 160,
    minSize: 80,
    maxSize: 300,
    closable: true
  }
]
function fixture(panels = descriptors, measure = false) {
  const resized = vi.fn()
  const [state, setState] = createSignal(createEditorPanelLayoutState(panels))
  const [width, setWidth] = createSignal(1200)
  const change = (update: (nextState: ReturnType<typeof state>) => void) =>
    setState(previous => {
      const next = structuredClone(previous)
      update(next)
      return next
    })
  const commands: EditorPanelCommands = {
    activate: id =>
      change(next => {
        setEditorPanelOpen(next, panels, id, true)
        next.activeMobileTab = id
      }),
    toggle: id => change(next => setEditorPanelCollapsed(next, panels, id, !next.collapsed[id])),
    setOpen: (id, open) => change(next => setEditorPanelOpen(next, panels, id, open)),
    setCollapsed: (id, collapsed) =>
      change(next => setEditorPanelCollapsed(next, panels, id, collapsed)),
    setSize: (id, size) =>
      change(next => {
        next.sizes[id] = clampEditorPanelSize(
          panels.find(panel => panel.id === id)!,
          size
        )
      }),
    resetSize: id =>
      change(next => {
        next.sizes[id] = panels.find(panel => panel.id === id)!.defaultSize
      }),
    resizeEnd: resized
  }
  let mounts = 0,
    disposals = 0
  const Content = (props: { id: string }) => {
    onSettled(() => {
      mounts++
      return () => {
        disposals++
      }
    })
    return <input aria-label={`${props.id} content`} defaultValue={props.id} />
  }
  const view = render(() => (
    <EditorPanelHost
      layout={{ descriptors: panels, state: state() }}
      commands={commands}
      width={measure ? undefined : width()}
      renderPanel={panel => <Content id={panel.id} />}
    />
  ))
  flush()
  return {
    view,
    state,
    setWidth,
    commands,
    resized,
    mounts: () => mounts,
    disposals: () => disposals
  }
}
describe('controlled editor panel host', () => {
  it("keeps a panel's content when its label changes", () => {
    const [label, setLabel] = createSignal('Outline')
    const [state] = createSignal(createEditorPanelLayoutState(descriptors))
    const view = render(() => (
      <EditorPanelHost
        layout={{
          descriptors: descriptors.map(panel =>
            panel.id === 'outline' ? { ...panel, label: label() } : panel
          ),
          state: state()
        }}
        commands={{} as EditorPanelCommands}
        width={1200}
        renderPanel={panel => <input aria-label={`${panel.id} content`} />}
      />
    ))
    flush()
    const input = view.getByRole('textbox', { name: 'outline content' })
    setLabel('Scenes')
    flush()
    expect(view.getByRole('region', { name: 'Scenes' }).contains(input)).toBe(true)
  })

  it('places each resizable edge beside its region and preserves clamped sizes through collapse and compact mode', () => {
    const f = fixture([
      ...descriptors,
      {
        id: 'inspector',
        label: 'Inspector',
        placement: 'right',
        defaultSize: 200,
        minSize: 100,
        maxSize: 300,
        collapsible: true
      },
      {
        id: 'inline',
        label: 'Inline',
        placement: 'inline',
        defaultSize: 120,
        minSize: 80,
        maxSize: 160
      },
      {
        id: 'fixed',
        label: 'Fixed',
        placement: 'right',
        defaultSize: 100,
        minSize: 50,
        maxSize: 150,
        resizable: false
      }
    ])
    f.setWidth(2000)
    flush()
    const right = f.view.getByRole('separator', { name: 'Resize Inspector panel' })
    expect(
      right.nextElementSibling?.contains(f.view.getByRole('region', { name: 'Inspector' }))
    ).toBe(true)
    const left = f.view.getByRole('separator', { name: 'Resize Outline panel' })
    expect(
      left.previousElementSibling?.contains(f.view.getByRole('region', { name: 'Outline' }))
    ).toBe(true)
    expect(f.view.queryByRole('separator', { name: 'Resize Fixed panel' })).toBeNull()
    fireEvent.keyDown(right, { key: 'ArrowLeft' })
    fireEvent.keyDown(f.view.getByRole('separator', { name: 'Resize Inline panel' }), {
      key: 'End'
    })
    fireEvent.keyDown(f.view.getByRole('separator', { name: 'Resize Issues panel' }), {
      key: 'Home'
    })
    flush()
    expect(f.state().sizes).toMatchObject({ inspector: 210, inline: 160, issues: 80 })
    expect(f.resized).toHaveBeenCalledTimes(3)
    f.commands.setCollapsed('inspector', true)
    flush()
    expect(f.view.queryByRole('separator', { name: 'Resize Inspector panel' })).toBeNull()
    f.commands.activate('inspector')
    flush()
    expect(f.state().sizes.inspector).toBe(210)
    f.setWidth(400)
    flush()
    expect(f.view.queryByRole('separator', { name: /Resize/ })).toBeNull()
    f.setWidth(2000)
    flush()
    expect(f.state().sizes.inspector).toBe(210)
    expect(
      f.view
        .getByRole('separator', { name: 'Resize Inspector panel' })
        .getAttribute('aria-valuenow')
    ).toBe('210')
  })

  it('resizes with keyboard commands and retains feature content while switching responsive tabs', () => {
    const f = fixture()
    const input = f.view.getByRole('textbox', { name: 'main content' }) as HTMLInputElement
    input.value = 'unsaved view draft'
    const splitter = f.view.getByRole('separator', { name: 'Resize Outline panel' })
    fireEvent.keyDown(splitter, { key: 'ArrowRight' })
    flush()
    expect(f.state().sizes.outline).toBe(210)
    f.setWidth(500)
    flush()
    fireEvent.click(f.view.getByRole('tab', { name: 'Settings' }))
    flush()
    expect(f.view.getByRole('textbox', { name: 'main content' })).toBe(input)
    expect(input.value).toBe('unsaved view draft')
    f.setWidth(1200)
    flush()
    expect(f.view.getByRole('textbox', { name: 'main content' })).toBe(input)
    expect(f.mounts()).toBe(3)
    expect(f.disposals()).toBe(0)
  })
  it('uses canonical collapse and close state with a rail route to reopen the outline', () => {
    const f = fixture()
    fireEvent.click(f.view.getByRole('button', { name: 'Collapse Outline panel' }))
    flush()
    expect(f.state().collapsed.outline).toBe(true)
    expect(f.view.queryByRole('textbox', { name: 'outline content' })).toBeNull()
    fireEvent.click(f.view.getByRole('button', { name: 'Outline' }))
    flush()
    expect(f.state().collapsed.outline).toBe(false)
    f.view.getByRole('textbox', { name: 'outline content' })
    fireEvent.click(f.view.getByRole('button', { name: 'Close Issues panel' }))
    flush()
    expect(f.state().open.issues).toBe(false)
    expect(f.view.queryByRole('textbox', { name: 'issues content' })).toBeNull()
  })
})

it('keeps desktop layout when only the content width falls below the breakpoint', () => {
  let resize!: (outer: number, inner: number) => void
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(
        callback: (
          entries: { borderBoxSize: { inlineSize: number }[]; contentRect: { width: number } }[]
        ) => void
      ) {
        resize = (outer, inner) =>
          callback([{ borderBoxSize: [{ inlineSize: outer }], contentRect: { width: inner } }])
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  try {
    const { view } = fixture(descriptors, true)
    resize(773, 761)
    flush()
    expect(view.queryByRole('tablist')).toBeNull()
    resize(760, 748)
    flush()
    expect(view.getByRole('tablist')).toBeDefined()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('makes the content of a panel when it first shows, and keeps it', () => {
  const [state, setState] = createSignal(createEditorPanelLayoutState(descriptors))
  const open = (id: string, value: boolean) => {
    setState(previous => {
      const next = structuredClone(previous)
      setEditorPanelOpen(next, descriptors, id, value)
      return next
    })
    flush()
  }
  open('issues', false)
  const made: string[] = []
  render(() => (
    <EditorPanelHost
      layout={{ descriptors, state: state() }}
      commands={{} as EditorPanelCommands}
      width={1200}
      renderPanel={panel => {
        made.push(panel.id)
        return <p>{panel.id}</p>
      }}
    />
  ))
  flush()
  expect(made).toEqual(['outline', 'main'])
  open('issues', true)
  open('issues', false)
  open('issues', true)
  expect(made).toEqual(['outline', 'main', 'issues'])
})
