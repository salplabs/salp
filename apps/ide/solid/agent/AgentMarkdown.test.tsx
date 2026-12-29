import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ViewShown } from '@salpland/ui'
import { AgentMarkdown } from './AgentMarkdown'

const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
afterEach(() => {
  if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
})

describe('native Agent Markdown parity', () => {
  it('renders code, lists and tables and routes code copy and project links', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const open = vi.fn()
    const text =
      '## Result\n\n**Ready**\n\n- One\n- Two\n\n```json\n{"ok":true}\n```\n\n[File](BP/entities/cow.json)\n\n| Key | Value |\n| --- | --- |\n| ok | true |'
    const view = render(() => <AgentMarkdown text={text} onOpen={open} />)
    flush()
    expect(view.getByRole('heading', { level: 3, name: 'Result' })).toBeDefined()
    expect(view.getAllByRole('listitem')).toHaveLength(2)
    expect(view.getByRole('table').textContent).toContain('Value')
    fireEvent.click(view.getByRole('button', { name: 'Copy code' }))
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('{"ok":true}'))
    await vi.waitFor(() => {
      flush()
      expect(view.getByRole('button', { name: 'Copied' })).toBeDefined()
    })
    // The outcome is announced, not only shown on the button.
    expect(view.getByRole('status').textContent).toBe('Copied')
    writeText.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(view.getByRole('button', { name: 'Copied' }))
    await vi.waitFor(() => {
      flush()
      expect(view.getByRole('button', { name: 'Not copied' })).toBeDefined()
    })
    expect(view.getByRole('status').textContent).toBe('Could not copy')
    fireEvent.click(view.getByRole('button', { name: 'File' }))
    expect(open).toHaveBeenCalledExactlyOnceWith('BP/entities/cow.json')
    view.unmount()
  })

  it('links earlier text once the address arrives at the end of a streamed reply', () => {
    const [text, setText] = createSignal('See [the docs][1].\n\n')
    const view = render(() => <AgentMarkdown text={text()} onOpen={() => {}} />)
    flush()
    expect(view.queryByRole('link')).toBeNull()
    setText(value => `${value}[1]: https://example.com`)
    flush()
    expect(view.getByRole('link', { name: 'the docs' })).toBeDefined()
    view.unmount()
  })

  it('only writes the text that a streamed reply adds, whatever block it ends in', async () => {
    const reply =
      '# Plan\n\nSee **the [docs](https://example.com) now** or `x`.\n\n> Quoted *text*\n\n- One\n- Two **bold** and\n\n| Key | Value |\n| --- | --- |\n| ok | **true** |\n\n```json\n{"ok":true,\n"b":1}\n```\n\nDone *now*'
    const [text, setText] = createSignal('')
    const view = render(() => <AgentMarkdown text={text()} onOpen={() => {}} />)
    const grown = new Set<string>()
    for (let end = 1; end <= reply.length; end++) {
      const blocks = [...view.container.firstElementChild!.children]
      const before = blocks.slice(0, -1).map(block => block.outerHTML)
      const last = blocks.at(-1)
      setText(reply.slice(0, end))
      flush()
      const now = [...view.container.firstElementChild!.children]
      // Every block but the last is the same element with the same content.
      expect(now.slice(0, before.length)).toEqual(blocks.slice(0, -1))
      expect(now.slice(0, before.length).map(block => block.outerHTML)).toEqual(before)
      if (last && last.textContent && now[blocks.length - 1] === last) grown.add(last.tagName)
    }
    expect([...grown].sort()).toEqual(['BLOCKQUOTE', 'DIV', 'H2', 'P', 'UL'])
    const whole = render(() => <AgentMarkdown text={reply} onOpen={() => {}} />)
    flush()
    await vi.waitFor(() => {
      flush()
      expect(view.container.textContent).toBe(whole.container.textContent)
    })
    whole.unmount()
    view.unmount()
  })

  it('waits with a streamed reply while nobody sees it', () => {
    const [text, setText] = createSignal('One')
    const [shown, setShown] = createSignal(false)
    const view = render(() => (
      <ViewShown value={shown}>
        <AgentMarkdown text={text()} onOpen={() => {}} />
      </ViewShown>
    ))
    flush()
    setText('One two')
    flush()
    expect(view.container.textContent).toBe('One')
    setShown(true)
    flush()
    expect(view.container.textContent).toBe('One two')
    view.unmount()
  })

  it('keeps raw HTML, remote images and unsafe links inert', () => {
    const open = vi.fn()
    const text =
      '<img src=x onerror="alert(1)">\n\n[bad](javascript:alert(1))\n\n![tracker](https://example.com/pixel.png)\n\n[escape](../secret)\n\n[web](https://example.com)'
    const view = render(() => <AgentMarkdown text={text} onOpen={open} />)
    flush()
    expect(view.container.querySelector('img, script')).toBeNull()
    expect(view.getAllByRole('link')).toHaveLength(1)
    const web = view.getByRole('link', { name: 'web' })
    expect(web.getAttribute('href')).toBe('https://example.com')
    expect(web.getAttribute('rel')).toBe('noopener noreferrer')
    expect(view.queryByRole('button')).toBeNull()
    expect(open).not.toHaveBeenCalled()
    view.unmount()
  })
})
