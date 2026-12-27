import { describe, expect, it } from 'vite-plus/test'
import { createThemeScope, nativeThemeValue, themeRoleReferences, themeVariables } from './theme'

describe('native theme ownership', () => {
  it('inherits semantic defaults without creating self-referential overrides', () => {
    expect(themeVariables({ mode: 'light', colors: themeRoleReferences() })).toEqual({
      '--salp-text-dimmed': 'var(--salp-text-muted)'
    })
    expect(
      themeVariables({ mode: 'dark', palettes: { primary: { 400: '#123456', 500: '#654321' } } })
    ).toEqual({
      '--salp-color-primary-400': '#123456',
      '--salp-color-primary-500': '#654321'
    })
    expect(
      themeVariables({ mode: 'dark', colors: { primary: { 400: '#123456', 500: '#654321' } } })[
        '--salp-accent'
      ]
    ).toBe('#654321')
  })

  it('clears stale semantic and palette overrides when changing extension themes', () => {
    const themeDocument = document.implementation.createHTMLDocument()
    const root = themeDocument.documentElement
    const scope = createThemeScope(themeDocument)
    scope.apply({
      mode: 'dark',
      colors: {
        background: '#123456',
        textMuted: '#334455',
        primary: { 500: '#ff0000', 700: '#bb0000' }
      }
    })
    expect(root.style.getPropertyValue('--salp-surface')).toBe('#123456')
    expect(root.style.getPropertyValue('--salp-text-dimmed')).toBe('#334455')
    scope.apply({ mode: 'light', colors: themeRoleReferences() })
    expect(root.style.getPropertyValue('--salp-surface')).toBe('')
    expect(root.style.getPropertyValue('--salp-text-dimmed')).toBe('var(--salp-text-muted)')
    expect(root.style.getPropertyValue('--salp-color-primary-700')).toBe('')
    expect(root.classList.contains('light')).toBe(true)
    expect(root.style.colorScheme).toBe('light')
    scope.dispose()
  })

  it('restores the application appearance after a nested gallery preview', () => {
    const themeDocument = document.implementation.createHTMLDocument()
    const root = themeDocument.documentElement
    root.style.setProperty('--salp-accent', '#123123', 'important')
    const app = createThemeScope(themeDocument)
    app.apply({
      mode: 'dark',
      colors: { background: '#123456', primary: '#654321' },
      variables: { '--salp-editor-selection': '#abcdef' }
    })
    root.style.setProperty('--unrelated-owner', 'retained')
    const preview = createThemeScope(themeDocument)
    preview.apply({
      mode: 'light',
      palettes: { primary: { 500: '#ff0000' }, neutral: { 900: '#222222' } }
    })
    expect(root.style.getPropertyValue('--salp-surface')).toBe('')
    expect(root.style.getPropertyValue('--salp-color-primary-500')).toBe('#ff0000')
    preview.dispose()
    preview.dispose()
    expect(root.style.getPropertyValue('--salp-surface')).toBe('#123456')
    expect(root.style.getPropertyValue('--salp-accent')).toBe('#654321')
    expect(root.style.getPropertyPriority('--salp-accent')).toBe('')
    expect(root.style.getPropertyValue('--salp-editor-selection')).toBe('#abcdef')
    expect(root.style.getPropertyValue('--unrelated-owner')).toBe('retained')
    expect(root.classList.contains('dark')).toBe(true)
    expect(root.style.colorScheme).toBe('dark')
    app.dispose()
    expect(root.style.getPropertyValue('--salp-accent')).toBe('#123123')
    expect(root.style.getPropertyPriority('--salp-accent')).toBe('important')
  })

  it('retains covered application updates and never revives a disposed owner', () => {
    const themeDocument = document.implementation.createHTMLDocument()
    const root = themeDocument.documentElement
    root.style.setProperty('--salp-surface', '#010101')
    const app = createThemeScope(themeDocument)
    app.apply({ mode: 'dark', colors: { background: '#123456' } })
    const preview = createThemeScope(themeDocument)
    preview.apply({ mode: 'light', palettes: { primary: { 500: '#ff0000' } } })
    app.apply({ mode: 'dark', colors: { background: '#334455' } })
    expect(root.style.getPropertyValue('--salp-surface')).toBe('')
    expect(root.classList.contains('light')).toBe(true)
    preview.dispose()
    expect(root.style.getPropertyValue('--salp-surface')).toBe('#334455')
    const secondPreview = createThemeScope(themeDocument)
    secondPreview.apply({ mode: 'light' })
    app.dispose()
    expect(root.classList.contains('light')).toBe(true)
    secondPreview.dispose()
    expect(root.style.getPropertyValue('--salp-surface')).toBe('#010101')
    expect(root.classList.contains('dark')).toBe(false)
  })

  it('admits old persisted color expressions through native tokens without writing aliases', () => {
    expect(
      nativeThemeValue('color-mix(in srgb, var(--ui-bg) 90%, var(--ui-color-primary-500))')
    ).toBe('color-mix(in srgb, var(--salp-surface) 90%, var(--salp-color-primary-500))')
    const variables = themeVariables({
      mode: 'light',
      colors: { background: 'var(--ui-bg-muted)', error: '#f00' }
    })
    expect(variables['--salp-surface']).toBe('var(--salp-surface-muted)')
    expect(Object.keys(variables).some(name => name.startsWith('--ui-'))).toBe(false)
  })
})

it('keeps the inherited primary shade available to a mixed accent', () => {
  const variables = themeVariables({
    mode: 'dark',
    colors: { primary: 'color-mix(in srgb, var(--ui-color-primary-500) 90%, white)' }
  })
  expect(variables['--salp-accent']).toBe(
    'color-mix(in srgb, var(--salp-color-primary-500) 90%, white)'
  )
  expect(variables['--salp-color-primary-500']).toBeUndefined()
})
