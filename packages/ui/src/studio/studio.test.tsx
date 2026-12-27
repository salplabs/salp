import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { createSignal, flush, Show } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../../test/settled'
import { OrientationGizmo } from './orientation-gizmo'
import { SegmentedControl } from './segmented-control'
import { ViewportToolbar } from './viewport-toolbar'
import { ViewportToolRail } from './viewport-overlay'

it('sends axis and projection commands from an unmirrored viewport', () => {
  const view = vi.fn(),
    projection = vi.fn()
  const result = render(() => (
    <OrientationGizmo
      quaternion={[0, 0, 0, 1]}
      projection="perspective"
      mirrorX={false}
      onView={view}
      onProjection={projection}
    />
  ))
  fireEvent.click(screen.getByRole('button', { name: 'Right (+X)' }))
  expect(view).toHaveBeenLastCalledWith('right')
  fireEvent.click(screen.getByRole('button', { name: 'Top (+Y)' }))
  expect(view).toHaveBeenLastCalledWith('top')
  fireEvent.click(screen.getByRole('button', { name: 'Toggle camera projection' }))
  expect(projection).toHaveBeenCalledOnce()
  expect(result.container.querySelector('[title]')).toBeNull()
})
it('supports exclusive option selection, arrow navigation and disabled options', () => {
  function Fixture() {
    const [value, setValue] = createSignal('move')
    return (
      <SegmentedControl
        label="Tool"
        value={value()}
        options={[
          { value: 'move', label: 'Move' },
          { value: 'rotate', label: 'Rotate', disabled: true },
          { value: 'scale', label: 'Scale' }
        ]}
        onValueChange={setValue}
      />
    )
  }
  render(Fixture)
  fireEvent.keyDown(screen.getByRole('radio', { name: 'Move' }), { key: 'ArrowRight' })
  flush()
  expect(screen.getByRole('radio', { name: 'Scale' }).getAttribute('aria-checked')).toBe('true')
  expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Scale' }))
  fireEvent.keyDown(screen.getByRole('radio', { name: 'Scale' }), { key: 'ArrowLeft' })
  flush()
  expect(screen.getByRole('radio', { name: 'Move' }).getAttribute('aria-checked')).toBe('true')
})
it('drops the icons, then the labels, as the row narrows, and restores them in turn', () => {
  const { resize, restore } = fakeLayout()
  // Icons are 20px and letters 10px wide: both 150, labels alone 110, icons alone 40.
  const shown = () => {
    const entity = screen.getByRole('radio', { name: 'Entity' })
    return { text: entity.textContent, icon: entity.querySelector('[data-icon]') !== null }
  }
  try {
    render(() => (
      <SegmentedControl
        label="Show it as"
        value="entity"
        options={[
          { value: 'entity', label: 'Entity', icon: 'rabbit' },
          { value: 'block', label: 'Block', icon: 'box' }
        ]}
        onValueChange={() => {}}
      />
    ))
    resize(200)
    expect(shown()).toEqual({ text: 'Entity', icon: true })
    resize(130)
    expect(shown()).toEqual({ text: 'Entity', icon: false })
    resize(100)
    expect(shown()).toEqual({ text: '', icon: true })
    expect(screen.getByRole('radio', { name: 'Entity' }).getAttribute('aria-checked')).toBe('true')
    resize(120)
    expect(shown()).toEqual({ text: 'Entity', icon: false })
    resize(160)
    expect(shown()).toEqual({ text: 'Entity', icon: true })
  } finally {
    restore()
  }
})
/**
 * A layout stand-in for jsdom: icons are 20px and letters 10px wide, segments sit edge to edge,
 * and the row is `room` wide. A truncating track spans the row and shares it equally.
 */
function fakeLayout() {
  const observers: (() => void)[] = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        observers.push(callback)
      }
      observe() {}
      disconnect() {}
    }
  )
  let room = 1000
  const own = (element: Element) =>
    element.querySelectorAll('[data-icon]').length * 20 + (element.textContent ?? '').length * 10
  const natural = (element: HTMLElement): number => {
    if (element.matches('[data-segment]')) return own(element)
    if (element.matches('[aria-label="More options"]')) return 24
    if (element.matches('[data-slot="label"]')) return (element.textContent ?? '').length * 10
    return [...element.children].reduce((sum, child) => sum + natural(child as HTMLElement), 0)
  }
  const truncating = (track: Element) => track.classList.contains('w-full')
  const share = (element: HTMLElement) => {
    const track = element.closest('[role="radiogroup"]')!
    return room / track.querySelectorAll('[data-segment]').length
  }
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.matches('[role="radiogroup"]') && truncating(this) ? room : natural(this)
    }),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.matches('[role="radiogroup"]'))
        return truncating(this) ? room : Math.min(natural(this), room)
      if (this.matches('[data-slot="label"]') && truncating(this.closest('[role="radiogroup"]')!))
        return Math.min(natural(this), share(this))
      return this.querySelector('[role="radiogroup"]') ? room : natural(this)
    }),
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return natural(this)
    })
  ]
  return {
    resize(width: number) {
      room = width
      observers.forEach(measure => measure())
      flush()
    },
    restore() {
      spies.forEach(spy => spy.mockRestore())
      vi.unstubAllGlobals()
    }
  }
}

const hint = (element: HTMLElement) => {
  fireEvent.pointerEnter(element, { pointerType: 'mouse' })
  fireEvent.pointerMove(element, { pointerType: 'mouse' })
  vi.advanceTimersByTime(500)
  flush()
  const tooltip = screen.queryByRole('tooltip')
  return tooltip?.textContent ?? null
}

it('keeps stepping down within one resize while the track stays as wide as its row', async () => {
  vi.useFakeTimers()
  const layout = fakeLayout()
  try {
    render(() => (
      <SegmentedControl
        label="Show it as"
        value="entity"
        options={[
          { value: 'entity', label: 'Entity', icon: 'rabbit' },
          { value: 'attachable', label: 'Attachable', icon: 'hat' },
          { value: 'block', label: 'Block', icon: 'box' }
        ]}
        onValueChange={() => {}}
      />
    ))
    await Promise.resolve()
    // Both forms with labels overflow 100px, so dropping the icons resizes nothing.
    layout.resize(100)
    expect(screen.getByRole('radio', { name: 'Entity' }).textContent).toBe('Entity')
    vi.advanceTimersByTime(50)
    flush()
    expect(screen.getByRole('radio', { name: 'Entity' }).textContent).toBe('')
  } finally {
    layout.restore()
    vi.useRealTimers()
  }
})

it('truncates labels in equal shares once they do not fit, naming the cut ones by tooltip', async () => {
  vi.useFakeTimers()
  const layout = fakeLayout()
  try {
    render(() => (
      <SegmentedControl
        label="Render controller"
        value="vanilla"
        options={[
          { value: 'vanilla', label: 'Vanilla default' },
          { value: 'own', label: 'Own copy' }
        ]}
        onValueChange={() => {}}
      />
    ))
    await Promise.resolve()
    const group = screen.getByRole('radiogroup', { name: 'Render controller' })
    layout.resize(300)
    expect(group.classList.contains('w-full')).toBe(false)
    // 230px of labels in a 200px row: each option gets 100px, which cuts only "Vanilla default".
    layout.resize(200)
    layout.resize(200)
    expect(group.classList.contains('w-full')).toBe(true)
    expect(screen.getByRole('radio', { name: 'Vanilla default' }).textContent).toBe(
      'Vanilla default'
    )
    expect(hint(screen.getByRole('radio', { name: 'Own copy' }))).toBeNull()
    expect(hint(screen.getByRole('radio', { name: 'Vanilla default' }))).toBe('Vanilla default')
    layout.resize(260)
    expect(group.classList.contains('w-full')).toBe(false)
  } finally {
    layout.restore()
    vi.useRealTimers()
  }
})

it('collapses the options that do not fit into a menu, keeping the selected one', async () => {
  vi.useFakeTimers()
  const layout = fakeLayout()
  const change = vi.fn()
  try {
    render(() => (
      <SegmentedControl
        label="Show it as"
        value="attachable"
        overflow="menu"
        options={[
          { value: 'entity', label: 'Entity', icon: 'rabbit' },
          { value: 'attachable', label: 'Attachable', icon: 'hat' },
          { value: 'block', label: 'Block', icon: 'box' }
        ]}
        onValueChange={change}
      />
    ))
    await Promise.resolve()
    // Icons and labels, labels, icons alone (60px), then the menu.
    for (const width of [150, 100]) layout.resize(width)
    expect(screen.queryByRole('button', { name: 'More options' })).toBeNull()
    // 50px holds the selected icon and the 24px trigger, beside the padding and gaps.
    layout.resize(50)
    expect(screen.getAllByRole('radio').map(radio => radio.getAttribute('aria-label'))).toEqual([
      'Attachable'
    ])
    fireEvent.click(screen.getByRole('button', { name: 'More options' }))
    await vi.advanceTimersByTimeAsync(50)
    flush()
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      'Entity',
      'Block'
    ])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Block' }))
    await vi.advanceTimersByTimeAsync(400)
    flush()
    expect(change).toHaveBeenCalledWith('block')
    // With room again, every option returns and the menu goes away.
    layout.resize(100)
    expect(screen.getAllByRole('radio')).toHaveLength(3)
    expect(screen.queryByRole('button', { name: 'More options' })).toBeNull()
  } finally {
    layout.restore()
    vi.useRealTimers()
  }
})
it('passes semantic camera commands from the shared viewport toolbar', () => {
  const frame = vi.fn(),
    projection = vi.fn()
  render(() => (
    <ViewportToolbar
      view="perspective"
      projection="perspective"
      grid={true}
      axes={true}
      onView={() => {}}
      onProjection={projection}
      onFrame={frame}
      onGrid={() => {}}
    />
  ))
  fireEvent.click(screen.getByRole('button', { name: 'Frame all' }))
  fireEvent.click(screen.getByRole('button', { name: 'Orthographic projection' }))
  expect(frame).toHaveBeenCalledOnce()
  expect(projection).toHaveBeenCalledOnce()
})

it('builds the viewport toolbar context once', () => {
  const built = vi.fn()
  const Context = () => {
    built()
    return <span>Dimension</span>
  }
  render(() => (
    <ViewportToolbar
      view="perspective"
      projection="perspective"
      grid={true}
      onView={() => {}}
      onProjection={() => {}}
      onFrame={() => {}}
      onGrid={() => {}}
      context={<Context />}
    />
  ))
  expect(screen.getByText('Dimension')).toBeTruthy()
  expect(built).toHaveBeenCalledOnce()
})

it.each(['missing', 'rotate'])(
  'keeps a keyboard entry point when the controlled value %s is unavailable',
  async selected => {
    const change = vi.fn()
    render(() => (
      <SegmentedControl
        label="Fallback tool"
        value={selected}
        options={[
          { value: 'rotate', label: 'Rotate', disabled: true },
          { value: 'move', label: 'Move' },
          { value: 'scale', label: 'Scale' }
        ]}
        onValueChange={change}
      />
    ))
    await settled()
    const move = screen.getByRole('radio', { name: 'Move' })
    expect(move.tabIndex).toBe(0)
    expect((screen.getByRole('radio', { name: 'Rotate' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('radio', { name: 'Scale' }).tabIndex).toBe(-1)
    expect(move.getAttribute('aria-checked')).toBe('false')
    expect(change).not.toHaveBeenCalled()
    move.focus()
    fireEvent.keyDown(move, { key: 'ArrowRight' })
    expect(change).toHaveBeenCalledWith('scale')
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Scale' }))
  }
)

it('updates the Tab entry when options load or the selected option becomes disabled', async () => {
  const [options, setOptions] = createSignal<
    readonly { value: string; label: string; disabled?: boolean }[]
  >([])
  const [disabled, setDisabled] = createSignal(false)
  const change = vi.fn()
  render(() => (
    <SegmentedControl
      label="Dynamic tool"
      value="scale"
      options={options()}
      disabled={disabled()}
      onValueChange={change}
    />
  ))
  expect(screen.queryAllByRole('radio')).toHaveLength(0)
  setOptions([
    { value: 'move', label: 'Move' },
    { value: 'scale', label: 'Scale' }
  ])
  await settled()
  expect(screen.getByRole('radio', { name: 'Scale' }).tabIndex).toBe(0)
  setOptions([
    { value: 'move', label: 'Move' },
    { value: 'scale', label: 'Scale', disabled: true }
  ])
  await settled()
  expect(screen.getByRole('radio', { name: 'Move' }).tabIndex).toBe(0)
  expect((screen.getByRole('radio', { name: 'Scale' }) as HTMLButtonElement).disabled).toBe(true)
  setDisabled(true)
  await settled()
  for (const radio of screen.getAllByRole('radio')) {
    expect(radio.getAttribute('aria-disabled')).toBe('true')
    expect(radio.tabIndex === 0 && !(radio as HTMLButtonElement).disabled).toBe(false)
  }
  expect(change).not.toHaveBeenCalled()
})

it('keeps projection outside the axis hit area and preserves independent accessible commands', () => {
  const [projection, setProjection] = createSignal<'perspective' | 'orthographic'>('perspective')
  const onView = vi.fn()
  const result = render(() => (
    <OrientationGizmo
      quaternion={[0, 0, 0, 1]}
      projection={projection()}
      onView={onView}
      onProjection={() =>
        setProjection(value => (value === 'perspective' ? 'orthographic' : 'perspective'))
      }
    />
  ))
  const axes = result.container.querySelector<HTMLElement>('[data-slot="orientation-axes"]')!
  const toggle = screen.getByRole('button', { name: 'Toggle camera projection' })
  expect(within(axes).getAllByRole('button')).toHaveLength(6)
  expect(axes.nextElementSibling).toBe(toggle)
  // Every 24px axis hit target stays inside the 76px cluster. Projection follows
  // that cluster in normal flow, so its hit target cannot cover a projected axis.
  for (const axis of within(axes).getAllByRole('button')) {
    for (const coordinate of [axis.style.left, axis.style.top]) {
      expect(parseFloat(coordinate) - 12).toBeGreaterThanOrEqual(0)
      expect(parseFloat(coordinate) + 12).toBeLessThanOrEqual(76)
    }
  }
  expect(toggle.querySelector('[data-icon="box"]')).not.toBeNull()
  toggle.focus()
  fireEvent.click(toggle)
  flush()
  expect(toggle.querySelector('[data-icon="square"]')).not.toBeNull()
  expect(onView).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Back (+Z)' }))
  expect(onView).toHaveBeenCalledWith('back')
  expect(result.container.querySelector('[title]')).toBeNull()
})

it('keeps both camera projection glyphs available beneath the orientation axes', () => {
  let change!: (value: 'perspective' | 'orthographic') => void
  const result = render(() => {
    const [projection, setProjection] = createSignal<'perspective' | 'orthographic'>('perspective')
    change = setProjection
    return (
      <ViewportToolbar
        view="perspective"
        projection={projection()}
        quaternion={[0, 0, 0, 1]}
        grid={true}
        onView={() => {}}
        onProjection={() => {}}
        onFrame={() => {}}
        onGrid={() => {}}
      />
    )
  })
  flush()
  const button = result.getByRole('button', { name: 'Toggle camera projection' })
  expect(button.querySelector('.salp-icon[data-missing]')).toBeNull()
  expect(button.querySelector('.salp-icon')?.getAttribute('data-icon')).toBe('box')
  expect(button.querySelector('svg')?.innerHTML).toContain('<path')
  change('orthographic')
  flush()
  expect(button.querySelector('.salp-icon[data-missing]')).toBeNull()
  expect(button.querySelector('.salp-icon')?.getAttribute('data-icon')).toBe('square')
  expect(button.querySelector('svg')?.innerHTML).toContain('<rect')
})

it('morphs the rail into the active tool options only once that tool has some', () => {
  const [options, setOptions] = createSignal(false)
  const Options = () => (
    <>
      <Show when={options()}>
        <button type="button">Snap</button>
      </Show>
    </>
  )
  render(() => (
    <ViewportToolRail
      ariaLabel="Tools"
      tools={[{ id: 'select', label: 'Select', icon: 'mouse-pointer-2' }]}
      value="select"
      onValueChange={() => {}}
    >
      <Options />
    </ViewportToolRail>
  ))
  fireEvent.click(screen.getByRole('button', { name: 'Select' }))
  flush()
  expect(screen.queryByRole('toolbar', { name: 'Select options' })).toBeNull()
  setOptions(true)
  flush()
  expect(
    within(screen.getByRole('toolbar', { name: 'Select options' })).getByRole('button', {
      name: 'Snap'
    })
  ).toBeTruthy()
})
