import type { ContributedFileOpenOptions } from '@salplabs/ide-core'
import type { ModelFocusPart } from '../modelContracts'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import type { LinkedFiles } from '~/workbench/editor/linkedFiles'
import type { EditorPanelLayoutState } from '~/workbench/panels/editorPanels'
import type { FooterHintApi } from '~/workbench/panels/footerHints'
import type { PreviewResource } from '~/workbench/resources/editorResources'
import type { ViewerHandle } from './useModelPreviewPanel'
import type {
  ModelCameraView,
  ModelEditTool,
  ModelViewportSettings
} from './useModelSelectionState'

export type ModelEditPanelInput = {
  readonly?: boolean
  path: string
  seedIdentifier?: string | null
  context?: ModelPreviewContext | null
  /** The project files the studio edits beside the open one, saved with the tab. */
  files?: LinkedFiles | null
  previewResource: PreviewResource<ViewerHandle>
  animationPath?: string | null
  initialTool?: 'animate' | null
  /** Incremented when Edit Animation is requested so the panel opens again. */
  animateLaunchId?: number
  /** The part another studio asked to see. */
  focusPart?: ModelFocusPart | null
  footerHints?: FooterHintApi | null
}
export type ModelEditPanelProps = Omit<
  ModelEditPanelInput,
  'seedIdentifier' | 'context' | 'animationPath' | 'initialTool' | 'animateLaunchId' | 'footerHints'
> &
  Required<
    Pick<
      ModelEditPanelInput,
      | 'seedIdentifier'
      | 'context'
      | 'animationPath'
      | 'initialTool'
      | 'animateLaunchId'
      | 'footerHints'
    >
  >

export type ModelEditPanelState = {
  tool: ModelEditTool
  panel: 'none' | 'texture' | 'animate'
  outlinerCollapsed: boolean
  panels: EditorPanelLayoutState
  snap: boolean
  hasSelection: boolean
  canAddToBone: boolean
  selectionKind: 'cube' | 'bone' | 'locator' | null
  selectionCount: number
  canPaste: boolean
  texturePath: string | null
  cameraView: ModelCameraView
  viewport: ModelViewportSettings
  animate: {
    animationIds: string[]
    selectedAnimation: string | null
    playingIds?: string[]
    playing: boolean
    time: number
    length: number
  } | null
}

export type ModelEditPanelEmits = {
  error: [message: string]
  'open-with': [openerId: string, path: string, options?: ContributedFileOpenOptions]
  /** Open a file in the editor the user picked for its kind. */
  'open-path': [path: string]
  'state-change': [state: ModelEditPanelState]
}
