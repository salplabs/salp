import { createSignal, type Accessor, type Setter } from '@solidjs/signals'
import { classifyBedrockFile } from '@salplabs/ide-runtime/browser'
import { normalizeAssetPath } from '~/workbench/editor/documentIdentity'

type Classification = {
  id?: string | null
  source?: string
  pending?: Promise<string | null>
  /** Set once a row reads this path, so that the row follows the answer. */
  read?: Accessor<number>
  setRead?: Setter<number>
}

let files = new Map<string, Classification>()
const failed = new Set<Classification>()

function entryFor(key: string): Classification {
  let entry = files.get(key)
  if (!entry) files.set(key, (entry = {}))
  return entry
}

const wake = (entry: Classification) => entry.setRead?.(previous => previous + 1)

export async function resolveBedrockFileType(path: string, source = ''): Promise<string | null> {
  const projectFiles = files
  const key = normalizeAssetPath(path)
  const entry = entryFor(key)
  if (entry.id !== undefined && (!source || entry.source === source)) return entry.id
  if (entry.pending) {
    const result = await entry.pending
    if (projectFiles !== files) return null
    return source && entry.source !== source ? resolveBedrockFileType(path, source) : result
  }
  entry.pending = classifyBedrockFile(path, source)
    .then(id => {
      if (projectFiles !== files) return null
      const changed = (entry.id ?? null) !== id
      entry.id = id
      entry.source = source
      if (changed) wake(entry)
      // Retry after a successful answer. Retrying on failure could loop forever.
      for (const other of failed) if (other !== entry) wake(other)
      failed.clear()
      return id
    })
    .catch(error => {
      console.warn('Bedrock file classification failed', path, error)
      if (projectFiles === files && entry.read) failed.add(entry)
      return null
    })
    .finally(() => {
      entry.pending = undefined
      if (!entry.read && entry.id === undefined) projectFiles.delete(key)
    })
  return entry.pending
}

/** The type if already classified. Never starts a request. */
export function knownBedrockFileType(path: string): string | null | undefined {
  return files.get(normalizeAssetPath(path))?.id
}

/** Start a lookup and update just the rows that read this path. */
export function bedrockFileType(path: string): string | null {
  const entry = entryFor(normalizeAssetPath(path))
  if (entry.id === undefined && !entry.pending) void resolveBedrockFileType(path)
  if (!entry.read) {
    const [read, setRead] = createSignal(0)
    entry.read = read
    entry.setRead = setRead
  }
  void entry.read()
  return entry.id ?? null
}

export function clearBedrockFileTypeCache() {
  for (const entry of files.values()) wake(entry)
  files.clear()
  files = new Map()
  failed.clear()
}
