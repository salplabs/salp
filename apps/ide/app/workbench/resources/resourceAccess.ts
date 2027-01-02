import { isVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { DocumentResource } from './editorResourceTypes'

export function isReadonlyResourcePath(path: string): boolean {
  return isVanillaResourcePath(normalizeDocumentPath(path))
}

/** Whether a tab only shows its file. */
export const isReadonlyTab = (tab: Pick<EditorTab, 'path' | 'readonly'>): boolean =>
  tab.readonly === true || isReadonlyResourcePath(tab.path)

/** What an editor shows that cannot work without the file. Others start it with their first edit. */
export function missingFileError(
  document: Pick<DocumentResource, 'missing' | 'path'> | null | undefined,
  missing = document?.missing.value
): string | null {
  return missing ? `${document?.path} does not exist.` : null
}
