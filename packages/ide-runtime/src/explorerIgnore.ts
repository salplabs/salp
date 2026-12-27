/** Directory names hidden from the IDE file explorer (aligned with build discovery). */
export const EXPLORER_IGNORED_DIR_NAMES = ['.git', 'node_modules', 'salp', 'target'] as const

/** OS metadata files hidden from the IDE file explorer. */
export const EXPLORER_IGNORED_FILE_NAMES = [
  '.DS_Store',
  '.AppleDouble',
  '.LSOverride',
  '__MACOSX',
  'Thumbs.db',
  'ehthumbs.db',
  'Desktop.ini'
] as const

const ignoredDirSet = new Set<string>(EXPLORER_IGNORED_DIR_NAMES)
const ignoredFileSet = new Set<string>(EXPLORER_IGNORED_FILE_NAMES)

/** Whether a single path segment should appear in the explorer tree. */
export function shouldShowExplorerEntry(name: string): boolean {
  if (name.startsWith('._')) {
    return false
  }
  if (ignoredDirSet.has(name) || ignoredFileSet.has(name)) {
    return false
  }
  return true
}
