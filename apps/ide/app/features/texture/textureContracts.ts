import type { PreviewInputs } from '~/files/useIdePreviewServices'
import { parseTextureSet } from '@salplabs/ide-runtime/browser'
import {
  createTexturePaletteStore,
  TEXTURE_PALETTE_FILE
} from '~/workbench/creation/texturePalettes'
import type { TextureSetupRequest } from '~/workbench/creation/textureCreation'
import type { ImageEditContext } from '~/workbench/preview/previewContext'
import type { ToolId } from '@salplabs/editor-texture/sprite'
import type { TgaViewMode } from '@salplabs/editor-texture'
import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/tabs/ideTabs'

export interface IdeTextureTab extends IdeTabBase {
  kind: 'image'
  path: string
  textureSetPath?: string
}

type IdeTextureTabInput = {
  id?: string
  path: string
  textureSetPath?: string | null
  title?: string
  preview?: boolean
}

export function createTextureTab(input: IdeTextureTabInput): IdeTextureTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'image',
    path: input.path,
    textureSetPath: input.textureSetPath ?? undefined,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}

/** Another texture set needs a new session. */
export function reuseTextureTab(tab: IdeTextureTab, input: IdeTextureTabInput): void {
  if (input.textureSetPath !== undefined) tab.textureSetPath = input.textureSetPath ?? undefined
}

type TextureEditorCapabilities = {
  setTool?: (tool: ToolId) => void
  openAdjustmentDialog?: (kind: 'hue' | 'saturation' | 'brightness' | 'contrast') => void
  openResizeCanvasDialog?: () => void
  flip?: (axis: 'horizontal' | 'vertical') => void
  rotate?: (turns: 1 | 2 | 3) => void
  deleteSelection?: () => void
  deselect?: () => void
  invertSelection?: () => void
  toggleGrid?: () => void
  toggleTilePreview?: () => void
  /** Show one layer of a Bedrock colorable TGA: `all`, `normal` or `colorable`. */
  setTgaView?: (mode: TgaViewMode) => void
  swapColors?: () => void
}

declare module '~/workbench/tabs/ideTabs' {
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

export type TextureSetupPayload = Omit<TextureSetupRequest, 'path'>
export type TextureHostActions = {
  requestSetup(payload: TextureSetupRequest): void
}
export type TextureEditorContext = ImageEditContext & { actions?: TextureHostActions }

declare module '~/workbench/resources/editorServices' {
  interface EditorContexts {
    texture: TextureEditorContext
  }
}

/** The actions do nothing once `isCurrent` is false, also if the editor waited for something. */
export function createTextureHostContext(
  { shared, project }: PreviewInputs,
  actions: TextureHostActions,
  isCurrent: () => boolean
): TextureEditorContext {
  return {
    ...shared,
    parseTextureSet,
    ...project?.shared,
    ...project?.entities,
    ...project?.blocks,
    ...(project && {
      paletteStore: createTexturePaletteStore(
        project.metadata(TEXTURE_PALETTE_FILE, 'texture-palette')
      )
    }),
    actions: {
      requestSetup: payload => {
        if (isCurrent()) actions.requestSetup(payload)
      }
    }
  }
}
