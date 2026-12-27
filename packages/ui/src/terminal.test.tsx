import { render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { Terminal, loadXterm } from './terminal'

const write = vi.fn()
const writeln = vi.fn()
const clear = vi.fn()
const reset = vi.fn()
const focus = vi.fn()
const dispose = vi.fn()
const fit = vi.fn()
const open = vi.fn()
const loadAddon = vi.fn()
const onData = vi.fn(() => ({ dispose: vi.fn() }))
const keyHandler = vi.fn<(handler: (event: KeyboardEvent) => boolean) => void>()
const selection = { text: '', row: 1, changed: () => {} }
const clearSelection = vi.fn(() => {
  selection.text = ''
})

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    write = write
    writeln = writeln
    clear = clear
    reset = reset
    focus = focus
    dispose = dispose
    open = open
    loadAddon = loadAddon
    onData = onData
    attachCustomKeyEventHandler = keyHandler
    onSelectionChange = (listener: () => void) => {
      selection.changed = listener
      return { dispose: vi.fn() }
    }
    hasSelection = () => selection.text !== ''
    getSelection = () => selection.text
    getSelectionPosition = () => ({
      start: { x: 1, y: selection.row },
      end: { x: 1 + selection.text.length, y: selection.row }
    })
    clearSelection = clearSelection
    constructor(options: Record<string, unknown>) {
      Object.assign(this.options, options)
    }
  }
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = fit
    activate = vi.fn()
    dispose = vi.fn()
  }
}))
const webglLoss = vi.fn()
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss = webglLoss
    activate = vi.fn()
    dispose = vi.fn()
  }
}))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

describe('Terminal', () => {
  afterEach(() => {
    write.mockClear()
    writeln.mockClear()
    clear.mockClear()
    reset.mockClear()
    focus.mockClear()
    dispose.mockClear()
    fit.mockClear()
    open.mockClear()
    loadAddon.mockClear()
    onData.mockClear()
    keyHandler.mockClear()
    clearSelection.mockClear()
    selection.text = ''
    webglLoss.mockClear()
    vi.unstubAllGlobals()
  })

  it('copies a selection on Ctrl+C outside macOS and otherwise lets the interrupt through', async () => {
    const writeText = vi.fn(async (_text: string) => undefined)
    const stub = (platform: string) =>
      vi.stubGlobal('navigator', { platform, userAgent: platform, clipboard: { writeText } })
    stub('Win32')
    const ready = vi.fn()
    const view = render(() => <Terminal onReady={ready} />)
    await waitFor(() => expect(ready).toHaveBeenCalled())
    const handle = keyHandler.mock.calls[0]![0]
    const press = () => new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true })

    expect(handle(press())).toBe(true) // nothing selected: xterm sends the interrupt
    selection.text = 'picked'
    const copy = press()
    expect(handle(copy)).toBe(false)
    expect(copy.defaultPrevented).toBe(true)
    expect(writeText).toHaveBeenCalledExactlyOnceWith('picked')
    await waitFor(() => expect(clearSelection).toHaveBeenCalledOnce())

    stub('MacIntel')
    selection.text = 'picked'
    expect(handle(press())).toBe(true) // macOS copies with Cmd+C
    view.unmount()
  })

  it('lazy-loads xterm, exposes a controller, and disposes on unmount', async () => {
    const ready = vi.fn()
    const view = render(() => <Terminal ariaLabel="Demo terminal" onReady={ready} class="h-40" />)
    expect(view.getByRole('status', { name: 'Loading terminal…' })).toBeTruthy()
    await waitFor(() => expect(ready).toHaveBeenCalled())
    expect(open).toHaveBeenCalled()
    expect(loadAddon).toHaveBeenCalledTimes(2) // fit + WebGL (default renderer)
    expect(webglLoss).toHaveBeenCalled()
    expect(fit).toHaveBeenCalled()
    const controller = ready.mock.calls[0]![0]
    controller.write('hello')
    controller.writeln('world')
    controller.clear()
    controller.reset()
    expect(write).toHaveBeenCalledWith('hello')
    expect(writeln).toHaveBeenCalledWith('world')
    expect(clear).toHaveBeenCalled()
    expect(reset).toHaveBeenCalled()
    expect(view.getByRole('group', { name: 'Demo terminal' }).getAttribute('data-status')).toBe(
      'ready'
    )
    view.unmount()
    flush()
    expect(dispose).toHaveBeenCalled()
  })

  it('skips the WebGL renderer when disabled', async () => {
    const ready = vi.fn()
    const view = render(() => <Terminal webgl={false} onReady={ready} />)
    await waitFor(() => expect(ready).toHaveBeenCalled())
    expect(loadAddon).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it('honors readonly stdin and reuses the shared loader', async () => {
    let publish!: (value: boolean) => unknown
    const ready = vi.fn()
    const first = await loadXterm()
    const second = await loadXterm()
    expect(first).toBe(second)
    const view = render(() => {
      const [readonly, setReadonly] = createSignal(true)
      publish = setReadonly
      return <Terminal readonly={readonly()} onReady={ready} />
    })
    await waitFor(() => expect(ready).toHaveBeenCalled())
    const instance = ready.mock.calls[0]![0].raw()
    expect(instance?.options.disableStdin).toBe(true)
    publish(false)
    flush()
    expect(instance?.options.disableStdin).toBe(false)
    view.unmount()
  })
  it.each(['denied', 'missing'])(
    'retains the selection when clipboard access is %s and copying fails',
    async mode => {
      const writeText = vi.fn(async () => {
        throw new Error('denied')
      })
      vi.stubGlobal('navigator', {
        platform: 'Win32',
        userAgent: 'Win32',
        clipboard: mode === 'missing' ? undefined : { writeText }
      })
      const copy = vi.fn(() => false)
      Object.defineProperty(document, 'execCommand', { configurable: true, value: copy })
      const ready = vi.fn()
      const view = render(() => <Terminal onReady={ready} />)
      try {
        await waitFor(() => expect(ready).toHaveBeenCalled())
        selection.text = 'picked'
        const handle = keyHandler.mock.calls.at(-1)![0]
        expect(
          handle(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true }))
        ).toBe(false)
        await Promise.resolve()
        await Promise.resolve()
        expect(selection.text).toBe('picked')
        expect(copy).toHaveBeenCalledWith('copy')
      } finally {
        Reflect.deleteProperty(document, 'execCommand')
        view.unmount()
        vi.unstubAllGlobals()
      }
    }
  )

  it('updates the terminal when only inline theme tokens change', async () => {
    const root = document.documentElement
    const old = root.style.getPropertyValue('--salp-surface')
    root.style.setProperty('--salp-surface', '#123456')
    const ready = vi.fn()
    const view = render(() => <Terminal onReady={ready} />)
    try {
      await waitFor(() => expect(ready).toHaveBeenCalled())
      const term = ready.mock.calls[0]![0].raw()
      expect(term.options.theme.background).toBe('#123456')
      root.style.setProperty('--salp-surface', '#111222')
      await Promise.resolve()
      expect(term.options.theme.background).toBe('#111222')
    } finally {
      view.unmount()
      root.style.setProperty('--salp-surface', old)
    }
  })

  it.each(['first', 'second', 'mid-drag', 'same range'])(
    'keeps a new selection of %s if the clipboard write finishes later',
    async next => {
      let finish!: () => void
      const writing = new Promise<void>(resolve => {
        finish = resolve
      })
      vi.stubGlobal('navigator', {
        platform: 'Win32',
        userAgent: 'Win32',
        clipboard: { writeText: () => writing }
      })
      const ready = vi.fn()
      const view = render(() => <Terminal onReady={ready} />)
      await waitFor(() => expect(ready).toHaveBeenCalled())
      selection.text = 'first'
      keyHandler.mock.calls[0]![0](
        new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true })
      )
      if (next === 'same range') {
        // Selecting the same range again does not fire xterm's change event.
        const host = open.mock.calls[0]![0] as HTMLElement
        host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      } else if (next === 'mid-drag') {
        // xterm only notifies selection listeners on mouseup.
        selection.row++
      } else {
        selection.text = next
        selection.changed()
      }
      finish()
      await writing
      await Promise.resolve()
      expect(clearSelection).not.toHaveBeenCalled()
      view.unmount()
    }
  )
})
