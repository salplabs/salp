import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { LogViewport } from './log-viewport'

function metrics(node: HTMLElement) {
  Object.defineProperties(node, {
    scrollHeight: { configurable: true, value: 500 },
    clientHeight: { configurable: true, value: 100 }
  })
}
describe('LogViewport', () => {
  it('follows appended and streamed content only while pinned and releases every observer/listener', async () => {
    let publish!: (value: string) => unknown
    const pinned = vi.fn()
    const view = render(() => {
      const [text, setText] = createSignal('first')
      publish = setText
      return (
        <LogViewport ariaLabel="Live log" onPinnedChange={pinned}>
          {text()}
        </LogViewport>
      )
    })
    const node = view.getByRole('log')
    metrics(node)
    node.scrollTop = 400
    fireEvent.scroll(node)
    publish('streaming text')
    flush()
    await Promise.resolve()
    expect(node.scrollTop).toBe(500)
    node.scrollTop = 100
    fireEvent.scroll(node)
    publish('more streaming text')
    flush()
    await Promise.resolve()
    expect(node.scrollTop).toBe(100)
    expect(pinned).toHaveBeenLastCalledWith(false)
    node.scrollTop = 400
    fireEvent.scroll(node)
    expect(pinned).toHaveBeenLastCalledWith(true)
    const remove = vi.spyOn(node, 'removeEventListener')
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect')
    view.unmount()
    expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function))
    expect(remove).toHaveBeenCalledWith('load', expect.any(Function), true)
    expect(disconnect).toHaveBeenCalled()
  })
  it('honors retained-view activity and opt-out, and accepts an explicit content revision', async () => {
    let active!: (value: boolean) => unknown,
      follow!: (value: boolean) => unknown,
      version!: (value: number) => unknown
    const view = render(() => {
      const [a, setA] = createSignal(false),
        [f, setF] = createSignal(true),
        [v, setV] = createSignal(0)
      active = setA
      follow = setF
      version = setV
      return (
        <LogViewport
          as="pre"
          ariaLabel="Retained log"
          active={a()}
          follow={f()}
          contentVersion={v()}
        >
          Log
        </LogViewport>
      )
    })
    const node = view.getByRole('log')
    expect(node.tagName).toBe('PRE')
    metrics(node)
    version(1)
    flush()
    expect(node.scrollTop).toBe(0)
    active(true)
    flush()
    expect(node.scrollTop).toBe(500)
    follow(false)
    flush()
    node.scrollTop = 0
    version(2)
    flush()
    expect(node.scrollTop).toBe(0)
    view.unmount()
  })
})
