import type { WorkspaceController } from '@salplabs/ide-core/workspace'
import type { ImageEditContext } from '~/shared/preview/previewContext'
import type { ToolId } from '@salplabs/editor-texture/sprite'
import type { TgaViewMode } from '@salplabs/editor-texture'
import {
  createTabId,
  titleFromPath,
  type IdeTabBase,
  type EditorTabLifecycle
} from '~/workbench/editor/ideTabs'
import {
  documentPathSuffix,
  normalizeDocumentPath,
  sameDocumentPath
} from '~/workbench/editor/documentIdentity'

export interface IdeTextureTab extends IdeTabBase {
  kind: 'image'
  path: string
  objectUrl: string
  mime: string
  textureSetPath?: string
}

export type IdeTextureTabInput = {
  id?: string
  path: string
  objectUrl: string
  mime: string
  textureSetPath?: string | null
  title?: string
  preview?: boolean
}

const textureTabLifecycle: EditorTabLifecycle = {
  editable: true,
  sourcePaths: tab =>
    tab.kind === 'image' ? [tab.path, ...(tab.textureSetPath ? [tab.textureSetPath] : [])] : [],
  identity: tab => {
    if (tab.kind !== 'image') throw new Error('Texture lifecycle received another tab kind.')
    return `image:${normalizeDocumentPath(tab.path)}:${tab.mime}:${normalizeDocumentPath(tab.textureSetPath ?? '')}`
  },
  remapPath: (tab, from, to) => {
    if (tab.kind !== 'image' || !tab.textureSetPath) return
    const suffix = documentPathSuffix(tab.textureSetPath, from)
    if (suffix !== null) tab.textureSetPath = `${to}${suffix}`
  },
  release: (tab, remaining) => {
    if (tab.kind !== 'image' || !tab.objectUrl.startsWith('blob:')) return
    if (!remaining.some(other => other.kind === 'image' && other.objectUrl === tab.objectUrl)) {
      URL.revokeObjectURL(tab.objectUrl)
    }
  },
  updatePreview: (tab, path, objectUrl) => {
    if (tab.kind !== 'image' || !sameDocumentPath(tab.path, path)) return false
    if (tab.objectUrl !== objectUrl && tab.objectUrl.startsWith('blob:'))
      URL.revokeObjectURL(tab.objectUrl)
    tab.objectUrl = objectUrl
    return true
  }
}

export function createTextureTab(input: IdeTextureTabInput): IdeTextureTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'image',
    presentation: { icon: 'i-lucide-image', primary: true },
    lifecycle: textureTabLifecycle,
    path: input.path,
    objectUrl: input.objectUrl,
    mime: input.mime,
    textureSetPath: input.textureSetPath ?? undefined,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}

/** Association changes invalidate the session; reopening keeps the current preview URL. */
export function reuseTextureTab(tab: IdeTextureTab, input: IdeTextureTabInput): void {
  if (input.textureSetPath !== undefined) tab.textureSetPath = input.textureSetPath ?? undefined
}

export type TextureEditorCapabilities = {
  setTool?: (tool: ToolId) => void
  openAdjustmentDialog?: (kind: 'hue' | 'saturation' | 'brightness' | 'contrast') => void
  openResizeCanvasDialog?: () => void
  flip?: (axis: 'horizontal' | 'vertical') => void
  rotate?: (turns: 1 | 2 | 3) => void
  copySelection?: () => boolean | Promise<boolean> | undefined
  cutSelection?: () => boolean | Promise<boolean> | undefined
  pasteClipboard?: () => boolean | Promise<boolean> | undefined
  deleteSelection?: () => void
  selectAll?: () => void
  deselect?: () => void
  invertSelection?: () => void
  toggleGrid?: () => void
  toggleTilePreview?: () => void
  /** Show one layer of a Bedrock colorable TGA: `all`, `normal` or `colorable`. */
  setTgaView?: (mode: TgaViewMode) => void
  swapColors?: () => void
}

declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    image: IdeTextureTab
  }
}

declare module '~/workbench/editor/editorRegistry' {
  interface ContributedEditorCapabilities {
    texture?: TextureEditorCapabilities
  }
}

declare module '@salplabs/ide-core' {
  interface ContributedFileOpenOptions {
    textureSetPath?: string | null
  }
}

export type TextureSetupPayload = {
  kind: 'animation' | 'texture-set'
  width: number
  height: number
}
type TextureSetupRequest = TextureSetupPayload & { path: string }
export type TextureHostActions = {
  updatePreview(payload: { path: string; objectUrl: string }): void
  requestSetup(payload: TextureSetupRequest): void
}
export type TextureEditorContext = ImageEditContext & { actions?: TextureHostActions }

/** Callbacks retain the project that created this context, including after pane awaits. */
export function createTextureHostContext(
  context: ImageEditContext,
  actions: TextureHostActions,
  owner: {
    project(): unknown
    controller(): Pick<WorkspaceController, 'sources'>
  }
): TextureEditorContext {
  const project = owner.project()
  const controller = owner.controller()
  const sources = controller.sources
  const isCurrent = () =>
    owner.project() === project &&
    owner.controller() === controller &&
    controller.sources === sources &&
    sources.active
  return {
    ...context,
    actions: {
      updatePreview: payload => {
        if (isCurrent()) actions.updatePreview(payload)
        else URL.revokeObjectURL(payload.objectUrl)
      },
      requestSetup: payload => {
        if (isCurrent()) actions.requestSetup(payload)
      }
    }
  }
}
