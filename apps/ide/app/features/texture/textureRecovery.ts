import { imageBytesToPreviewUrl } from '~/shared/image/imageCodec'
import { mediaKindForPath, mimeForPath } from '~/workbench/editor/mediaKinds'
import {
  isRecoveryPath,
  recoveryTabInput,
  type EditorTabRecovery,
  type EditorTabRecoveryContext
} from '~/workbench/editor/editorTabRecovery'
import { createTextureTab, type IdeTextureTabInput } from './textureContracts'

async function createRecoveredTexture(
  input: Omit<IdeTextureTabInput, 'objectUrl' | 'mime'>,
  bytes: Uint8Array,
  context: EditorTabRecoveryContext
) {
  if (!context.isCurrent()) return null
  const objectUrl = await imageBytesToPreviewUrl(input.path, bytes)
  if (!context.isCurrent()) {
    URL.revokeObjectURL(objectUrl)
    return null
  }
  return createTextureTab({ ...input, objectUrl, mime: mimeForPath(input.path) })
}

/** Texture recreates its own URL, association and lifecycle from portable data. */
export const textureRecovery: EditorTabRecovery = {
  serializeTab: tab => (tab.kind === 'image' ? { textureSetPath: tab.textureSetPath ?? null } : {}),
  async restoreTab(stored, context) {
    const input = recoveryTabInput(stored)
    if (!input || mediaKindForPath(input.path) !== 'image') return null
    const bytes = await context.readBytes(input.path)
    if (!bytes) return null
    return createRecoveredTexture(
      {
        ...input,
        textureSetPath: isRecoveryPath(stored.textureSetPath) ? stored.textureSetPath : null
      },
      bytes,
      context
    )
  },
  openDraft(draft, context) {
    if (draft.kind !== 'binary' || mediaKindForPath(draft.path) !== 'image') return null
    return createRecoveredTexture(
      { path: draft.path, textureSetPath: null, preview: false },
      new Uint8Array(draft.bytes),
      context
    )
  }
}
