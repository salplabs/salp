import { createRoot, createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
const { animateMock } = vi.hoisted(() => ({ animateMock: vi.fn() }))
vi.mock('motion/mini', () => ({ animate: animateMock }))
import { animateElement, createExitPresence, prefersReducedMotion } from './motion'

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('owned motion', () => {
  it('applies final popover state immediately when reduced motion is requested', async () => {
    const element = document.createElement('div')
    Object.defineProperty(element, 'animate', { value: vi.fn(), configurable: true })
    const entering = animateElement(element, 'popover-in', true)
    await entering.finished
    expect(element.style.opacity).toBe('1')
    expect(element.style.transform).toBe('none')
    const leaving = animateElement(element, 'popover-out', true)
    await leaving.finished
    leaving.cancel()
    expect(element.style.opacity).toBe('0')
    expect(element.style.transform).toBe('translateY(4px) scale(0.98)')
    expect(animateMock).not.toHaveBeenCalled()
  })

  it('uses final styles when the host does not provide native animation support', async () => {
    const element = document.createElement('div')
    await animateElement(element, 'fade-out', false).finished
    expect(element.style.opacity).toBe('0')
    expect(element.style.transform).toBe('')
    expect(animateMock).not.toHaveBeenCalled()
  })

  it('respects the OS preference by default', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true }))
    )
    expect(prefersReducedMotion()).toBe(true)
    const element = document.createElement('div')
    animateElement(element, 'fade-in')
    expect(element.style.opacity).toBe('1')
    expect(animateMock).not.toHaveBeenCalled()
  })

  it('settles pending work on idempotent cancellation even when upstream playback stays pending', async () => {
    const element = document.createElement('div')
    Object.defineProperty(element, 'animate', { value: vi.fn(), configurable: true })
    const cancel = vi.fn()
    animateMock.mockReturnValue(Object.assign(new Promise<void>(() => {}), { cancel }))
    const handle = animateElement(element, 'popover-in', false)
    handle.cancel()
    handle.cancel()
    await handle.finished
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(element.style.opacity).toBe('')
  })

  it('settles when native playback completes normally', async () => {
    const element = document.createElement('div')
    Object.defineProperty(element, 'animate', { value: vi.fn(), configurable: true })
    let complete!: () => void
    const cancel = vi.fn()
    animateMock.mockReturnValue(
      Object.assign(
        new Promise<void>(resolve => {
          complete = resolve
        }),
        { cancel }
      )
    )
    const handle = animateElement(element, 'fade-in', false)
    complete()
    await handle.finished
    expect(cancel).not.toHaveBeenCalled()
  })
})

describe('createExitPresence', () => {
  it('stays present through the exit duration only after closing', () => {
    vi.useFakeTimers()
    try {
      const [open, setOpen] = createSignal(false)
      const present = createRoot(() => createExitPresence(open, 100))
      flush()
      expect(present()).toBe(false)
      setOpen(true)
      flush()
      expect(present()).toBe(true)
      setOpen(false)
      flush()
      expect(present()).toBe(true)
      vi.advanceTimersByTime(100)
      flush()
      expect(present()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
