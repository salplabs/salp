import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import type { PreviewCameraView } from '~/shared/preview/previewContracts'
import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'

export interface IdeModelPreviewTab extends IdeTabBase {
  kind: 'model-preview'
  path: string
  seedIdentifier?: string | null
}

export interface IdeModelEditTab extends IdeTabBase {
  kind: 'model-edit'
  path: string
  seedIdentifier?: string | null
  /** When set, the editor opens in animate mode for this animation file. */
  animationPath?: string | null
  initialTool?: 'animate' | null
  /** Bumped each time Edit Animation is requested so the panel re-opens. */
  animateLaunchId?: number
  /** The clip or controller another studio asked to see; a new object each time. */
  focusPart?: ModelFocusPart | null
}

/** A part of the entity to open Model Studio on. */
export type ModelFocusPart = { kind: 'clip' | 'controller'; id: string }

type IdeModelPreviewTabInput = {
  id?: string
  path: string
  seedIdentifier?: string | null
  title?: string
  preview?: boolean
}

type IdeModelEditTabInput = {
  id?: string
  path: string
  seedIdentifier?: string | null
  animationPath?: string | null
  initialTool?: 'animate' | null
  animateLaunchId?: number
  focusPart?: ModelFocusPart | null
  title?: string
  preview?: boolean
}

export function createModelPreviewTab(input: IdeModelPreviewTabInput): IdeModelPreviewTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'model-preview',
    path: input.path,
    seedIdentifier: input.seedIdentifier ?? null,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}

export function createModelEditTab(input: IdeModelEditTabInput): IdeModelEditTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'model-edit',
    path: input.path,
    seedIdentifier: input.seedIdentifier ?? null,
    animationPath: input.animationPath ?? null,
    initialTool: input.initialTool ?? null,
    animateLaunchId: input.animateLaunchId ?? (input.initialTool === 'animate' ? 1 : 0),
    focusPart: input.focusPart ?? null,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}

/** Reopening preserves the current association unless the request explicitly replaces it. */
export function reuseModelEditTab(tab: IdeModelEditTab, input: IdeModelEditTabInput): void {
  if (input.seedIdentifier !== undefined) tab.seedIdentifier = input.seedIdentifier
  if (input.animationPath !== undefined) tab.animationPath = input.animationPath
  if (input.initialTool !== undefined) tab.initialTool = input.initialTool
  if (input.focusPart) tab.focusPart = { ...input.focusPart }
  if (input.initialTool === 'animate') tab.animateLaunchId = (tab.animateLaunchId ?? 0) + 1
}

export type ModelEditorCapabilities = {
  setTool?: (tool: string) => void
  setSnap?: (enabled: boolean) => void
  focusSelection?: () => void
  frameAll?: () => void
  setCameraView?: (view: PreviewCameraView) => void
  toggleProjection?: () => void
  updateViewport?: (
    patch: Partial<{
      projection: 'perspective' | 'orthographic'
      grid: boolean
      wireframe: boolean
      transformSpace: 'local' | 'world'
      snapStep: number
      rotationSnapStep: number
    }>
  ) => void
  toggleAnimatePlayback?: () => void
  stopAnimatePlayback?: () => void
  addAnimateKeyframe?: () => void
  addBone?: () => void
  addChildBone?: () => void
  addCube?: () => void
  addLocator?: () => void
  duplicateSelection?: () => void
  groupSelection?: () => void
  hideSelection?: () => void
  showAllBones?: () => void
  focusOutlinerFilter?: () => void
  deleteSelection?: () => void
  selectGeometry?: (id: string) => void | Promise<void>
  selectTexture?: (path: string) => void | Promise<void>
}

declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    'model-preview': IdeModelPreviewTab
    'model-edit': IdeModelEditTab
  }
}

declare module '~/workbench/editor/editorRegistry' {
  interface ContributedEditorCapabilities {
    model?: ModelEditorCapabilities
  }
}

declare module '@salplabs/ide-core' {
  interface ContributedFileOpenOptions {
    animationPath?: string | null
    initialTool?: 'animate' | null
    focusPart?: ModelFocusPart | null
  }
}

declare module '~/workbench/resources/editorServices' {
  interface EditorContexts {
    model: ModelPreviewContext
  }
}
