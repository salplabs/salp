import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
