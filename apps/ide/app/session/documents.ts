import { createMemo, setContext } from '@solidjs/signals'
import { requestFeatureView } from '@salplabs/ide-runtime/browser/shell'
import type { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import type { PreviewServices } from '~/files/useIdePreviewServices'
import type { ProjectFiles } from '~/files/useProjectFiles'
import type { useCommandBarSearch } from '~/shell/commandBar/useCommandBarSearch'
import type { ProjectConfig } from '~/project/useProjectConfig'
import type { useLanguageService } from '~/language/useLanguageService'
import { preferenceSnapshot } from '~/settings/idePreferences'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { ProjectOperation } from '~/project/projectOperation'
import { FeatureTabProjectKey, useFeatureTabProject } from '~/workbench/tabs/featureTabProject'
import { useExplorerFeatureGroups } from '~/workbench/tabs/useExplorerFeatureGroups'
import { SavedTabGroupsKey, useSavedTabGroups } from '~/workbench/tabs/useSavedTabGroups'
import { projectSavedTabGroupIo } from '~/workbench/editor/projectSavedTabGroups'
import { featureFileOpener } from '~/workbench/tabs/openFeatureFile'
import { prepareSavedTabView } from '~/workbench/tabs/savedTabViews'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import type { Build } from './build'
import type { ProjectServices } from './project'

export function createFeatureTabs(options: {
  project: ProjectServices
  languageService: ReturnType<typeof useLanguageService>
  previewServices: PreviewServices
  projectFiles: ProjectFiles
  build: Build['build']
  commandBar: ReturnType<typeof useCommandBarSearch>
  config: ProjectConfig
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
  showEditor(): void
  toast: NotificationSink
}) {
  const { workspace, documents, lifetime } = options.project
  const {
    languageService,
    previewServices,
    projectFiles,
    build,
    commandBar,
    config,
    fileOpeners,
    toast
  } = options
  let featureOwner: { operation: ProjectOperation; connection: object } | null = null
  function captureFeatureOwner() {
    const index = languageService.captureIndex()
    if (!index) return (featureOwner = null)
    if (!featureOwner?.operation.isCurrent() || featureOwner.connection !== index.connection) {
      const operation = lifetime.capture()
      featureOwner = operation && { operation, connection: index.connection }
    }
    return featureOwner
  }
  const featureTabOwner = createMemo(() => {
    workspace.project()
    languageService.connection()
    languageService.indexReady()
    return captureFeatureOwner()
  })
  const featureRevision = (index: number, preview: number, buildTime: number | null) =>
    JSON.stringify([index, preview, buildTime, documents.controller.storageRevision])
  const featureTabProject = useFeatureTabProject({
    owner: featureTabOwner,
    revision: () =>
      featureRevision(
        languageService.indexRevision(),
        projectFiles.revision(),
        build.state().finishedAt
      ),
    captureRequest: () => {
      const owner = captureFeatureOwner(),
        index = languageService.captureIndex()
      if (!owner || !index) return null
      const revisionNow = () =>
        featureRevision(index.revision, projectFiles.revisionNow(), build.snapshot().finishedAt)
      const revision = revisionNow()
      const operation = lifetime.capture(
        () => index.isCurrent() && captureFeatureOwner() === owner && revisionNow() === revision
      )
      return operation ? { owner, revision, isCurrent: operation.isCurrent } : null
    },
    ready: () => languageService.indexReady(),
    indexError: () => languageService.indexError(),
    importsState: () => previewServices.featureImportsState(),
    packRoots: config.packRoots,
    listGroups: () => previewServices.requestFeatureGroups(),
    loadFeatureView: requestFeatureView,
    files: commandBar.commandFiles,
    filesLoading: commandBar.commandFilesLoading,
    filesError: commandBar.commandFilesError,
    refreshFiles: commandBar.collectCommandFiles,
    isDirty: path => !!documents.resources.unsavedPaths[normalizeDocumentPath(path)],
    tabs: () => documents.tabs(),
    representedPaths: tab => documents.tabHost.representedPaths(tab),
    editors: fileOpeners.fileEditorChoices,
    beginNavigation: fileOpeners.beginForegroundOpen,
    openFile: featureFileOpener({ documents, lifetime, fileOpeners, captureFeatureOwner })
  })
  setContext(FeatureTabProjectKey, featureTabProject)
  const explorerFeatureGroups = useExplorerFeatureGroups({
    project: featureTabProject,
    documents,
    lifetime,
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
  project: Pick<ProjectServices, 'workspace' | 'documents' | 'lifetime'>
  syncMode(): 'manual' | 'live'
  refreshGitStatus(): Promise<unknown>
}) {
  const { workspace, documents, lifetime } = options.project
  let owner: ProjectOperation | null = null
  const captureOwner = () => (owner = owner?.isCurrent() ? owner : lifetime.capture())
  const savedTabGroupOwner = createMemo(() => {
    workspace.project()
    return captureOwner()
  })
  const savedTabGroups = useSavedTabGroups({
    owner: savedTabGroupOwner,
    ownerNow: captureOwner,
    subscribeOwnerChange: lifetime.onEnd,
    syncModeNow: () => preferenceSnapshot().savedTabGroupSync,
    projectKey: () => workspace.projectNow()?.locationKey ?? null,
    syncMode: options.syncMode,
    documents,
    io: () => {
      const owner = captureOwner()
      const operation = lifetime.capture(() => captureOwner() === owner)
      return operation && projectSavedTabGroupIo(operation, options.refreshGitStatus)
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
