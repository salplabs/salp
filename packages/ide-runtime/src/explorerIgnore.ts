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

const ignoredFileSet = new Set<string>(EXPLORER_IGNORED_FILE_NAMES)

/** Explorer lists every directory, including those outside project discovery. */
export function shouldShowExplorerEntry(entry: {
  name: string
  kind: 'directory' | 'file'
}): boolean {
  return (
    entry.kind === 'directory' || (!entry.name.startsWith('._') && !ignoredFileSet.has(entry.name))
  )
}
