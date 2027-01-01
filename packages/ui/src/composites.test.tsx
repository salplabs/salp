import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { ChatMessages, ChatReasoning, type ChatMessage } from './chat'
import { ColorPicker } from './color-picker'

const NativeMutationObserver = globalThis.MutationObserver

class TrackedMutationObserver implements MutationObserver {
  private native: MutationObserver
  constructor(readonly callback: MutationCallback) {
    this.native = new NativeMutationObserver(callback)
    mutations.push(this)
  }
  observe = vi.fn((target: Node, options?: MutationObserverInit) =>
    this.native.observe(target, options)
  )
  disconnect = vi.fn(() => this.native.disconnect())
  takeRecords = () => this.native.takeRecords()
}

class TrackedResizeObserver {
  constructor(readonly callback: ResizeObserverCallback) {
    resizes.push(this)
  }
  observe = vi.fn((_target: Element) => {})
  unobserve = vi.fn((_target: Element) => {})
  disconnect = vi.fn(() => {})
  deliver() {
    this.callback([], this as unknown as ResizeObserver)
  }
}

let mutations: TrackedMutationObserver[] = []
let resizes: TrackedResizeObserver[] = []
let contentHeight = 900
const viewportHeight = 300

async function settleMutations() {
  // Actual MutationObserver delivery happens after the current DOM update turn.
  await Promise.resolve()
  await Promise.resolve()
}

function renderConversation() {
  let stream!: (text: string) => unknown
  let append!: () => void
  const result = render(() => {
    const [text, setText] = createSignal('First tokens')
    const [messages, setMessages] = createSignal<ChatMessage[]>([
      { id: 'first', role: 'assistant', content: <span>{text()}</span> }
    ])
    stream = setText
    append = () =>
      setMessages(items => [
        ...items,
        { id: `reply-${items.length}`, role: 'assistant', content: 'Another reply' }
      ])
    return <ChatMessages messages={messages()} label="Agent conversation" />
  })
  flush()
  const viewport = result.getByRole('log', { name: 'Agent conversation' }) as HTMLDivElement
  return { ...result, viewport, stream, append }
}

describe('ChatMessages reader position', () => {
  beforeEach(() => {
    contentHeight = 900
    mutations = []
    resizes = []
    const positions = new WeakMap<Element, number>()
    // jsdom has no layout. Model browser clamping, rather than accepting scrollTop > its maximum.
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('salp-chat-messages') ? contentHeight : 0
    })
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('salp-chat-messages') ? viewportHeight : 0
    })
    vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
      return positions.get(this) ?? 0
    })
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (
      this: Element,
      value: number
    ) {
      positions.set(this, Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)))
    })
    vi.stubGlobal('MutationObserver', TrackedMutationObserver)
    vi.stubGlobal('ResizeObserver', TrackedResizeObserver)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('starts at the newest message and follows streaming, new replies and resized content near the bottom', async () => {
    const result = renderConversation()
    expect(result.viewport.scrollTop).toBe(600)
    contentHeight = 1040
    result.stream('More streamed tokens')
    flush()
    await settleMutations()
    expect(result.viewport.scrollTop).toBe(740)

    // A reader just above the bottom still wants to follow the active reply.
    result.viewport.scrollTop = 725
    fireEvent.scroll(result.viewport)
    contentHeight = 1250
    result.append()
    flush()
    await settleMutations()
    expect(result.viewport.scrollTop).toBe(950)

    contentHeight = 1400
    resizes[0]!.deliver()
    expect(result.viewport.scrollTop).toBe(1100)
  })

  it('leaves a reader scrolled away in place until they return to the bottom', async () => {
    const result = renderConversation()
    result.viewport.scrollTop = 120
    fireEvent.scroll(result.viewport)
    contentHeight = 1300
    result.stream('A much longer streamed response')
    result.append()
    flush()
    await settleMutations()
    resizes[0]!.deliver()
    expect(result.viewport.scrollTop).toBe(120)

    result.viewport.scrollTop = contentHeight - viewportHeight
    fireEvent.scroll(result.viewport)
    contentHeight = 1500
    result.stream('The next response tokens')
    flush()
    await settleMutations()
    expect(result.viewport.scrollTop).toBe(1200)
  })

  it('disconnects observers and its scroll listener and ignores queued deliveries after disposal', async () => {
    const result = renderConversation()
    const mutation = mutations[0]!
    const resize = resizes[0]!
    expect(resize.observe).toHaveBeenCalledWith(result.viewport.firstElementChild)
    const removeListener = vi.spyOn(result.viewport, 'removeEventListener')
    result.unmount()
    expect(removeListener).toHaveBeenCalledWith('scroll', expect.any(Function))
    expect(mutation.disconnect).toHaveBeenCalledTimes(1)
    expect(resize.disconnect).toHaveBeenCalledTimes(1)

    result.viewport.scrollTop = 125
    contentHeight = 2000
    result.viewport.append(document.createTextNode('A late DOM update'))
    await settleMutations()
    mutation.callback([], mutation)
    resize.deliver()
    expect(result.viewport.scrollTop).toBe(125)
  })
})

describe('native composite controls', () => {
  it('keeps host-defined CSS color text editable alongside an independently named native swatch', () => {
    const changed = vi.fn()
    const result = render(() => (
      <ColorPicker label="Accent" value="rgba(255, 0, 0, 0.5)" onValueChange={changed} />
    ))
    flush()
    expect(result.getByRole('group', { name: 'Accent' })).toBeDefined()
    const text = result.getByRole('textbox', { name: 'Accent value' }) as HTMLInputElement
    expect(text.value).toBe('rgba(255, 0, 0, 0.5)')
    fireEvent.change(text, { target: { value: 'var(--project-accent)' } })
    expect(changed).toHaveBeenCalledExactlyOnceWith('var(--project-accent)')
    const swatch = result.getByLabelText('Accent swatch') as HTMLInputElement
    fireEvent.input(swatch, { target: { value: '#123456' } })
    expect(changed).toHaveBeenLastCalledWith('#12345680')
  })

  it('reports native reasoning disclosure changes and accepts a host-controlled close', async () => {
    const changed = vi.fn()
    let close!: () => void
    const result = render(() => {
      const [open, setOpen] = createSignal(false)
      close = () => setOpen(false)
      return (
        <ChatReasoning
          title="Why this change?"
          open={open()}
          onOpenChange={value => {
            changed(value)
            setOpen(value)
          }}
        >
          Explanation
        </ChatReasoning>
      )
    })
    flush()
    const toggle = result.getByRole('button', { name: 'Why this change?' })
    toggle.click()
    await waitFor(() => expect(changed).toHaveBeenCalledWith(true))
    flush()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(result.getByText('Explanation')).toBeDefined()
    close()
    flush()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    // Collapsible retains closed content, hidden and inert.
    expect((result.getByText('Explanation').closest('[role=region]') as HTMLElement).hidden).toBe(
      true
    )
  })

  it('shows a hidden reasoning trace as status text instead of an empty disclosure', () => {
    const result = render(() => <ChatReasoning active> </ChatReasoning>)
    flush()
    expect(result.queryByRole('button')).toBeNull()
    expect(result.getByRole('status').textContent).toContain('Thinking…')
    result.unmount()
    const done = render(() => <ChatReasoning>{''}</ChatReasoning>)
    flush()
    expect(done.container.textContent).toBe('')
  })
})

it('commits completed color edits and retains alpha when the opaque swatch changes', () => {
  const commit = vi.fn()
  const view = render(() => {
    const [value, setValue] = createSignal('#f008')
    return (
      <ColorPicker label="Tint" value={value()} onValueChange={setValue} onValueCommit={commit} />
    )
  })
  const swatch = view.getByLabelText('Tint swatch') as HTMLInputElement
  const text = view.getByRole('textbox', { name: 'Tint value' }) as HTMLInputElement
  expect(swatch.value).toBe('#ff0000')
  fireEvent.input(swatch, { target: { value: '#00ff00' } })
  flush()
  expect(text.value).toBe('#00ff0088')
  expect(commit).not.toHaveBeenCalled()
  fireEvent.change(swatch)
  flush()
  expect(commit).toHaveBeenLastCalledWith('#00ff0088')
  fireEvent.input(text, { target: { value: '#123456ab' } })
  flush()
  fireEvent.keyDown(text, { key: 'Enter' })
  fireEvent.blur(text)
  expect(commit).toHaveBeenCalledTimes(2)
  expect(commit).toHaveBeenLastCalledWith('#123456ab')
  expect(swatch.value).toBe('#123456')
})

it('admits the same completed color again after an external source update', () => {
  let update!: (value: string) => void
  const commit = vi.fn()
  const view = render(() => {
    const [value, setValue] = createSignal('#ff0000')
    update = setValue
    return (
      <ColorPicker
        label="External"
        value={value()}
        onValueChange={setValue}
        onValueCommit={commit}
      />
    )
  })
  const input = view.getByRole('textbox', { name: 'External value' })
  fireEvent.keyDown(input, { key: 'Enter' })
  flush()
  update('#0000ff')
  flush()
  fireEvent.change(view.getByLabelText('External swatch'), { target: { value: '#ff0000' } })
  flush()
  expect(commit).toHaveBeenCalledTimes(2)
  expect(commit).toHaveBeenLastCalledWith('#ff0000')
})
