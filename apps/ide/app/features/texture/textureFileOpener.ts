import type { FileOpenerDefinition, FileOpenerHost, FileOpenRequest } from '~/shared/fileOpeners'
import { imageBytesToPreviewUrl } from '~/shared/image/imageCodec'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { mediaKindForPath, mimeForPath } from '~/workbench/editor/mediaKinds'

import { createTextureTab, reuseTextureTab } from './textureContracts'

const IMAGE_PATH = /\.(?:png|jpe?g|tga|webp)$/i

function textureSetPathForTexture(path: string): string {
  return `${normalizeDocumentPath(path).replace(IMAGE_PATH, '')}.texture_set.json`
}

async function findTextureSetForTexture(
  host: FileOpenerHost,
  path: string
): Promise<string | null> {
  const opened = host.project(path)
  if (!opened || !IMAGE_PATH.test(path)) return null
  const setPath = textureSetPathForTexture(path)
  try {
    if (host.documents.getByPath(setPath) || host.documents.getResource(setPath)?.dirty.value)
      return setPath
    return (await opened.fs.exists(setPath)) ? setPath : null
  } catch {
    return null
  }
}

async function openTextureImage(host: FileOpenerHost, request: FileOpenRequest): Promise<void> {
  const opened = host.project(request.path)
  if (!opened) return
  const controller = host.documents.controller
  const sourceOwner = controller.sources
  const isCurrent = () =>
    host.project(request.path) === opened &&
    host.documents.controller === controller &&
    sourceOwner.active &&
    (request.isCurrent?.() ?? true)
  if (!isCurrent()) return
  host.showEditor()
  const { path } = request
  try {
    const textureSetPath =
      request.textureSetPath === undefined
        ? await findTextureSetForTexture(host, path)
        : request.textureSetPath
    if (!isCurrent()) return
    host.placeEditor({
      beside: request.beside,
      split: request.split ?? request.intent === 'explicit'
    })
    const context = host.textureContext()
    const bytes = await sourceOwner.readBytes(
      path,
      async sourcePath =>
        new Uint8Array(
          await (context?.readBytes
            ? context.readBytes(sourcePath)
            : opened.fs.readBytes(sourcePath))
        )
    )
    if (!isCurrent()) return
    sourceOwner.setDocument(path, bytes)
    const objectUrl = await imageBytesToPreviewUrl(path, bytes)
    if (!isCurrent()) {
      URL.revokeObjectURL(objectUrl)
      return
    }
    const input = {
      path,
      objectUrl,
      mime: mimeForPath(path),
      textureSetPath,
      preview: request.preview ?? false
    }
    const result = host.documents.openEditorTab(createTextureTab(input), tab =>
      reuseTextureTab(tab, input)
    )
    if (result.tab.objectUrl !== objectUrl) URL.revokeObjectURL(objectUrl)
  } catch (error) {
    if (isCurrent()) host.fail('Could not open Texture Studio', error)
  }
}

const isImage = ({ path }: { path: string }) => mediaKindForPath(path) === 'image'

export const textureFileOpeners: readonly FileOpenerDefinition[] = [
  {
    id: 'image',
    editorKinds: ['image'],
    actionId: 'explorer.imageEditor',
    label: 'Image Editor',
    icon: 'i-lucide-image',
    supports: isImage,
    opensByDefault: isImage,
    open: (request, host) => openTextureImage(host, request)
  }
]
