import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import {
  Divider,
  Panel,
  ResizeHandle,
  Separator,
  Splitter,
  SplitterHandle,
  SplitterPanel,
  WorkbenchLayout
} from './layout'

function pointer(
  target: EventTarget,
  type: string,
  options: MouseEventInit & { pointerId?: number } = {}
) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...options })
  Object.defineProperty(event, 'pointerId', { value: options.pointerId ?? 1 })
  target.dispatchEvent(event)
}
/** ui-sdk reports a drag's moves at most once a frame. */
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))

describe('ResizeHandle', () => {
  it('keeps a controlled pane within bounds through keyboard navigation', () => {
    const ended = vi.fn()
    const result = render(() => {
      const [size, setSize] = createSignal(200)
      return (
        <ResizeHandle
          value={size()}
          onValueChange={setSize}
          min={160}
          max={320}
          onResizeEnd={ended}
        />
      )
    })
    flush()
    const handle = result.getByRole('separator', { name: 'Resize panel' })
    expect(handle.getAttribute('aria-orientation')).toBe('vertical')
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    flush()
    expect(handle.getAttribute('aria-valuenow')).toBe('210')
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
    flush()
    expect(handle.getAttribute('aria-valuenow')).toBe('310')
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
    flush()
    expect(handle.getAttribute('aria-valuenow')).toBe('320')
    fireEvent.keyDown(handle, { key: 'Home' })
    flush()
    expect(handle.getAttribute('aria-valuenow')).toBe('160')
    fireEvent.keyDown(handle, { key: 'End' })
    flush()
    expect(handle.getAttribute('aria-valuenow')).toBe('320')
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    flush()
    expect(ended.mock.calls.map(([size]) => size)).toEqual([210, 310, 320, 160, 320])
  })

  it('tracks one pointer, clamps sizes, and commits the latest drag value', async () => {
    const changed = vi.fn()
    const ended = vi.fn()
    const result = render(() => (
      <ResizeHandle value={200} min={160} max={320} onValueChange={changed} onResizeEnd={ended} />
    ))
    flush()
    const handle = result.getByRole('separator')
    pointer(handle, 'pointerdown', { clientX: 100 })
    expect(document.activeElement).toBe(handle)
    pointer(document, 'pointermove', { clientX: 180, pointerId: 2 })
    await frame()
    expect(changed).not.toHaveBeenCalled()
    pointer(document, 'pointermove', { clientX: 300 })
    await frame()
    expect(changed).toHaveBeenLastCalledWith(320)
    pointer(document, 'pointermove', { clientX: 20 })
    await frame()
    expect(changed).toHaveBeenLastCalledWith(160)
    pointer(document, 'pointerup')
    expect(ended).toHaveBeenCalledExactlyOnceWith(160)
    pointer(document, 'pointermove', { clientX: 150 })
    await frame()
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('releases document listeners when disposed during an active drag', () => {
    const changed = vi.fn()
    const ended = vi.fn()
    const result = render(() => (
      <ResizeHandle value={200} onValueChange={changed} onResizeEnd={ended} />
    ))
    flush()
    pointer(result.getByRole('separator'), 'pointerdown', { clientX: 100 })
    result.unmount()
    pointer(document, 'pointermove', { clientX: 180 })
    pointer(document, 'pointerup')
    expect(changed).not.toHaveBeenCalled()
    expect(ended).not.toHaveBeenCalled()
  })

  it('supports a trailing vertical pane and cancels pointer work cleanly', async () => {
    const changed = vi.fn()
    const ended = vi.fn()
    const result = render(() => (
      <ResizeHandle
        value={200}
        direction={-1}
        orientation="vertical"
        min={100}
        max={400}
        onValueChange={changed}
        onResizeEnd={ended}
      />
    ))
    flush()
    const handle = result.getByRole('separator')
    expect(handle.getAttribute('aria-orientation')).toBe('horizontal')
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    expect(changed).toHaveBeenLastCalledWith(190)
    pointer(handle, 'pointerdown', { clientY: 100 })
    pointer(document, 'pointermove', { clientY: 140 })
    await frame()
    expect(changed).toHaveBeenLastCalledWith(160)
    pointer(document, 'pointercancel')
    expect(ended).toHaveBeenLastCalledWith(160)
    pointer(document, 'pointermove', { clientY: 190 })
    await frame()
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('does not resize a disabled pane', async () => {
    const changed = vi.fn()
    const result = render(() => <ResizeHandle value={200} disabled onValueChange={changed} />)
    flush()
    const handle = result.getByRole('separator')
    expect(handle.getAttribute('tabindex')).toBe('-1')
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    pointer(handle, 'pointerdown', { clientX: 100 })
    pointer(document, 'pointermove', { clientX: 180 })
    await frame()
    expect(changed).not.toHaveBeenCalled()
  })
})

describe('Splitter', () => {
  it('resizes its panels from the keyboard without replacing their contents', async () => {
    const commit = vi.fn()
    const result = render(() => {
      const [layout, setLayout] = createSignal([30, 70])
      return (
        <Splitter layout={layout()} onLayoutChange={setLayout} onLayoutCommit={commit}>
          <SplitterPanel minSize={20}>
            <button>Explorer</button>
          </SplitterPanel>
          <SplitterHandle label="Resize explorer" />
          <SplitterPanel>
            <main>Editor</main>
          </SplitterPanel>
        </Splitter>
      )
    })
    await settled()
    const explorer = result.getByRole('button', { name: 'Explorer' })
    const handle = result.getByRole('separator', { name: 'Resize explorer' })
    expect(handle.getAttribute('aria-valuenow')).toBe('30')
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    fireEvent.keyUp(handle, { key: 'ArrowRight' })
    await settled()
    expect(handle.getAttribute('aria-valuenow')).toBe('31')
    expect(commit).toHaveBeenCalledWith([31, 69])
    expect(result.getByRole('button', { name: 'Explorer' })).toBe(explorer)
    expect(result.getByRole('main').textContent).toBe('Editor')
  })
})

describe('layout composition and focus', () => {
  it('gives a pane a real accessible name and description from its composed header', () => {
    const result = render(() => (
      <Panel
        title="Transform"
        description="Edit the selected element"
        actions={<button>Reset</button>}
      >
        <input aria-label="Position" />
      </Panel>
    ))
    flush()
    const pane = result.getByRole('region', {
      name: 'Transform',
      description: 'Edit the selected element'
    })
    expect(pane.contains(result.getByRole('textbox', { name: 'Position' }))).toBe(true)
    expect(pane.contains(result.getByRole('button', { name: 'Reset' }))).toBe(true)
  })

  it('keeps decorative separators out of the accessible control tree', () => {
    const result = render(() => (
      <>
        <Separator decorative />
        <Separator orientation="vertical" />
      </>
    ))
    flush()
    const separators = result.getAllByRole('separator')
    expect(separators.length).toBe(1)
    expect(separators[0]!.getAttribute('aria-orientation')).toBe('vertical')
  })

  it('puts the pane back when Escape cancels a drag and clears the active visual state', async () => {
    const changed = vi.fn()
    const ended = vi.fn()
    const result = render(() => (
      <ResizeHandle value={200} onValueChange={changed} onResizeEnd={ended} />
    ))
    flush()
    const handle = result.getByRole('separator')
    pointer(handle, 'pointerdown', { clientX: 100 })
    expect(handle.hasAttribute('data-resizing')).toBe(true)
    pointer(document, 'pointermove', { clientX: 120 })
    await frame()
    expect(changed).toHaveBeenLastCalledWith(220)
    fireEvent.keyDown(handle, { key: 'Escape' })
    expect(handle.hasAttribute('data-resizing')).toBe(false)
    expect(changed).toHaveBeenLastCalledWith(200)
    expect(ended).toHaveBeenCalledExactlyOnceWith(200)
    pointer(document, 'pointermove', { clientX: 180 })
    await frame()
    expect(changed).toHaveBeenCalledTimes(2)
  })
})

describe('Divider', () => {
  it('names a section boundary from its label and updates orientation without taking focus', () => {
    let setVertical!: (value: boolean) => unknown
    const result = render(() => {
      const [vertical, changeVertical] = createSignal(false)
      setVertical = changeVertical
      return (
        <Divider
          orientation={vertical() ? 'vertical' : 'horizontal'}
          label="Project tools"
          icon="settings"
        />
      )
    })
    flush()
    const divider = result.getByRole('separator', { name: 'Project tools' })
    expect(divider.getAttribute('aria-orientation')).toBe('horizontal')
    expect(divider.hasAttribute('tabindex')).toBe(false)
    expect(divider.querySelectorAll('[data-slot="line"]').length).toBe(2)
    expect(result.queryByRole('img')).toBeNull()
    expect(divider.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    setVertical(true)
    flush()
    expect(result.getByRole('separator', { name: 'Project tools' })).toBe(divider)
    expect(divider.getAttribute('aria-orientation')).toBe('vertical')
  })

  it('preserves explicit accessible names and supports composed section labels and inset sizes', () => {
    const result = render(() => (
      <Divider
        label="Unused shorthand"
        adornment={<span>Unused adornment</span>}
        aria-label="Workspace actions"
        inset={12}
        spacing="sm"
        class="custom-divider"
        style={{ opacity: '0.8' }}
      >
        <span>Current workspace</span>
      </Divider>
    ))
    flush()
    const divider = result.getByRole('separator', { name: 'Workspace actions' }) as HTMLDivElement
    expect(divider.getAttribute('aria-labelledby')).toBeNull()
    expect(result.queryByText('Unused shorthand')).toBeNull()
    expect(result.queryByText('Unused adornment')).toBeNull()
    expect(result.getByText('Current workspace')).toBeDefined()
    expect(divider.style.getPropertyValue('--salp-divider-inset')).toBe('12px')
    expect(divider.style.opacity).toBe('0.8')
    expect(divider.classList.contains('custom-divider')).toBe(true)
  })

  it('keeps decorative lines out of the accessibility tree and retains zero-spacing compatibility', () => {
    const result = render(() => (
      <>
        <Divider decorative label="Visual grouping" icon="folder" />
        <Separator aria-label="Editor boundary" />
      </>
    ))
    flush()
    expect(result.getAllByRole('separator').length).toBe(1)
    const decorative = result.getByText('Visual grouping').closest('.salp-divider')!
    expect(decorative.getAttribute('role')).toBe('presentation')
    expect(decorative.getAttribute('aria-hidden')).toBe('true')
    expect(decorative.hasAttribute('aria-labelledby')).toBe(false)
    const separator = result.getByRole('separator', { name: 'Editor boundary' })
    expect(separator.getAttribute('data-spacing')).toBe('none')
    expect(separator.querySelectorAll('[data-slot="line"]').length).toBe(1)
  })
})

it('constructs composed layout slots once even when they are used for visibility and accessibility', () => {
  const mounted = vi.fn()
  function Slot(props: { name: string }) {
    mounted(props.name)
    return <span>{props.name}</span>
  }
  const view = render(() => (
    <WorkbenchLayout
      header={<Slot name="Chrome" />}
      activityBar={<Slot name="Activity" />}
      statusBar={<Slot name="Status" />}
    >
      <Panel
        title={<Slot name="Title" />}
        description={<Slot name="Description" />}
        actions={<Slot name="Actions" />}
        footer={<Slot name="Footer" />}
      >
        <Divider adornment={<Slot name="Divider content" />} />
      </Panel>
    </WorkbenchLayout>
  ))
  flush()
  for (const name of [
    'Chrome',
    'Activity',
    'Status',
    'Title',
    'Description',
    'Actions',
    'Footer',
    'Divider content'
  ]) {
    expect(mounted.mock.calls.filter(call => call[0] === name).length).toBe(1)
    expect(view.getAllByText(name).length).toBe(1)
  }
})
