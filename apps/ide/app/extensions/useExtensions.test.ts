// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { applyTheme, builtinTheme, mergeTheme } from './theme'

const root = document.documentElement
const originalStyle = root.getAttribute('style')
const originalClass = root.getAttribute('class')
afterEach(() => {
  if (originalStyle === null) root.removeAttribute('style')
  else root.setAttribute('style', originalStyle)
  if (originalClass === null) root.removeAttribute('class')
  else root.setAttribute('class', originalClass)
})

describe('applyTheme', () => {
  it('cross-fades theme switches but applies repeats and the startup theme directly', () => {
    const transitions: Array<() => void> = []
    let skipped = 0
    const transition = (update: () => void) => {
      transitions.push(update)
      update()
      const running = new Promise<void>(() => {})
      return { ready: running, finished: running, skipTransition: () => skipped++ }
    }
    Object.assign(document, { startViewTransition: transition })
    try {
      const base = builtinTheme('dark')
      applyTheme(base)
      applyTheme(base)
      expect(transitions).toHaveLength(0)
      applyTheme({ ...base, chrome: { glow: '#ef6f6c38' } })
      expect(transitions).toHaveLength(1)
      expect(root.style.getPropertyValue('--salp-shell-glow')).toBe('#ef6f6c38')
      // Scrolling moves the live workbench away from the picture that fades.
      expect(skipped).toBe(0)
      document.body.dispatchEvent(new Event('scroll'))
      document.body.dispatchEvent(new Event('scroll'))
      expect(skipped).toBe(1)
      root.dataset.salpRestoring = ''
      applyTheme(base)
      expect(transitions).toHaveLength(1)
    } finally {
      delete root.dataset.salpRestoring
      Reflect.deleteProperty(document, 'startViewTransition')
    }
  })

  it('colors the salp chain like the logo, and like the glows in themes that leave it out', () => {
    const chain = () => root.style.getPropertyValue('--salp-chain')
    const base = builtinTheme('dark')
    applyTheme(base)
    expect(chain()).toBe('#f79a35')
    // Without a value, the stylesheet derives it from the glow.
    applyTheme(mergeTheme(base, { ...base, chrome: { glow: '#2f97c138' } }))
    expect(chain()).toBe('')
    applyTheme(mergeTheme(base, { ...base, chrome: { salp: '#2f97c1' } }))
    expect(chain()).toBe('#2f97c1')
  })

  it('derives the built-in editor colors from the Salp brand palette', () => {
    const light = builtinTheme('light'),
      dark = builtinTheme('dark')
    expect(light.editor.background).toBe('var(--salp-surface)')
    expect(dark.editor.background).toBe('var(--salp-surface)')
    expect(light.editor.syntax.property).toBe('#c2410c')
    expect(light.editor.syntax.string).toBe('#007f45')
    expect(dark.editor.syntax.property).toBe('#fdba74')
    expect(dark.editor.syntax.string).toBe('#75edae')
    expect(light.editor.selection).toMatch(/^rgb\(/)
    expect(dark.editor.selection).toMatch(/^rgb\(/)
  })

  it('drives native dimmed text from the extension muted text role', () => {
    const base = builtinTheme('light')
    applyTheme({ ...base, ui: { ...base.ui, textMuted: '#123456' } })
    expect(root.style.getPropertyValue('--salp-text-muted')).toBe('#123456')
    expect(root.style.getPropertyValue('--salp-text-dimmed')).toBe('#123456')
  })

  it('exposes the editor selection to canvas consumers as a literal color', () => {
    const base = builtinTheme('dark')
    applyTheme({ ...base, editor: { ...base.editor, selection: '#123456' } })
    expect(root.style.getPropertyValue('--salp-editor-selection')).toBe('#123456')
  })

  it('applies the theme link color only when a theme sets one', () => {
    const base = builtinTheme('dark')
    applyTheme({ ...base, editor: { ...base.editor, link: '#38bdf8' } })
    expect(root.style.getPropertyValue('--salp-editor-link')).toBe('#38bdf8')
    applyTheme(base)
    expect(root.style.getPropertyValue('--salp-editor-link')).toBe('')
  })

  it('applies theme bracket pair colors to the editor variables', () => {
    const base = builtinTheme('dark')
    expect(base.editor.brackets).toBeUndefined()
    applyTheme({
      ...base,
      editor: { ...base.editor, brackets: ['#111111', '#222222', '#333333'] }
    })
    expect(root.style.getPropertyValue('--salp-editor-bracket-1')).toBe('#111111')
    expect(root.style.getPropertyValue('--salp-editor-bracket-3')).toBe('#333333')
    applyTheme(base)
    expect(root.style.getPropertyValue('--salp-editor-bracket-1')).toBe('')
  })

  it('clears extension overrides on return to the mode-specific CSS defaults', () => {
    const base = builtinTheme('dark')
    applyTheme({
      ...base,
      ui: { ...base.ui, background: '#123456', primary: { 500: '#abcdef', 700: '#aabbcc' } }
    })
    expect(root.style.getPropertyValue('--salp-surface')).toBe('#123456')
    expect(root.style.getPropertyValue('--salp-accent')).toBe('#abcdef')
    applyTheme(base)
    expect(root.style.getPropertyValue('--salp-surface')).toBe('')
    expect(root.style.getPropertyValue('--salp-accent')).toBe('')
    expect(root.style.getPropertyValue('--salp-color-primary-700')).toBe('')
    expect(root.classList.contains('dark')).toBe(true)
  })
})
