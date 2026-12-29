import { live } from '../live'
import { windowModel } from '../windows/model'
import { createMemo, onCleanup } from '@solidjs/signals'
import { useNativeNotifications } from '../notificationBridge'
import { useNativeAgent } from '../agent/useNativeAgent'
import { useWorkbenchNotices } from '../noticeBridge'
import { useUiExtensions } from '../extensions/useUiExtensions'
import { useNativeLibrary } from '../windows/library'
import { useNativeFeatureStudio } from '../featureStudio'
import { useNativeCreation } from '../windows/creation'
import { useNativeExport } from '../windows/exporting'
import { useNativeDeviceLink, useNativeLiveReload } from '../windows/deviceLink'
import { useNativeSettings } from '../windows/settings'
import { useSessionGuidedTours } from '../windows/sessionTours'

import { useIdeIndexPage } from '~/pages/useIdeIndexPage'
import { useColorMode } from '~/composables/useColorMode'
import { useToast } from '~/composables/useToast'
import { useWorkbenchCommandBar } from '../commandBarBridge'
import { useWorkbenchExplorer } from '../explorerBridge'
import { useWorkbenchSidebar } from '../sidebarBridge'
import { useWorkbenchWorkflows } from '../workflowBridge'
import { useWorkbenchPanels } from '../panels'
import { createOutput } from '../output'
import { useWorkbenchEditorWorkspace } from '../editor/bridge'
import type { WorkbenchHostController } from '../host'
import { attachSessionCommands } from './commands'
import { createSessionState } from './state'

export function useWorkbenchSession(host: WorkbenchHostController) {
  // One session owns every island, including their provide/inject ancestry.
  const page = useIdeIndexPage()
  useUiExtensions(page, host.getUiExtensions?.())
  const { files, shell, sidebar, editor, output, dialogs } = page
  const commandBridge = useWorkbenchCommandBar(page, reportError)
  const notices = useWorkbenchNotices(page, reportError)
  const agent = useNativeAgent(page, reportError)
  // The Create Feature tab borrows this model through context.
  useNativeFeatureStudio(page)
  const colorMode = useColorMode()
  const toast = useToast()
  const notifications = useNativeNotifications(toast, reportError)
  const sidebarBridge = useWorkbenchSidebar(sidebar.host)
  const workflows = useWorkbenchWorkflows({
    dirty: () => dialogs.dirtyRequest,
    setup: () => dialogs.setupRequest,
    close: () =>
      dialogs.open && dialogs.payload
        ? {
            token: dialogs.currentCloseRequest()?.token ?? dialogs.payload,
            busy: dialogs.busy,
            count: dialogs.count,
            files: dialogs.files.map(path => files.intake.displayPath(path))
          }
        : null,
    current: () => ({
      dirty: dialogs.currentDirtyRequest(),
      close: dialogs.currentCloseRequest(),
      setup: dialogs.currentSetupRequest()
    }),
    resolveDirty: choice => dialogs.resolveDirty(choice),
    resolveClose: choice =>
      choice === 'save'
        ? dialogs.save()
        : choice === 'discard'
          ? dialogs.discard()
          : dialogs.cancel()
  })
  const explorerBridge = useWorkbenchExplorer({
    host: sidebar.host,
    toast,
    clipboardStore: editor.documents.explorerClipboard,
    savedGroups: sidebar.savedGroups,
    touchedPaths: () => shell.agent.touchedPaths(),
    ownerRevision: () => editor.documents.activationRevision()
  })
  const activeSidebarPane = createMemo(() =>
    shell.mobileViewport ? (sidebar.mobilePane ?? sidebar.desktopPane) : sidebar.desktopPane
  )

  function safely(operation: () => unknown) {
    try {
      void Promise.resolve(operation()).catch(reportError)
    } catch (cause) {
      reportError(cause)
    }
  }

  function reportError(cause: unknown) {
    toast.add({
      title: 'Could not complete the action',
      description: cause instanceof Error ? cause.message : String(cause),
      color: 'error'
    })
  }

  const panels = useWorkbenchPanels({
    uiExtensions: host.getUiExtensions?.(),
    host: sidebar.host,
    toast,
    agent: shell.agent,
    ownerRevision: () => editor.documents.activationRevision(),
    activePanes: () => [sidebar.desktopPane, sidebar.secondaryPane, sidebar.mobilePane]
  })
  const editorBridge = useWorkbenchEditorWorkspace()
  const { liveReload } = page
  const outputContent = createOutput({
    host: output.host,
    debugger: output.debugger,
    minecraft: {
      link: () => liveReload.status()?.link ?? null,
      setup: liveReload.setup,
      games: page.shell.minecraftSync.games,
      connected: liveReload.connected,
      reloadWaits: () => liveReload.status()?.reloadWaits ?? false,
      error: liveReload.error,
      setUp: () => liveReload.setUp(),
      unlock: liveReload.unlock
    },
    project: page.library.workspace.project,
    currentProject: page.library.workspace.currentProject,
    reportError
  })
  const windows = {
    about: windowModel(
      live({
        open: () => page.shell.aboutOpen,
        native: () => page.library.workspace.runtimeKind() === 'tauri'
      }),
      {
        close: () => {
          page.shell.aboutOpen = false
        },
        openLicenses: (version?: string) => page.shell.openLicenses(version)
      }
    ),
    library: useNativeLibrary(page),
    settings: useNativeSettings(page, colorMode),
    creation: useNativeCreation(page),
    exporting: useNativeExport(page),
    device: useNativeDeviceLink(page),
    liveReload: useNativeLiveReload(page),
    tours: useSessionGuidedTours({ page, host })
  }
  const context = {
    page,
    host,
    notices,
    agent,
    notifications,
    commandBridge,
    explorerBridge,
    workflows,
    colorMode,
    sidebarBridge,
    activeSidebarPane,
    panels,
    editorBridge,
    outputContent,
    windows,
    safely
  }
  host.show(createSessionState(context))
  onCleanup(attachSessionCommands(context))

  return { page, editorBridge }
}
