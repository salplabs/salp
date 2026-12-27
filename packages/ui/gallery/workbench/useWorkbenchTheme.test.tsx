import { render } from '@solidjs/web'
import { fireEvent } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { flush, OBSERVE } from 'solid-js'
import { describe, expect, it } from 'vite-plus/test'
import colors from 'tailwindcss/colors'
import { WorkbenchHeader } from './WorkbenchHeader'
import { useWorkbenchTheme } from './useWorkbenchTheme'

function preserveRoot() {
  const element = document.documentElement
  const style = element.getAttribute('style')
  const className = element.getAttribute('class')
  return () => {
    if (style === null) element.removeAttribute('style')
    else element.setAttribute('style', style)
    if (className === null) element.removeAttribute('class')
    else element.setAttribute('class', className)
  }
}

async function choose(label: string, option: string) {
  const trigger = screen.getByRole('combobox', { name: label })
  trigger.focus()
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  flush()
  const item = await screen.findByRole('option', { name: option })
  fireEvent.click(item)
  flush()
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
}

describe('gallery palette preview', () => {
  it('applies accent and neutral choices through root palette shades and resets to orange and the stylesheet neutrals while retaining color mode', async () => {
    const restore = preserveRoot()
    document.documentElement.classList.remove('dark')
    document.documentElement.classList.add('light')
    const root = document.createElement('div')
    document.body.append(root)
    const dispose = render(() => <WorkbenchHeader />, root)
    try {
      flush()
      const element = document.documentElement
      expect(element.style.getPropertyValue('--salp-accent')).toBe('')
      expect(element.style.getPropertyValue('--salp-surface-muted')).toBe('')
      expect(element.style.getPropertyValue('--salp-text')).toBe('')
      expect(element.style.getPropertyValue('--salp-border')).toBe('')
      await choose('Accent palette', 'Blue')
      expect(document.documentElement.style.getPropertyValue('--salp-color-primary-500')).toBe(
        colors.blue[500]
      )
      expect(document.documentElement.style.getPropertyValue('--salp-color-primary-950')).toBe(
        colors.blue[950]
      )
      await choose('Neutral palette', 'Slate')
      expect(document.documentElement.style.getPropertyValue('--salp-color-neutral-50')).toBe(
        colors.slate[50]
      )
      expect(document.documentElement.style.getPropertyValue('--salp-color-neutral-900')).toBe(
        colors.slate[900]
      )
      const toggle = root.querySelector<HTMLButtonElement>('[aria-label="Use dark theme"]')
      if (toggle) {
        fireEvent.click(toggle)
        flush()
      }
      expect(document.documentElement.classList.contains('dark')).toBe(true)
      expect(element.style.getPropertyValue('--salp-accent')).toBe('')
      expect(element.style.getPropertyValue('--salp-surface')).toBe('')
      expect(element.style.getPropertyValue('--salp-text')).toBe('')
      expect(element.style.getPropertyValue('--salp-border')).toBe('')
      fireEvent.click(screen.getByRole('button', { name: 'Reset appearance' }))
      flush()
      for (const shade of [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950] as const) {
        expect(
          document.documentElement.style.getPropertyValue(`--salp-color-primary-${shade}`)
        ).toBe(colors.orange[shade])
        expect(
          document.documentElement.style.getPropertyValue(`--salp-color-neutral-${shade}`)
        ).toBe('')
      }
      expect(document.documentElement.classList.contains('dark')).toBe(true)
    } finally {
      dispose()
      root.remove()
      restore()
    }
  })

  it('restores prior inline values, priorities and color-mode classes when its owner disposes', () => {
    const restore = preserveRoot()
    const capture = OBSERVE!.diagnostics.capture()
    const root = document.createElement('div')
    document.body.append(root)
    const element = document.documentElement
    element.style.setProperty('--salp-color-primary-500', '#123456', 'important')
    element.style.setProperty('--salp-color-neutral-950', '#654321')
    element.style.setProperty('--salp-accent', 'var(--existing-primary)', 'important')
    element.style.setProperty('--salp-text', '#456789')
    element.style.removeProperty('--salp-surface-elevated')
    element.style.removeProperty('--salp-color-primary-50')
    element.style.setProperty('--unrelated-preview', 'retained')
    element.classList.add('dark', 'existing-owner')
    element.classList.remove('light')
    let theme!: ReturnType<typeof useWorkbenchTheme>
    const dispose = render(() => {
      theme = useWorkbenchTheme()
      return <span>Theme owner</span>
    }, root)
    try {
      flush()
      theme.setAccent('violet')
      theme.setNeutral('zinc')
      theme.toggleMode()
      flush()
      expect(element.classList.contains('light')).toBe(true)
      expect(element.style.getPropertyValue('--salp-color-primary-500')).toBe(colors.violet[500])
      dispose()
      expect(element.style.getPropertyValue('--salp-color-primary-500')).toBe('#123456')
      expect(element.style.getPropertyPriority('--salp-color-primary-500')).toBe('important')
      expect(element.style.getPropertyValue('--salp-color-neutral-950')).toBe('#654321')
      expect(element.style.getPropertyValue('--salp-accent')).toBe('var(--existing-primary)')
      expect(element.style.getPropertyPriority('--salp-accent')).toBe('important')
      expect(element.style.getPropertyValue('--salp-text')).toBe('#456789')
      expect(element.style.getPropertyValue('--salp-surface-elevated')).toBe('')
      expect(element.style.getPropertyValue('--salp-color-primary-50')).toBe('')
      expect(element.style.getPropertyValue('--unrelated-preview')).toBe('retained')
      expect(element.classList.contains('dark')).toBe(true)
      expect(element.classList.contains('light')).toBe(false)
      expect(element.classList.contains('existing-owner')).toBe(true)
      expect(
        capture.events.filter(event =>
          /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|REACTIVE_WRITE_IN_OWNED_SCOPE/.test(
            event.code
          )
        )
      ).toEqual([])
    } finally {
      dispose()
      capture.stop()
      root.remove()
      restore()
    }
  })
})
