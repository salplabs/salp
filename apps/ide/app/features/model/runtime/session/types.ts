import type { Accessor, Setter } from '@solidjs/signals'
import type { AnimationDocument, GeometryDocument } from '@salplabs/editor-model'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import type { ModelResource, ModelSelectionSnapshot } from '../../modelEditorResource'
import type { ModelSidePanel } from '../useModelSelectionState'

export type ModelEditSessionProps = {
  path: string
  seedIdentifier?: string | null
  context?: ModelPreviewContext | null
  animationPath?: string | null
}

export type ModelEditSessionOptions = {
  props: ModelEditSessionProps
  document: Accessor<GeometryDocument | null>
  setDocument: Setter<GeometryDocument | null>
  loading: Accessor<boolean>
  setLoading: Setter<boolean>
  connectedAnimationPaths: Accessor<string[]>
  setConnectedAnimationPaths: Setter<string[]>
  modelResource: Accessor<ModelResource | null | undefined>
  /** Shared with useModelResourceCapture so captures see the resolved path. */
  activeGeometryPath: Accessor<string | null>
  setActiveGeometryPath: Setter<string | null>
  selectedAnimation: Accessor<string | null>
  setSelectedAnimation: Setter<string | null>
  animationDocument: Accessor<AnimationDocument | null>
  setAnimationDocument: Setter<AnimationDocument | null>
  activeAnimationPath: Accessor<string | null>
  setActiveAnimationPath: Setter<string | null>
  setAnimationIds: Setter<string[]>
  setAnimateStatus: Setter<string | null>
  texturePath: Accessor<string | null>
  setTexturePath: Setter<string | null>
  texturePaths: Accessor<string[]>
  setTexturePaths: Setter<string[]>
  sidePanel: Accessor<ModelSidePanel>
  captureSelection: () => ModelSelectionSnapshot
  restoreSelection: (selection: ModelSelectionSnapshot) => void
  seedSelectionFromGeometry: (geometryIndex?: number, geometryCount?: number) => void
  clearOutlinerVisibility: () => void
  lockedElements: Accessor<Record<string, boolean>>
  setLockedElements: Setter<Record<string, boolean>>
  stopAnimateTransport: () => void
  syncPreviewGeometry: () => void
  reloadPreview: () => void
  reloadViewerAnimations: (options?: { play?: boolean }) => Promise<void>
  emitState: () => void
  emitError: (message: string) => void
  maybeApplyInitialAnimateMode: () => void
  preloadAnimationData: (acceptedPaths?: readonly string[]) => Promise<void>
  applyPreviewChange: (change: GeometryChange | null) => void
  persistViewState: () => void
  invalidateAnimationRequests: () => void
  getAnimatePlaying: () => boolean
  getActiveGeometryIdentifier: () => string | null | undefined
}
