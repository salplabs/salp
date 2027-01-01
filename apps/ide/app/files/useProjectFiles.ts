import { createSignal, onCleanup } from '@solidjs/signals'
import { AssetChangeBus, type AssetContent, type AssetKind } from '@salplabs/asset-source'
import { discoverProjectFiles, parseJsonc, type OpenedProject } from '@salplabs/ide-runtime/browser'
import { valueOf } from '@salplabs/json-source/tape'
import { createAssetKindResolver } from '~/shared/preview/assetKinds'
import { createDocumentFrames, draftChange } from '~/shared/preview/documentFrames'
import type {
  CaptureFileChangeNotifications,
  ProjectLifetime,
  ProjectSelection
} from '~/utils/projectOperation'
import type { IdeDocuments } from './useIdeDocuments'
import type { useLanguageService } from '../language/useLanguageService'

export type ProjectFiles = ReturnType<typeof useProjectFiles>

/** The list of project files, and the publisher that tells the IDE about changes to them. */
export function useProjectFiles(options: {
  project: {
    workspace: Pick<ProjectSelection, 'project'>
    documents: IdeDocuments
    lifetime: ProjectLifetime
  }
  languageService: Pick<ReturnType<typeof useLanguageService>, 'captureWorkspaceFileChanges'>
  scheduleWatchBuild(path?: string): void
  refreshGitStatus?(): Promise<unknown>
}) {
  const { workspace, documents, lifetime } = options.project
  const assetChanges = new AssetChangeBus()
  const assetKindForPath = createAssetKindResolver()
  let assetRevision = 0
  const frames = createDocumentFrames(
    path => documents.getResource(path),
    (path, snapshot) => {
      const document = documents.getResource(path)
      assetChanges.emit(
        draftChange(
          path,
          ++assetRevision,
          snapshot,
          assetKindForPath,
          parseJsonc,
          document && 'text' in snapshot && /\.jsonc?$/i.test(path)
            ? async () => valueOf(document.document, snapshot, snapshot.sourceEdit)
            : undefined
        )
      )
    }
  )
  onCleanup(lifetime.onEnd(frames.clear))
  onCleanup(frames.clear)

  const captureFileChangeNotifications: CaptureFileChangeNotifications = operation => {
    const notifyLsp = options.languageService.captureWorkspaceFileChanges()
    const notify: ReturnType<CaptureFileChangeNotifications> = async (
      path,
      source,
      notificationOptions = {}
    ) => {
      if (!operation.isCurrent()) return
      if (notificationOptions.emitAssetChange !== false) operation.sources.invalidate(path)
      const draft =
        notificationOptions.overlay &&
        source != null &&
        notificationOptions.emitAssetChange !== false &&
        typeof requestAnimationFrame === 'function' &&
        frames.queueOverlay(path)
      try {
        await notifyLsp(path, source, notificationOptions.revision)
      } catch (error) {
        if (operation.isCurrent()) throw error
      }
      if (!operation.isCurrent() || notificationOptions.emitAssetChange === false) return
      if (draft) return
      const content = source?.toString()
      const kind = assetKindForPath(path, content)
      emitAssetChange({
        path,
        kind,
        ...(content !== undefined && !(kind === 'texture' && !content) ? { content } : {})
      })
    }
    notify.batch = async (changes, notificationOptions = {}) => {
      if (!operation.isCurrent()) return
      if (notificationOptions.emitAssetChange !== false)
        for (const change of changes) operation.sources.invalidate(change.path)
      try {
        await notifyLsp.batch(changes)
      } catch (error) {
        if (operation.isCurrent()) throw error
      }
      if (!operation.isCurrent() || notificationOptions.emitAssetChange === false) return
      for (const change of changes) {
        const kind = assetKindForPath(change.path, change.source)
        emitAssetChange({
          path: change.path,
          kind,
          ...(change.source != null && !(kind === 'texture' && change.source === '')
            ? { content: change.source }
            : {})
        })
      }
    }
    return notify
  }

  function emitAssetChange(change: { path: string; kind: AssetKind; content?: AssetContent }) {
    assetChanges.emit({ ...change, revision: ++assetRevision })
  }

  let projectIndexVersion = 0
  const [projectIndexRevision, setProjectIndexRevision] = createSignal(0)
  let projectFilesCacheProject: OpenedProject | null = null
  let projectFilesCacheRevision = -1
  let projectFilesCachePromise: Promise<string[]> | null = null

  function markProjectIndexDirty() {
    setProjectIndexRevision(++projectIndexVersion)
    projectFilesCacheProject = null
    projectFilesCacheRevision = -1
    projectFilesCachePromise = null
  }

  function list(opened: OpenedProject): Promise<string[]> {
    if (
      projectFilesCacheProject === opened &&
      projectFilesCacheRevision === projectIndexVersion &&
      projectFilesCachePromise
    ) {
      return projectFilesCachePromise
    }
    projectFilesCacheProject = opened
    projectFilesCacheRevision = projectIndexVersion
    projectFilesCachePromise = discoverProjectFiles(opened).catch(error => {
      if (projectFilesCacheProject === opened) projectFilesCachePromise = null
      throw error
    })
    return projectFilesCachePromise
  }

  const publisher = {
    captureFileChangeNotifications,
    emitAssetChange,
    scheduleWatchBuild: options.scheduleWatchBuild,
    markProjectIndexDirty,
    refreshGitStatus: options.refreshGitStatus
  }

  return {
    publisher,
    assetChanges,
    /** Changes when files were added, moved or removed. */
    revision: projectIndexRevision,
    /** The same number at once, for commands. */
    revisionNow: () => projectIndexVersion,
    /** Lists the files of `opened`, which the host reads only after changes. */
    list,
    /** The files of the project on screen. */
    listShown(): Promise<string[]> | string[] {
      const opened = workspace.project()
      return opened ? list(opened) : []
    },
    /** Shows the unsaved text of `document` in previews with the next frame. */
    previewEdit: frames.edit
  }
}
