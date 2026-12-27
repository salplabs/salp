import { render } from '@solidjs/web'
import { fireEvent } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { ComponentWorkbench } from '../ComponentWorkbench'
import { GALLERY_CATEGORIES } from './GallerySections'

// Mounting the complete gallery takes seconds in jsdom.
it('links every category to its own labelled section and marks the jump target', () => {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <ComponentWorkbench />, root)
  try {
    flush()
    const nav = screen.getByRole('navigation', { name: 'Gallery sections' })
    for (const category of GALLERY_CATEGORIES) {
      const section = document.getElementById(category.id)!
      expect(section.getAttribute('aria-labelledby')).toBe(`${category.id}-title`)
      expect(nav.querySelector(`a[href="#${category.id}"]`)?.textContent).toBe(category.label)
    }
    const studio = document.getElementById('studio')!
    const scroll = vi.fn()
    studio.scrollIntoView = scroll
    fireEvent.click(nav.querySelector('a[href="#studio"]')!)
    flush()
    expect(scroll).toHaveBeenCalledOnce()
    expect(nav.querySelector('[aria-current="location"]')?.getAttribute('href')).toBe('#studio')
  } finally {
    dispose()
    root.remove()
  }
}, 30_000)
