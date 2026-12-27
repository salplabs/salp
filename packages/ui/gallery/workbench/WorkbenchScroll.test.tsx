import { render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { ComponentWorkbench } from '../ComponentWorkbench'

// Mounting the complete gallery takes seconds in jsdom.
it('mounts the complete gallery without taking focus or revealing a selected collection through page ancestors', async () => {
  const draft = document.createElement('input')
  document.body.append(draft)
  draft.focus()
  const focus = vi.spyOn(HTMLElement.prototype, 'focus')
  const reveal = vi.spyOn(Element.prototype, 'scrollIntoView')
  const scrollPage = vi.spyOn(window, 'scrollTo')
  const view = render(() => <ComponentWorkbench />)
  try {
    for (let index = 0; index < 6; index++) {
      flush()
      await Promise.resolve()
    }
    expect(document.activeElement).toBe(draft)
    expect(focus).not.toHaveBeenCalled()
    expect(reveal).not.toHaveBeenCalled()
    expect(scrollPage).not.toHaveBeenCalled()
  } finally {
    view.unmount()
    focus.mockRestore()
    reveal.mockRestore()
    scrollPage.mockRestore()
    draft.remove()
  }
}, 30_000)
