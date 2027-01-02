import { fireEvent, render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { MarkdownView } from './MarkdownView'

describe('MarkdownView document mode', () => {
  it('renders document heading levels and resolves relative project links', () => {
    const open = vi.fn()
    const text = '# Guide\n\nSee [Setup](./setup.md) and [Root](../README.md).'
    const view = render(() => (
      <MarkdownView text={text} basePath="docs/intro.md" document onOpen={open} />
    ))
    flush()
    expect(view.getByRole('heading', { level: 1, name: 'Guide' })).toBeDefined()
    fireEvent.click(view.getByRole('button', { name: 'Setup' }))
    fireEvent.click(view.getByRole('button', { name: 'Root' }))
    expect(open).toHaveBeenNthCalledWith(1, 'docs/setup.md')
    expect(open).toHaveBeenNthCalledWith(2, 'README.md')
    view.unmount()
  })
})
