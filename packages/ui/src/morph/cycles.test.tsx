import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { advance, settle } from '../../test/morph'
import { MorphSurface } from './surface'
import { MorphPopover } from './popover'
import { Button } from '../button'
import { AgentPanel } from '../agent-panel'

const { animate } = vi.hoisted(() => ({ animate: vi.fn() }))
vi.mock('../animate', () => ({ animate }))
let panelHeight = 180
let resize: ResizeObserverCallback | undefined
const active = new Set<() => void>()
type Frames = Record<string, (string | number | null) | (string | number | null)[]>

beforeEach(() => {
  vi.useFakeTimers()
  panelHeight = 180
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = callback
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  Object.defineProperty(Element.prototype, 'animate', { value: vi.fn(), configurable: true })
  // Unlike an immediately-resolved mock, the native driver commits its final
  // styles before finished resolves and retains an owned in-flight frame.
  animate.mockImplementation(
    (element: HTMLElement, frames: Frames, options: { duration?: number; delay?: number }) => {
      let resolve!: () => void
      const finished = new Promise<void>(done => {
        resolve = done
      })
      const write = (last: boolean) => {
        for (const [name, values] of Object.entries(frames)) {
          const sequence = Array.isArray(values) ? values : [values]
          const value = sequence[last ? sequence.length - 1 : 0]
          if (value != null)
            element.style.setProperty(
              name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`),
              String(value)
            )
        }
      }
      write(false)
      const stop = () => {
        clearTimeout(timer)
        active.delete(stop)
        resolve()
      }
      const timer = setTimeout(
        () => {
          write(true)
          stop()
        },
        ((options.duration ?? 0) + (options.delay ?? 0)) * 1000
      )
      active.add(stop)
      return { finished, stop }
    }
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const scaled = /scale\(([^)]+)\)/.exec(this.style.transform)
    const scale = scaled ? Number(scaled[1]!.split(',')[0]) : 1
    const width =
      (parseFloat(this.style.width) || (this.hasAttribute('data-morph-panel') ? 318 : 160)) * scale
    const height =
      (parseFloat(this.style.height) ||
        (this.hasAttribute('data-morph-panel') ? panelHeight : 32)) * scale
    return {
      x: 100,
      y: 100,
      width,
      height,
      top: 100,
      left: 100,
      bottom: 100 + height,
      right: 100 + width,
      toJSON() {}
    }
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    if (!this.hasAttribute('data-morph-panel'))
      return this.hasAttribute('data-morph-header') ? 0 : 32
    const surface = this.closest<HTMLElement>('[data-morph-surface]')
    // Real flex panels shrink inside a pinned frame. A resize must measure
    // independently of that constraint instead of chasing its own animation.
    const pinned = surface ? parseFloat(surface.style.height) : NaN
    return !this.classList.contains('absolute') && Number.isFinite(pinned)
      ? Math.min(panelHeight, pinned)
      : panelHeight
  })
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(160)
})
afterEach(() => {
  for (const stop of active) stop()
  animate.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (Element.prototype as Partial<Element>).animate
  vi.useRealTimers()
})

it('keeps a clickable, nonzero pill after three complete summon cycles with committed animation frames', async () => {
  const completed = vi.fn(),
    collapsed = vi.fn()
  const view = render(() => {
    const [expanded, setExpanded] = createSignal(false)
    return (
      <MorphSurface
        expanded={expanded()}
        preset="summon"
        anchor="bottom-center"
        collapsed={<button onClick={() => setExpanded(true)}>Review changes</button>}
        onExpanded={completed}
        onCollapsed={collapsed}
      >
        <input aria-label="Message" />
        <button onClick={() => setExpanded(false)}>Minimize</button>
      </MorphSurface>
    )
  })
  await settle()
  await advance(200)
  collapsed.mockClear()
  const pill = view.getByRole('button', { name: 'Review changes' })
  const surface = view.container.querySelector<HTMLElement>('[data-morph-surface]')!
  const phase = () =>
    view.container.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')
  for (let cycle = 0; cycle < 3; cycle++) {
    fireEvent.click(pill)
    await settle()
    expect(phase()).toBe('opening-main')
    await advance(379)
    expect(phase()).toBe('opening-main')
    await advance(1)
    expect(phase()).toBe('expanded')
    expect(completed).toHaveBeenCalledTimes(cycle + 1)
    fireEvent.click(view.getByRole('button', { name: 'Minimize' }))
    await settle()
    await advance(279)
    expect(phase()).toBe('closing-main')
    await advance(1)
    expect(phase()).toBe('collapsed')
    expect(collapsed).toHaveBeenCalledTimes(cycle + 1)
    expect(view.getByRole('button', { name: 'Review changes' })).toBe(pill)
    expect(surface.getBoundingClientRect().width).toBeGreaterThan(0)
    expect(surface.getBoundingClientRect().height).toBeGreaterThan(0)
    expect(surface.style.opacity).not.toBe('0')
    expect(surface.style.transform).toBe('')
    expect(active.size).toBe(0)
  }
  // Explicit transform identities avoid the hybrid driver's scale(0) endpoint.
  for (const [, frames] of animate.mock.calls) {
    const transform = (frames as Frames).transform
    if (Array.isArray(transform)) expect(transform).not.toContain('none')
  }
  view.unmount()
  expect(vi.getTimerCount()).toBe(0)
})

it('reopens from the same trigger while its retained popover is still folding', async () => {
  const closed = vi.fn()
  const view = render(() => {
    const [open, setOpen] = createSignal(false)
    let input!: HTMLInputElement
    return (
      <MorphPopover
        open={open()}
        onOpenChange={setOpen}
        header={<span>Connected files</span>}
        trigger="Open files"
        initialFocus={() => input}
        onAfterClose={closed}
      >
        <input
          ref={element => {
            input = element
          }}
          aria-label="Retained file query"
        />
        <Button onClick={() => setOpen(false)}>Done</Button>
      </MorphPopover>
    )
  })
  const trigger = view.getByRole('button', { name: 'Open files' })
  fireEvent.click(trigger)
  await settle()
  await advance(600)
  const input = screen.getByRole('textbox', { name: 'Retained file query' })
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Done' }))
  await settle()
  await advance(80)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(document.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')).toBe(
    'closing-main'
  )
  trigger.focus()
  fireEvent.click(trigger)
  await settle()
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByRole('textbox', { name: 'Retained file query' })).toBe(input)
  expect(document.activeElement).toBe(input)
  await advance(280)
  expect(document.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')).toBe(
    'expanded'
  )
  expect(closed).not.toHaveBeenCalled()
  const intentionalFocus = screen.getByRole('button', { name: 'Done' })
  fireEvent.click(intentionalFocus)
  await settle()
  await advance(80)
  trigger.focus()
  fireEvent.click(trigger)
  intentionalFocus.focus()
  await settle()
  expect(document.activeElement).toBe(intentionalFocus)
  await advance(280)
  fireEvent.click(intentionalFocus)
  await settle()
  await advance(440)
  expect(document.querySelector('[data-morph-surface]')).toBeNull()
  await advance(32)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(closed).toHaveBeenCalledOnce()
})

it('animates late long agent content before releasing the opening frame and keeps composer/footer outside its scroll body', async () => {
  let update!: (text: string) => void
  const view = render(() => {
    const [text, setText] = createSignal('Review one changed file')
    update = setText
    return (
      <MorphSurface expanded preset="summon" anchor="bottom-center" width={672}>
        <AgentPanel
          composer={<textarea aria-label="Floating prompt" />}
          footer={<button>Open thread</button>}
        >
          <article>{text()}</article>
          <section>Review changes</section>
        </AgentPanel>
      </MorphSurface>
    )
  })
  await settle()
  const surface = view.container.querySelector<HTMLElement>('[data-morph-surface]')!
  const prompt = view.getByRole('textbox', { name: 'Floating prompt' })
  const dialog = view.getByRole('dialog')
  const phase = () =>
    view.container.querySelector('[data-morph-phase]')?.getAttribute('data-morph-phase')
  const content = dialog.querySelector('article')!.parentElement!
  const body = content.parentElement!
  expect(body.classList.contains('overflow-y-auto')).toBe(true)
  expect(content.classList.contains('[&>*]:shrink-0')).toBe(true)
  expect(body.contains(prompt)).toBe(false)
  expect(body.contains(view.getByRole('button', { name: 'Open thread' }))).toBe(false)
  await advance(100)
  update('A late response with many paragraphs.\n\n'.repeat(80))
  panelHeight = 420
  await settle()
  resize?.([], {} as ResizeObserver)
  await advance(280)
  expect(phase()).toBe('opening-main')
  const retarget = animate.mock.calls.filter(call => call[0] === surface).at(-1)!
  expect(retarget[1]).toMatchObject({ height: ['180px', '420px'] })
  expect(surface.style.height).toBe('180px')
  await advance(379)
  expect(phase()).toBe('opening-main')
  await advance(1)
  expect(phase()).toBe('expanded')
  expect(surface.style.height).toBe('')
  expect(view.getByRole('textbox', { name: 'Floating prompt' })).toBe(prompt)
  // Native Markdown/text publication starts resizing before the next frame,
  // while ResizeObserver still handles media/layout changes without mutations.
  panelHeight = 480
  update('Another late response.\n\n'.repeat(100))
  await settle()
  expect(animate.mock.calls.filter(call => call[0] === surface).at(-1)![1]).toMatchObject({
    height: ['420px', '480px']
  })
  await advance(100)
  resize?.([], {} as ResizeObserver)
  await settle()
  expect(animate.mock.calls.filter(call => call[0] === surface).at(-1)![1]).toMatchObject({
    height: ['420px', '480px']
  })
  await advance(380)
  expect(surface.style.height).toBe('')
  expect(surface.style.getPropertyPriority('height')).toBe('')
  view.unmount()
  expect(active.size).toBe(0)
})
