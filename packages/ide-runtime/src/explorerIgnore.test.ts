import { describe, expect, it } from 'vite-plus/test'
import { shouldShowExplorerEntry } from './explorerIgnore'

describe('shouldShowExplorerEntry', () => {
  it('hides common OS metadata files', () => {
    expect(shouldShowExplorerEntry('.DS_Store')).toBe(false)
    expect(shouldShowExplorerEntry('Thumbs.db')).toBe(false)
    expect(shouldShowExplorerEntry('Desktop.ini')).toBe(false)
    expect(shouldShowExplorerEntry('._ResourceFork')).toBe(false)
  })

  it('hides build and VCS directories', () => {
    expect(shouldShowExplorerEntry('.git')).toBe(false)
    expect(shouldShowExplorerEntry('salp')).toBe(false)
    expect(shouldShowExplorerEntry('target')).toBe(false)
    expect(shouldShowExplorerEntry('node_modules')).toBe(false)
  })

  it('shows normal project files', () => {
    expect(shouldShowExplorerEntry('config.json')).toBe(true)
    expect(shouldShowExplorerEntry('BP')).toBe(true)
    expect(shouldShowExplorerEntry('manifest.json')).toBe(true)
  })
})
