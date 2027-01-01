import { imageBytesToPreviewUrl } from '~/shared/image/imageCodec'
import { mediaKindForPath, mimeForPath } from '~/workbench/editor/mediaKinds'
import {
  isRecoveryPath,
  recoveryTabInput,
  restoreWithBytes,
  type EditorTabRecovery,
  type EditorTabRecoveryContext
} from '~/workbench/editor/editorTabRecovery'
import { createTextureTab, type IdeTextureTab, type IdeTextureTabInput } from './textureContracts'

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
export const textureRecovery: EditorTabRecovery<IdeTextureTab> = {
  serializeTab: tab => ({ textureSetPath: tab.textureSetPath ?? null }),
  async restoreTab(stored, context) {
    const input = recoveryTabInput(stored)
    if (!input || mediaKindForPath(input.path) !== 'image') return null
    const empty = createTextureTab({
      ...input,
      textureSetPath: isRecoveryPath(stored.textureSetPath) ? stored.textureSetPath : null,
      objectUrl: '',
      mime: mimeForPath(input.path)
    })
    return restoreWithBytes(empty, context, async (tab, bytes) => {
      tab.objectUrl = await imageBytesToPreviewUrl(tab.path, bytes)
    })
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
