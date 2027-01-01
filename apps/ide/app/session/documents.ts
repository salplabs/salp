import { createMemo, setContext } from '@solidjs/signals'
import { requestFeatureView } from '@salplabs/ide-runtime/browser/shell'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import type { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import type { useIdePreviewServices } from '~/composables/useIdePreviewServices'
import { useIdeProjectCommands } from '~/composables/useIdeProjectCommands'
import type { useLanguageService } from '~/composables/useLanguageService'
import type { useProjectWorkspace } from '~/composables/useProjectWorkspace'
import { preferenceSnapshot } from '~/utils/idePreferences'
import type { NotificationSink } from '~/utils/notifications'
import { captureProjectOperation, StaleProjectOperation } from '~/utils/projectOperation'
import { FeatureTabProjectKey, useFeatureTabProject } from '~/workbench/editor/featureTabProject'
import { useExplorerFeatureGroups } from '~/workbench/editor/useExplorerFeatureGroups'
import { SavedTabGroupsKey, useSavedTabGroups } from '~/workbench/editor/useSavedTabGroups'
import { projectSavedTabGroupIo } from '~/workbench/editor/projectSavedTabGroups'
import { viewMatchesEditor } from '~/workbench/editor/featureViewMembership'
import { prepareSavedTabView, openTabGroupView } from '~/workbench/editor/savedTabViews'
import { normalizeDocumentPath, sameDocumentPath } from '~/workbench/editor/documentIdentity'
import type { createBuild } from './build'
import type { Project } from './project'

type Workspace = ReturnType<typeof useProjectWorkspace>

export function createFeatureTabs(options: {
  project: Project
  languageService: ReturnType<typeof useLanguageService>
  previewServices: ReturnType<typeof useIdePreviewServices>
  build: ReturnType<typeof createBuild>['build']
  projectCommands: ReturnType<typeof useIdeProjectCommands>
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
  showEditor(): void
  toast: NotificationSink
}) {
  const { workspace, documents } = options.project
  const { languageService, previewServices, build, projectCommands, fileOpeners, toast } = options
  let featureCommandOwner: {
    opened: NonNullable<ReturnType<typeof workspace.currentProject>>
    session: unknown
    connection: object
    controller: typeof documents.controller
  } | null = null
  function currentFeatureOwner() {
    const opened = workspace.currentProject(),
      index = languageService.captureIndex(),
      controller = documents.controller
    if (!opened || !index) {
      featureCommandOwner = null
      return null
    }
    if (
      !featureCommandOwner ||
      featureCommandOwner.opened !== opened ||
      featureCommandOwner.connection !== index.connection ||
      featureCommandOwner.controller !== controller
    ) {
      featureCommandOwner = {
        opened,
        session: opened.session,
        connection: index.connection,
        controller
      }
    }
    return featureCommandOwner
  }
  const featureTabOwner = createMemo(() => {
    workspace.project()
    languageService.connection()
    languageService.indexReady()
    documents.activationRevision()
    return currentFeatureOwner()
  })
  const featureRevision = (index: number, preview: number, buildTime: number | null) =>
    JSON.stringify([index, preview, buildTime, documents.controller.storageRevision])
  const featureTabProject = useFeatureTabProject({
    owner: featureTabOwner,
    revision: () =>
      featureRevision(
        languageService.indexRevision(),
        previewServices.projectIndexRevision(),
        build.state().finishedAt
      ),
    captureRequest: () => {
      const owner = currentFeatureOwner(),
        index = languageService.captureIndex()
      if (!owner || !index) return null
      const currentRevision = () =>
        featureRevision(
          index.revision,
          previewServices.currentIndexRevision(),
          build.snapshot().finishedAt
        )
      const revision = currentRevision()
      const operation = captureProjectOperation(
        workspace.currentProject,
        documents,
        () => index.isCurrent() && currentFeatureOwner() === owner && currentRevision() === revision
      )
      return operation ? { owner, revision, isCurrent: operation.isCurrent } : null
    },
    ready: () => languageService.indexReady(),
    indexError: () => languageService.indexError(),
    importsState: () => previewServices.featureImportsState(),
    packRoots: projectCommands.packRoots,
    listGroups: () => previewServices.requestFeatureGroups(),
    loadFeatureView: requestFeatureView,
    files: projectCommands.commandFiles,
    filesLoading: projectCommands.commandFilesLoading,
    filesError: projectCommands.commandFilesError,
    refreshFiles: projectCommands.collectCommandFiles,
    isDirty: path => !!documents.resources.unsavedPaths[normalizeDocumentPath(path)],
    tabs: () => documents.tabs(),
    representedPaths: tab => documents.tabHost.representedPaths(tab),
    editors: fileOpeners.fileEditorChoices,
    beginNavigation: fileOpeners.beginForegroundOpen,
    openFile: async (path, groupId, isCurrent = () => true, relatedPaths, scope) => {
      const owner = currentFeatureOwner()
      const group = documents.groupStore.getGroup(groupId)
      const operation = captureProjectOperation(
        workspace.currentProject,
        documents,
        () =>
          currentFeatureOwner() === owner &&
          documents.groupStore.getGroup(groupId) === group &&
          isCurrent()
      )
      if (!owner || !group || !operation || !operation.isCurrent()) return null
      if (scope?.anchorTabId) {
        const target = documents.tabGroups.groupForTab(scope.anchorTabId)
        const ids = [
          ...new Set([
            scope.anchorTabId,
            ...(target?.recentTabIds ?? []),
            ...(target?.tabIds ?? []),
            ...documents.groupStore.listTabs().map(tab => tab.id)
          ])
        ]
        const choice = scope.editorType
          ? fileOpeners.fileEditorChoices(path).find(editor => editor.id === scope.editorType)
          : undefined
        const matches = (tab: import('~/workbench/editor/ideTabs').IdeTab) =>
          tab.kind !== 'agent' &&
          tab.kind !== 'diff' &&
          documents.tabHost.representedPaths(tab).some(source => sameDocumentPath(source, path)) &&
          (!scope.editorType || (!!choice && viewMatchesEditor(tab, choice)))
        const existing = scope.preferredTabId
          ? documents.tabs().find(tab => tab.id === scope.preferredTabId && matches(tab))
          : ids.flatMap(id => documents.groupStore.getTab(id) ?? []).find(matches)
        if (existing)
          return openTabGroupView(
            {
              documents,
              project: operation.project,
              isCurrent: operation.isCurrent,
              paneId: groupId,
              anchorTabId: scope.anchorTabId,
              activate: scope.activate
            },
            existing.id,
            path
          )
      }
      const tabId = await fileOpeners.openExplorerFileInGroup(
        path,
        groupId,
        operation.isCurrent,
        relatedPaths,
        { activate: scope?.activate, editorType: scope?.editorType }
      )
      if (!operation.isCurrent() || !tabId) return null
      if (scope?.anchorTabId) {
        const pane = documents.groupStore.listGroups().find(pane => pane.tabIds.includes(tabId))
        const currentGroup = documents.tabGroups.groupForTab(scope.anchorTabId)
        const existingGroup = documents.tabGroups.groupForTab(tabId)
        if (pane?.id !== groupId || (existingGroup && existingGroup !== currentGroup)) {
          return openTabGroupView(
            {
              documents,
              project: operation.project,
              isCurrent: operation.isCurrent,
              paneId: groupId,
              anchorTabId: scope.anchorTabId,
              activate: scope.activate
            },
            tabId,
            path
          )
        }
      }
      return tabId
    }
  })
  setContext(FeatureTabProjectKey, featureTabProject)
  const explorerFeatureGroups = useExplorerFeatureGroups({
    project: featureTabProject,
    documents,
    currentProject: workspace.currentProject,
    showEditor: options.showEditor,
    reportError: (description, retry) => {
      toast.add({
        title: 'Could not open feature group',
        description,
        color: 'error',
        actions: [{ label: 'Retry', onClick: retry }]
      })
    },
    reportMissing: paths => {
      toast.add({
        title: 'Some feature files are not in this project',
        description: `${paths.length} unavailable: ${paths.join(', ')}`,
        color: 'warning'
      })
    }
  })
  return { featureTabProject, explorerFeatureGroups }
}

export function createSavedGroups(options: {
  workspace: Pick<Workspace, 'project' | 'currentProject' | 'subscribeProjectChange'>
  documents: IdeDocuments
  syncMode(): 'manual' | 'live'
  refreshGitStatus(): Promise<unknown>
}) {
  const { workspace, documents } = options
  let savedGroupOwner: {
    project: NonNullable<ReturnType<typeof workspace.currentProject>>
    controller: typeof documents.controller
    operation: NonNullable<ReturnType<typeof captureProjectOperation>>
  } | null = null
  const currentSavedGroupOwner = () => {
    const project = workspace.currentProject(),
      controller = documents.controller
    if (!project) return null
    if (
      savedGroupOwner?.project === project &&
      savedGroupOwner.controller === controller &&
      savedGroupOwner.operation.isCurrent()
    )
      return savedGroupOwner
    const operation = captureProjectOperation(workspace.currentProject, documents)
    return (savedGroupOwner = operation ? { project, controller, operation } : null)
  }
  const savedTabGroupOwner = createMemo(() => {
    workspace.project()
    documents.activationRevision()
    return currentSavedGroupOwner()
  })
  const savedTabGroups = useSavedTabGroups({
    owner: savedTabGroupOwner,
    currentOwner: currentSavedGroupOwner,
    subscribeOwnerChange(listener) {
      const stopProject = workspace.subscribeProjectChange(listener),
        stopActivation = documents.subscribeActivation(listener)
      return () => {
        stopProject()
        stopActivation()
      }
    },
    currentSyncMode: () => preferenceSnapshot().savedTabGroupSync,
    projectKey: () => workspace.currentProject()?.locationKey ?? null,
    syncMode: options.syncMode,
    documents,
    io: () => {
      const owner = currentSavedGroupOwner()
      const operation = captureProjectOperation(
        workspace.currentProject,
        documents,
        () => currentSavedGroupOwner() === owner
      )
      if (!owner || !operation) return null
      return projectSavedTabGroupIo(operation, options.refreshGitStatus)
    },
    prepareView: (view, isCurrent, usedTabIds, savedGroupId) => {
      const project = workspace.project()
      return project
        ? prepareSavedTabView({ documents, project, isCurrent, usedTabIds, savedGroupId }, view)
        : Promise.resolve(null)
    }
  })
  setContext(SavedTabGroupsKey, savedTabGroups)
  return savedTabGroups
}

export function createProjectCommands(
  options: Pick<
    Parameters<typeof useIdeProjectCommands>[0],
    | 'workspace'
    | 'documents'
    | 'languageService'
    | 'editor'
    | 'toast'
    | 'commandBarOpen'
    | 'activeFilePath'
    | 'openExplorerFile'
  >,
  { build, exportStatus }: ReturnType<typeof createBuild>,
  previewServices: ReturnType<typeof useIdePreviewServices>
) {
  const { workspace, documents } = options
  return useIdeProjectCommands({
    ...options,
    markProjectIndexDirty: previewServices.publisher.markProjectIndexDirty,
    beforeExport: async () => {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) throw new StaleProjectOperation()
      if (build.isBuilding())
        throw new Error('Wait for the current build to finish before exporting.')
      await operation.run(() => operation.controller.waitForWrites())
    },
    exportSourceRevision: () => documents.controller.storageRevision,
    exportStarted: exportStatus.start,
    listProjectFiles: opened => {
      if (!opened) return Promise.resolve([])
      return previewServices.listProjectFilesCached(opened)
    }
  })
}
