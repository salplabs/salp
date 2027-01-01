import { isVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import type { IdeTab } from '../editor/ideTabs'
import type { DocumentResource } from './editorResourceTypes'

const previews = new Map<string, number>()

export function isReadonlyResourcePath(path: string): boolean {
  path = path.replaceAll('\\', '/').replace(/^\.\//, '')
  return isVanillaResourcePath(path) || previews.has(path)
}

/** Whether a tab only shows its file. */
export const isReadonlyTab = (tab: Pick<IdeTab, 'path' | 'readonly'>): boolean =>
  tab.readonly === true || isReadonlyResourcePath(tab.path)

export function retainReadonlyResourcePath(path: string): () => void {
  path = path.replaceAll('\\', '/').replace(/^\.\//, '')
  previews.set(path, (previews.get(path) ?? 0) + 1)
  let active = true
  return () => {
    if (!active) return
    active = false
    const count = (previews.get(path) ?? 1) - 1
    if (count) previews.set(path, count)
    else previews.delete(path)
  }
}

/** What an editor shows that cannot work without the file. Others start it with their first edit. */
export function missingFileError(
  document: Pick<DocumentResource, 'missing' | 'path'> | null | undefined,
  missing = document?.missing.value
): string | null {
  return missing ? `${document?.path} does not exist.` : null
}
