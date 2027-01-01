import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import type { ImageEditContext } from '~/workbench/preview/previewContext'
import type { FooterHintApi } from '~/workbench/editorPanels/footerHints'
import type { IdeLanguageClient } from '~/language/client/ideLanguageClient'
import type { TextureSetupPayload } from './textureContracts'
import type { TextureActionState } from './textureActions'

/** What the IDE hands a Texture Studio pane. */
export type ImageEditPanelProps = {
  path: string
  /** Without a context the texture is shown read-only. */
  context: ImageEditContext | null
  /** Stable host-owned state for this texture tab/session. */
  viewState?: Record<string, unknown> | null
  footerHints?: FooterHintApi | null
  /** Catalog schemas for the texture-set document come from the project language service. */
  lspConnection?: LanguageServerConnection | null
  lspClient?: IdeLanguageClient | null
}

export type ImageEditPanelCallbacks = {
  onTextureSetup?(payload: TextureSetupPayload): void
  onOpenPath?(path: string): void
  onStateChange?(state: TextureActionState): void
}
