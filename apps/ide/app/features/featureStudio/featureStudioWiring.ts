import type { ThumbnailContext, ThumbnailDrawers } from '~/workbench/preview/featureThumbnails'
import { captureProjectOperation } from '~/project/projectOperation'
import { projectMetadataIo } from '~/project/projectMetadata'
import { createFeaturePinStore, FEATURE_PINS_FILE, type PinChange } from './featurePins'
import type { NotificationSink } from '~/shell/notifications/notifications'
import { createFeatureDuplicate } from './featureDuplicate'
import { createFeatureStudioTab } from './featureStudioTab'
import { useFeatureStudio, type FeatureStudioOptions } from './useFeatureStudio'

/**
 * Create Feature in the workbench: the studio over its planner, the tab
 * request, where its files open, Explorer Duplicate and the agent's planner.
 * The page only composes it.
 */
export function useFeatureStudioWiring(
  options: FeatureStudioOptions & {
    /** The classified file type of a project path. */
    fileType(path: string): string | null
    openExplorerFile: (path: string) => Promise<void> | void
    toast: NotificationSink
    openExplorerFileFromEditor(payload: {
      path: string
      preview?: boolean
      targetGroupId?: string
      beside?: { groupId: string; side: 'before' | 'after' }
    }): Promise<unknown> | unknown
    /** Brings the editors to the front, in place of the Library or a mobile panel. */
    showEditor(): void
    /** Files were created; the explorer lists them. */
    created(): void
    /** The layered preview context and drawers the live draft preview uses. */
    preview?: { context(): ThumbnailContext | null; drawers: ThumbnailDrawers }
    /** The project index revision; project base lists are valid for one. */
    indexRevision?(): string | number
  }
) {
  const { documents } = options
  const studio = useFeatureStudio(options)
  /**
   * Requests to show a kind, for the tab. One made before the tab listens
   * waits for it, so "Create Entity…" works while the tab is still opening.
   */
  const listeners = new Set<(request: { kind: string | null }) => void>()
  let pending: { kind: string | null } | null = null
  function onOpen(listener: (request: { kind: string | null }) => void) {
    listeners.add(listener)
    if (pending) {
      const request = pending
      pending = null
      listener(request)
    }
    return () => {
      listeners.delete(listener)
    }
  }

  /** Show the Create Feature tab, on `kind` when given. */
  function open(request: { kind: string | null } = { kind: null }) {
    if (listeners.size) for (const listener of [...listeners]) listener(request)
    else pending = request
    options.showEditor()
    documents.openEditorTab(createFeatureStudioTab())
  }

  /**
   * Show a file of a feature beside the Create Feature tab: in the next group
   * when there is one, else in a new group, so the tab stays in view.
   */
  function openFile(path: string) {
    const groups = documents.groups()
    const index = groups.findIndex(group =>
      group.tabIds.some(
        id => documents.tabs().find(tab => tab.id === id)?.kind === 'create-feature'
      )
    )
    const next = index >= 0 ? groups[index + 1] : undefined
    return options.openExplorerFileFromEditor({
      path,
      preview: true,
      ...(next
        ? { targetGroupId: next.id }
        : index >= 0
          ? { beside: { groupId: groups[index]!.id, side: 'after' as const } }
          : {})
    })
  }

  /** The pins store of the current project activation: one write queue per activation. */
  let pinScope: {
    project: NonNullable<ReturnType<typeof options.workspace.projectNow>>
    controller: typeof documents.controller
    operation: NonNullable<ReturnType<typeof captureProjectOperation>>
    store: ReturnType<typeof createFeaturePinStore>
  } | null = null
  /**
   * The pins of the project `projectId` names, in its `salp/` folder. A
   * request for a project that is no longer open is refused, so pins never
   * cross projects.
   */
  function pinStore(projectId: string) {
    const opened = options.workspace.projectNow()
    if (opened?.id !== projectId)
      throw new Error('The project changed. Its pinned features were not touched.')
    const controller = documents.controller
    if (
      pinScope?.project === opened &&
      pinScope.controller === controller &&
      pinScope.operation.isCurrent()
    )
      return pinScope.store
    const operation = captureProjectOperation(options.workspace.projectNow, documents)
    if (!operation) throw new Error('The project is not ready for pinned features yet.')
    const io = projectMetadataIo(
      operation,
      FEATURE_PINS_FILE,
      'pinned-features',
      options.publisher.refreshGitStatus
    )
    pinScope = { project: opened, controller, operation, store: createFeaturePinStore(io) }
    return pinScope.store
  }
  const pins = {
    read: async (projectId: string) => pinStore(projectId).read(),
    update: async (projectId: string, change: PinChange) => pinStore(projectId).update(change),
    /** Changes when the project's storage is activated again: a refused read is retried. */
    activation: () => documents.activationRevision()
  }

  const duplicate = createFeatureDuplicate({
    project: options.workspace.project,
    capture: () => captureProjectOperation(options.workspace.projectNow, documents),
    fileType: options.fileType,
    planner: studio.planner,
    duplicate: studio.duplicate,
    openFile: options.openExplorerFile,
    toast: options.toast,
    created: options.created
  })

  return {
    planner: studio.planner,
    open,
    duplicate,
    /** What the Create Feature tab's session reads. */
    pane: {
      onOpen,
      openFile,
      get creating() {
        return studio.creating()
      },
      studio,
      created: options.created,
      preview: options.preview,
      indexRevision: options.indexRevision ?? (() => 0),
      listFiles: options.listFiles,
      fileType: options.fileType,
      project: options.workspace.projectNow,
      packRoots: options.packRoots,
      pins
    }
  }
}
