import type { DocumentResource } from '../../../app/workbench/resources/editorResources'
import type { NativePane } from '../../editor/nativePane'

/**
 * What to show instead of a visual editor while its file is not there, or null once it is. A file
 * that is still being read has no text either, and must not look like an empty one.
 */
export function waitForText(
  source: DocumentResource<unknown>,
  key: string,
  retry: () => void
): NativePane | null {
  const { revision, loading, error, sourceError } = source.read()
  // An empty file is not valid JSON, but it has been read.
  if (sourceError || revision > 0 || source.document.text.length) return null
  if (loading) return { type: 'loading', key, message: 'Loading editor…' }
  return error ? { type: 'error', key, message: error, retry } : null
}
