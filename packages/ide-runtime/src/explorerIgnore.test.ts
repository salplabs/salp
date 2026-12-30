import { expect, it } from 'vite-plus/test'
import { EXPLORER_IGNORED_FILE_NAMES, shouldShowExplorerEntry } from './explorerIgnore'

it('filters OS metadata only when the entry is a file', () => {
  for (const name of [...EXPLORER_IGNORED_FILE_NAMES, '._ResourceFork']) {
    expect(shouldShowExplorerEntry({ name, kind: 'file' })).toBe(false)
    expect(shouldShowExplorerEntry({ name, kind: 'directory' })).toBe(true)
  }
  for (const name of ['config.json', '.gitignore', 'target', 'salp']) {
    expect(shouldShowExplorerEntry({ name, kind: 'file' })).toBe(true)
  }
})
