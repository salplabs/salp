import {
  animationEditorDataPath,
  restoreAnimationEditorData,
  type AnimationDocument
} from '@salplabs/editor-model'
import { isNotFound } from '~/utils/notFound'

export async function readAnimationEditorData(
  document: AnimationDocument,
  path: string,
  read: (path: string) => Promise<string | undefined>
): Promise<AnimationDocument> {
  let source: string | undefined
  try {
    source = await read(animationEditorDataPath(path))
  } catch (cause) {
    if (isNotFound(cause)) return document
    throw cause
  }
  // Model sessions retain an empty sidecar for metadata that does not exist yet.
  return source ? restoreAnimationEditorData(document, source) : document
}
