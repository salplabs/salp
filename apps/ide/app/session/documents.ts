import { createMemo, setContext } from '@solidjs/signals'
import { requestFeatureView } from '@salplabs/ide-runtime/browser/shell'
import type { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import type { PreviewServices } from '~/files/useIdePreviewServices'
import type { useCommandBarSearch } from '~/shell/commandBar/useCommandBarSearch'
import type { ProjectConfig } from '~/project/useProjectConfig'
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
import type { ProjectServices } from './project'

export function createFeatureTabs(options: {
  project: ProjectServices
  previewServices: PreviewServices
  commandBar: ReturnType<typeof useCommandBarSearch>
  config: ProjectConfig
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
  showEditor(): void
  toast: NotificationSink
}) {
  const { documents, lifetime } = options.project
  const { previewServices, commandBar, config, fileOpeners, toast } = options
  const { queries } = previewServices
  const featureTabProject = useFeatureTabProject({
    owner: queries.owner,
    revision: queries.groups.revision,
    captureRequest: queries.groups.capture,
    ready: queries.indexReady,
    indexError: queries.indexError,
    importsState: previewServices.featureImportsState,
    packRoots: config.packRoots,
    listGroups: previewServices.requestFeatureGroups,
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
    openFile: featureFileOpener({
      documents,
      lifetime,
      fileOpeners,
      captureFeatureOwner: queries.ownerNow
    })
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
