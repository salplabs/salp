import type { DocumentResource } from '../../../app/workbench/resources/editorResources'
import type { PaneStatus } from '~/workbench/editor/editorPane'
import { missingFileError } from '~/workbench/resources/resourceAccess'

/**
 * What to show instead of a visual editor while its file is not there, or null once it is. A file
 * that is still being read has no text either, and must not look like an empty one.
 */
export function waitForText(source: DocumentResource, key: string): PaneStatus | null {
  const { revision, loading, missing, error: readError, sourceError } = source.read()
  // An empty file is not valid JSON, but it has been read.
  if (!missing && (sourceError || revision > 0 || source.document.text.length)) return null
  if (loading) return { type: 'loading', key, message: 'Loading editor…' }
  const error = readError ?? missingFileError(source, missing)
  if (!error) return null
  // The tab keeps its document, so opening it again would only show the same failure.
  const retry = () => void source.revert().catch(() => {})
  return { type: 'error', key, message: error, retry }
}
