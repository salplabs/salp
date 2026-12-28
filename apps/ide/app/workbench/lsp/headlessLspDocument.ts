import { changesTo, EditorDocument } from '@salpland/code-editor/document'
import type { IdeLanguageClient } from './ideLanguageClient'

/** A text that the server knows although no text editor shows it. */
export interface HeadlessLspDocument {
  readonly client: IdeLanguageClient
  readonly uri: string
  readonly document: EditorDocument
  /** The document belongs to the file, so it already changes with every edit. */
  readonly isShared: boolean
  release(): void
}

/**
 * Opens a file or a scratch text for the schema questions of a visual editor, or brings it up to
 * date. The document of an open file is used as it is, like text editors do.
 */
export function syncHeadlessLspDocument(
  previous: HeadlessLspDocument | null,
  client: IdeLanguageClient | null | undefined,
  uri: string | null | undefined,
  filePath: string,
  source: string
): HeadlessLspDocument | null {
  const { project } = client ?? {}
  const shared =
    project && uri === project.toFileUri(filePath) ? project.documentOf(filePath) : undefined
  const isKnown =
    previous &&
    previous.client === client &&
    previous.uri === uri &&
    (shared ? previous.document === shared : !previous.isShared)
  if (isKnown) {
    if (!previous.isShared)
      previous.document.apply(changesTo(previous.document.text, normalize(source)))
    client!.documents.flush()
    return previous
  }
  previous?.release()
  if (!client || !uri) return null
  const languageId = client.languageIdForPath(filePath)
  const document = shared ?? new EditorDocument(normalize(source))
  const release = client.open(uri, languageId, document)
  return { client, uri, document, isShared: !!shared, release }
}

const normalize = (source: string) => source.replace(/\r\n?/g, '\n')
