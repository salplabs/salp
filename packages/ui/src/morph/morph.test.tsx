import { screen } from '@testing-library/dom'
import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { advance, settle, mockMorphLayout } from '../../test/morph'
import { MorphSurface, useMorphFit, useMorphSurface } from './surface'
import { MorphPopover } from './popover'
import { morphOriginFrame, morphOriginTransform } from './origin'
import { measureMorphBox } from './animation'
import { Button } from '../button'

const { animate } = vi.hoisted(() => ({
  animate: vi.fn((_element: HTMLElement, _frames: unknown, _options: unknown) => ({
    finished: Promise.resolve(),
    stop: vi.fn()
  }))
}))
vi.mock('../animate', () => ({ animate }))
const layout = mockMorphLayout(animate)

it('opens the main bounds before the companion and folds the companion before releasing panel owners', async () => {
  let expand!: (value: boolean) => unknown
  let headerMounts = 0
  function Header() {
    headerMounts++
    const state = useMorphSurface()
    return <span>{state.expanded ? 'Panel' : 'Pill'}</span>
  }
  const collapsed = vi.fn()
  const view = render(() => {
    const [expanded, setExpanded] = createSignal(false)
    expand = setExpanded
    return (
      <MorphSurface
        expanded={expanded()}
        header={<Header />}
        collapsed={<button>Pill action</button>}
        companion={<button>Companion action</button>}
        onCollapsed={collapsed}
      >
        <input aria-label="Stable draft" />
      </MorphSurface>
    )
  })
  await settle()
  await advance(200)
  collapsed.mockClear()
  expand(true)
  await settle()
  const surface = view.container.querySelector('[data-morph-surface]')!
  const draft = view.getByRole('textbox', { name: 'Stable draft' }) as HTMLInputElement
  draft.value = 'unfinished'
  const panel = draft.closest<HTMLElement>('[data-morph-panel]')!
  expect(getComputedStyle(panel).top).toBe('40px')
  expect(view.container.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')).toBe(
    'opening-main'
  )
  expect(view.queryByRole('button', { name: 'Companion action' })).toBeNull()
  await advance(199)
  expect(view.queryByRole('button', { name: 'Companion action' })).toBeNull()
  await advance(1)
  expect(view.getByRole('button', { name: 'Companion action' })).toBeDefined()
  expect(draft.closest('[data-morph-panel]')?.classList.contains('absolute')).toBe(false)
  expect(panel.style.top).toBe('')
  await advance(220)
  expect(view.container.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')).toBe(
    'expanded'
  )
  expect(view.container.querySelector('[data-morph-surface]')).toBe(surface)
  expect(headerMounts).toBe(1)
  expand(false)
  await settle()
  expect(view.container.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')).toBe(
    'closing-companion'
  )
  expect(view.container.querySelector('[data-morph-panel] input')).toBe(draft)
  expect(draft.closest('[data-morph-panel]')?.classList.contains('absolute')).toBe(false)
  expect(draft.value).toBe('unfinished')
  expect(collapsed).not.toHaveBeenCalled()
  await advance(180)
  expect(view.container.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')).toBe(
    'closing-main'
  )
  await advance(280)
  expect(view.container.querySelector('[data-morph-panel]')).toBeNull()
  expect(view.getByRole('button', { name: 'Pill action' })).toBeDefined()
  expect(collapsed).toHaveBeenCalledOnce()
  view.unmount()
})

it('runs registered fits before measuring the opening target, so it never springs from unfitted content', async () => {
  let expand!: (value: boolean) => unknown
  const fit = vi.fn(() => {
    layout.panelHeight = 240
  })
  function Fitted() {
    useMorphFit(fit)
    return <textarea aria-label="Composer" />
  }
  const view = render(() => {
    const [expanded, setExpanded] = createSignal(false)
    expand = setExpanded
    return (
      <MorphSurface expanded={expanded()} preset="summon" anchor="bottom-center" width={672}>
        <Fitted />
      </MorphSurface>
    )
  })
  await settle()
  expand(true)
  await settle()
  expect(fit).toHaveBeenCalled()
  const surface = view.container.querySelector('[data-morph-surface]')
  expect(
    (animate.mock.calls.find(call => call[0] === surface)![1] as { height: string[] }).height.at(-1)
  ).toBe('280px')
  view.unmount()
})

it('opens from the bottom-edge slot without a pill, observes a late-mounted panel and restores natural sizing after resize', async () => {
  let expand!: (value: boolean) => unknown
  const view = render(() => {
    const [expanded, setExpanded] = createSignal(false)
    expand = setExpanded
    return (
      <MorphSurface expanded={expanded()} preset="summon" anchor="bottom-center" width={672}>
        <textarea aria-label="Composer" />
      </MorphSurface>
    )
  })
  await settle()
  expect(view.container.querySelector('[data-morph-surface]')).toBeNull()
  expand(true)
  await settle()
  const panel = view.container.querySelector<HTMLElement>('[data-morph-panel]')!
  expect(layout.observe).toHaveBeenCalledWith(panel)
  const opening = animate.mock.calls.find(
    call => call[0] === view.container.querySelector('[data-morph-surface]')
  )!
  expect(opening[1]).toMatchObject({ opacity: [0, 1], width: ['160px', '318px', '318px'] })
  // Unfolding holds its height while it widens; every property keeps the 380ms the morph waits for.
  const held = (opening[1] as { height: string[] }).height
  expect(held).toHaveLength(3)
  expect(held[0]).toBe(held[1])
  expect(opening[2]).toMatchObject({
    width: { duration: 0.38 },
    height: { duration: 0.38 },
    borderRadius: { duration: 0.38 }
  })
  await advance(380)
  const surface = view.container.querySelector<HTMLElement>('[data-morph-surface]')!
  expect(surface.style.height).toBe('')
  animate.mockClear()
  layout.panelHeight = 260
  layout.observerCallback?.([], {} as ResizeObserver)
  await settle()
  expect(animate.mock.calls.find(call => call[0] === surface)?.[1]).toMatchObject({
    height: ['220px', '300px']
  })
  expect(surface.style.height).toBe('')
  expand(false)
  await settle()
  await advance(280)
  expect(view.container.querySelector('[data-morph-surface]')).toBeNull()
  view.unmount()
  expect(layout.disconnect).toHaveBeenCalled()
})

it('reverses closing without remounting a draft and cancels phase work on disposal', async () => {
  let expand!: (value: boolean) => unknown
  const completed = vi.fn(),
    collapsed = vi.fn()
  const view = render(() => {
    const [expanded, setExpanded] = createSignal(true)
    expand = setExpanded
    return (
      <MorphSurface
        expanded={expanded()}
        collapsed={<span>Pill</span>}
        onExpanded={completed}
        onCollapsed={collapsed}
      >
        <input aria-label="Draft" />
      </MorphSurface>
    )
  })
  await settle()
  await advance(480)
  const input = view.getByRole('textbox', { name: 'Draft' })
  expand(false)
  await settle()
  await advance(90)
  expand(true)
  await settle()
  await advance(280)
  expect(view.getByRole('textbox', { name: 'Draft' })).toBe(input)
  expect(collapsed).not.toHaveBeenCalled()
  completed.mockClear()
  expand(false)
  await settle()
  view.unmount()
  await advance(1000)
  expect(collapsed).not.toHaveBeenCalled()
  expect(completed).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('reduced motion completes directly while the morph popover retains focus until its surfaces close', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const closed = vi.fn()
  const view = render(() => {
    const [open, setOpen] = createSignal(false)
    return (
      <MorphPopover
        open={open()}
        onOpenChange={setOpen}
        header={<span>Files</span>}
        collapsed={<span>Loading</span>}
        renderTrigger={attributes => <Button {...attributes}>Open files</Button>}
        onAfterClose={closed}
      >
        <Button onClick={() => setOpen(false)}>Done</Button>
      </MorphPopover>
    )
  })
  fireEvent.click(view.getByRole('button', { name: 'Open files' }))
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Done' }))
  await settle()
  await advance(100)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(closed).toHaveBeenCalledOnce()
  expect(animate).not.toHaveBeenCalled()
})

it('uses interrupted child frames and returns both directions to their CSS-driven target width', async () => {
  let expand!: (value: boolean) => unknown
  const view = render(() => {
    const [expanded, setExpanded] = createSignal(true)
    expand = setExpanded
    return (
      <MorphSurface expanded={expanded()} collapsedWidth={208} collapsed={<span>Pill</span>}>
        <input aria-label="Interrupted draft" />
      </MorphSurface>
    )
  })
  await settle()
  const surface = view.container.querySelector<HTMLElement>('[data-morph-surface]')!
  await advance(100)
  const panel = view.container.querySelector<HTMLElement>('[data-morph-panel]')!
  panel.style.opacity = '.65'
  expand(false)
  await settle()
  const closing = animate.mock.calls.filter(call => call[0] === panel).at(-1)!
  expect(closing[1]).toMatchObject({ opacity: [0.65, 0] })
  panel.style.opacity = '.35'
  expand(true)
  await settle()
  const opening = animate.mock.calls.filter(call => call[0] === panel).at(-1)!
  expect(opening[1]).toMatchObject({ opacity: [0.35, 1] })
  await advance(280)
  expect(surface.style.width).toBe('var(--morph-width)')
  expect(surface.style.getPropertyValue('--morph-width')).toContain('320px')
  expand(false)
  await settle()
  await advance(280)
  expect(surface.style.width).toBe('var(--morph-width)')
  expect(surface.style.getPropertyValue('--morph-width')).toBe('208px')
})

it('keeps a withdrawn standalone pill painted until its owned leave finishes', async () => {
  let show!: (value: boolean) => unknown
  const view = render(() => {
    const [pill, setPill] = createSignal(true)
    show = setPill
    return (
      <MorphSurface
        expanded={false}
        preset="summon"
        anchor="bottom-center"
        origin="bottom-center"
        collapsed={pill() ? <button>3 changes to review</button> : undefined}
      >
        <span>Panel</span>
      </MorphSurface>
    )
  })
  await settle()
  await advance(200)
  expect(view.getByRole('button', { name: '3 changes to review' })).toBeDefined()
  show(false)
  await settle()
  expect(view.container.textContent).toContain('3 changes to review')
  await advance(159)
  expect(view.container.querySelector('[data-morph-surface]')).not.toBeNull()
  await advance(1)
  expect(view.container.querySelector('[data-morph-surface]')).toBeNull()
})

it('uses the same short vertical travel regardless of origin X and flips only for an origin below the pill', () => {
  const surface = document.createElement('div')
  const origin = document.createElement('button')
  surface.getBoundingClientRect = vi.fn(
    () => ({ x: 400, y: 600, width: 200, height: 40 }) as DOMRect
  )
  const originBounds = vi.fn<() => DOMRect>()
  origin.getBoundingClientRect = originBounds
  for (const x of [-4000, 100, 5000]) {
    originBounds.mockReturnValue({ x, y: 50, width: 80, height: 24 } as DOMRect)
    expect(morphOriginFrame(surface, () => origin)).toEqual({
      transform: 'translate(0px, -8px) scale(0.96)',
      anchor: 'top center'
    })
  }
  originBounds.mockReturnValue({ x: 5000, y: 700, width: 80, height: 24 } as DOMRect)
  expect(morphOriginFrame(surface, () => origin)).toEqual({
    transform: 'translate(0px, 8px) scale(0.96)',
    anchor: 'bottom center'
  })
  expect(morphOriginTransform(surface, 'bottom-center')).toBe('translate(0px, 8px) scale(0.96)')
  expect(morphOriginTransform(surface, 'top-start')).toBe('translate(0px, -8px) scale(0.96)')
})

it('continues a fast loading-pill entry into the panel without a residual transform or double scale', async () => {
  let expand!: (value: boolean) => unknown
  const view = render(() => {
    const [expanded, setExpanded] = createSignal(false)
    expand = setExpanded
    return (
      <MorphSurface
        expanded={expanded()}
        collapsedWidth={208}
        collapsed={<span>Finding files…</span>}
      >
        <input aria-label="Files" />
      </MorphSurface>
    )
  })
  await settle()
  const surface = view.container.querySelector<HTMLElement>('[data-morph-surface]')!
  surface.style.transform = 'matrix(0.96, 0, 0, 0.96, 0, -8)'
  surface.style.opacity = '.65'
  surface.getBoundingClientRect = vi.fn(
    () =>
      ({
        x: 40,
        y: 42,
        width: surface.style.transform.startsWith('matrix') ? 199.68 : 208,
        height: surface.style.transform.startsWith('matrix') ? 38.4 : 40
      }) as DOMRect
  )
  expect(measureMorphBox(surface).width).toBeCloseTo(208)
  animate.mockClear()
  expand(true)
  await settle()
  expect(view.queryByRole('textbox', { name: 'Files' })).toBeNull()
  await advance(200)
  const frames = animate.mock.calls.find(
    call => call[0] === surface && 'width' in (call[1] as object)
  )![1]
  expect(frames).toMatchObject({
    width: ['208px', '318px'],
    height: ['40px', '220px'],
    opacity: [1, 1]
  })
  expect(surface.style.width).toBe('208px')
  await advance(280)
  expect(surface.style.width).toBe('var(--morph-width)')
  expect(surface.style.transform).toBe('')
})

it('enters immediately-ready popover content directly into its expansion', async () => {
  let show!: (value: boolean) => unknown
  const view = render(() => {
    const [open, setOpen] = createSignal(true)
    show = setOpen
    return (
      <MorphSurface
        expanded={open()}
        visible={open()}
        collapsedWidth={208}
        header={<span>Feature name</span>}
      >
        <input aria-label="Ready files" />
      </MorphSurface>
    )
  })
  await settle()
  const stage = () =>
    view.container.querySelector('[data-morph-presence]')?.getAttribute('data-morph-presence')
  // Ready content never waits on a pill entry; the main morph owns the fade from its origin slot.
  expect(stage()).toBe('present')
  expect(view.container.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')).toBe(
    'opening-main'
  )
  expect(view.getByRole('textbox', { name: 'Ready files' })).toBeTruthy()
  await advance(280)
  expect(view.container.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')).toBe(
    'expanded'
  )
  show(false)
  await settle()
  expect(view.container.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')).toBe(
    'closing-main'
  )
  await advance(280)
  expect(stage()).toBe('leaving')
  expect(view.container.querySelector('[data-morph-panel]')).toBeNull()
  await advance(160)
  expect(view.container.querySelector('[data-morph-surface]')).toBeNull()
})

it('keeps the expanded header laid out while folding and targets its compact height', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.hasAttribute('data-morph-panel')) return layout.panelHeight
    if (this.hasAttribute('data-morph-header'))
      return this.querySelector('[data-expanded-row]') ? 77 : 40
    return 32
  })
  let expand!: (value: boolean) => unknown
  const states: string[] = []
  function Header() {
    const state = useMorphSurface()
    return (
      <>
        {state.expanded ? <span data-expanded-row>Add files</span> : undefined}
        <span data-folding={state.folding ? '' : undefined}>Feature</span>
      </>
    )
  }
  const view = render(() => {
    const [expanded, setExpanded] = createSignal(false)
    expand = setExpanded
    return (
      <MorphSurface
        expanded={expanded()}
        header={<Header />}
        onPhaseChange={phase => states.push(phase)}
      >
        <input aria-label="Folded draft" />
      </MorphSurface>
    )
  })
  await settle()
  await advance(100)
  expand(true)
  await settle()
  await advance(300)
  const panel = view.container.querySelector<HTMLElement>('[data-morph-panel]')!
  expect(view.container.querySelector('[data-expanded-row]')).not.toBeNull()
  view.container.querySelector<HTMLElement>('[data-morph-surface]')!.getBoundingClientRect = () =>
    new DOMRect(40, 50, 320, 257)
  animate.mockClear()
  expand(false)
  await settle()
  await advance(100)
  expect(states.at(-1)).toBe('closing-main')
  // The open header and the panel offset stay put while the surface clips them away.
  expect(view.container.querySelector('[data-expanded-row]')).not.toBeNull()
  expect(view.container.querySelector('[data-folding]')).not.toBeNull()
  expect(panel.style.top).toBe('77px')
  const fold = animate.mock.calls.find(([element]) => element.hasAttribute('data-morph-surface'))!
  expect((fold[1] as { height: string[] }).height.at(-1)).toBe('40px')
  await advance(300)
  expect(states.at(-1)).toBe('collapsed')
  expect(view.container.querySelector('[data-expanded-row]')).toBeNull()
  expect(view.container.querySelector('[data-folding]')).toBeNull()
})

it('withdraws an open surface in place instead of folding it into its pill when foldOnClose is false', async () => {
  let setOpen!: (open: boolean) => unknown
  const phases: string[] = []
  const view = render(() => {
    const [open, changeOpen] = createSignal(true)
    setOpen = changeOpen
    return (
      <MorphSurface
        expanded={open()}
        visible={open()}
        foldOnClose={false}
        collapsedWidth={208}
        header={<span>Feature</span>}
        onPhaseChange={phase => phases.push(phase)}
      >
        <input aria-label="Panel field" />
      </MorphSurface>
    )
  })
  await settle()
  await advance(600)
  expect(phases.at(-1)).toBe('expanded')
  const resizes = () =>
    animate.mock.calls.some(
      ([, frames]) => 'height' in (frames as object) || 'width' in (frames as object)
    )
  // It had no shape to grow from either, so it opened the same way.
  expect(animate).toHaveBeenCalled()
  expect(resizes()).toBe(false)
  animate.mockClear()
  setOpen(false)
  await settle()
  await advance(400)
  // Only a fade toward the origin plays; no frame resizes the surface back to its pill.
  expect(resizes()).toBe(false)
  expect(view.container.querySelector('[data-morph-surface]')).toBeNull()
})

it('closes before loading finishes without a header or collapsed slot', async () => {
  const closed = vi.fn()
  const [open, setOpen] = createSignal(false)
  const view = render(() => (
    <MorphPopover
      open={open()}
      onOpenChange={setOpen}
      loading
      renderTrigger={attributes => <Button {...attributes}>Open files</Button>}
      onAfterClose={closed}
    >
      <span>Files</span>
    </MorphPopover>
  ))
  fireEvent.click(view.getByRole('button', { name: 'Open files' }))
  await settle()
  expect(screen.getByRole('dialog')).toBeDefined()
  setOpen(false)
  await settle()
  await advance(500)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(closed).toHaveBeenCalledOnce()
})

it.each([true, false])('reports a completed withdrawal only once (header %s)', async header => {
  const hidden = vi.fn()
  const [open, setOpen] = createSignal(true)
  render(() => (
    <MorphSurface
      expanded={open()}
      visible={open()}
      header={header ? <span>Title</span> : undefined}
      foldOnClose={false}
      onHidden={hidden}
    >
      <input aria-label="Panel field" />
    </MorphSurface>
  ))
  await settle()
  await advance(600)
  setOpen(false)
  await settle()
  await advance(500)
  expect(hidden).toHaveBeenCalledOnce()
})

it('does not report a hidden surface again when its owner closes later', async () => {
  const hidden = vi.fn()
  const [visible, setVisible] = createSignal(true)
  const [expanded, setExpanded] = createSignal(true)
  render(() => (
    <MorphSurface expanded={expanded()} visible={visible()} onHidden={hidden}>
      <input aria-label="Panel field" />
    </MorphSurface>
  ))
  await settle()
  await advance(600)
  setExpanded(false)
  await settle()
  await advance(500)
  setVisible(false)
  await settle()
  expect(hidden).toHaveBeenCalledOnce()
})

it('closes when content goes back to loading before positioning finishes', async () => {
  const closed = vi.fn()
  const [open, setOpen] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const view = render(() => (
    <MorphPopover
      open={open()}
      onOpenChange={setOpen}
      loading={loading()}
      renderTrigger={attributes => <Button {...attributes}>Open files</Button>}
      onAfterClose={closed}
    >
      <span>Files</span>
    </MorphPopover>
  ))
  fireEvent.click(view.getByRole('button', { name: 'Open files' }))
  await settle()
  setLoading(true)
  await settle()
  await advance(500)
  setOpen(false)
  await settle()
  await advance(500)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(closed).toHaveBeenCalledOnce()
})

it('does not start a resize when the panel changes as it closes', async () => {
  const [expanded, setExpanded] = createSignal(true)
  const view = render(() => (
    <MorphSurface expanded={expanded()} header="Search">
      <span>{expanded() ? 'Symbols' : 'Files'}</span>
    </MorphSurface>
  ))
  await settle()
  await advance(400)
  const surface = view.container.querySelector('[data-morph-surface]')
  animate.mockClear()
  layout.panelHeight = 260
  setExpanded(false)
  await settle()
  await settle()
  expect(animate.mock.calls.filter(([element]) => element === surface)).toHaveLength(1)
})
