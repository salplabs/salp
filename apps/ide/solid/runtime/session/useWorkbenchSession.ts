import { windowModel } from '../windows/model'
import { createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'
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
import { onKeybindChange } from '~/utils/actions'
import { useWorkbenchCommandBar } from '../commandBarBridge'
import { useWorkbenchExplorer } from '../explorerBridge'
import { useWorkbenchSidebar } from '../sidebarBridge'
import { useWorkbenchWorkflows } from '../workflowBridge'
import { useWorkbenchPanels } from '../panels'
import { useWorkbenchOutput } from '../output'
import { useWorkbenchEditorWorkspace } from '../editor/bridge'
import type { WorkbenchHostController } from '../host'
import { createSessionMenus } from './menus'
import { attachSessionCommands } from './commands'
import { publishSession } from './snapshot'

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
  const { actions, navigation, menuItems } = createSessionMenus()
  const keybindRevision = createSignal(0)
  const stopKeybinds = onKeybindChange(() => {
    keybindRevision[1](previous => previous + 1)
  })
  const buildTick = createSignal(Date.now())
  createEffect(
    () => ['saving', 'building'].includes(output.build.state[0]().phase),
    busy => {
      if (!busy) return
      buildTick[1](Date.now())
      const timer = setInterval(() => buildTick[1](Date.now()), 100)
      return () => clearInterval(timer)
    }
  )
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
  const outputBridge = useWorkbenchOutput({
    minecraft: {
      state: () => ({
        link: page.liveReload.status()?.link ?? null,
        setup: page.liveReload.setup(),
        games: page.shell.minecraftSync.games(),
        connected: page.liveReload.connected(),
        reloadWaits: page.liveReload.status()?.reloadWaits ?? false,
        error: page.liveReload.error()
      }),
      setUp: () => page.liveReload.setUp(),
      unlock: passcode => page.liveReload.unlock(passcode)
    },
    host: output.host,
    debugger: output.debugger,
    owner: page.library.workspace.project,
    currentOwner: page.library.workspace.currentProject,
    reportError,
    tick: () => buildTick[0]()
  })
  const windows = {
    about: windowModel(
      createMemo(() => ({
        open: page.shell.aboutOpen,
        native: page.library.workspace.runtimeKind() === 'tauri'
      })),
      {
        close: () => {
          page.shell.aboutOpen = false
        },
        openLicenses: (version?: string) => page.shell.openLicenses(version)
      }
    ),
    library: useNativeLibrary(page),
    settings: useNativeSettings(page, colorMode, keybindRevision),
    creation: useNativeCreation(page),
    exporting: useNativeExport(page),
    device: useNativeDeviceLink(page),
    liveReload: useNativeLiveReload(page),
    tours: useSessionGuidedTours({ page, outputBridge, host })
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
    actions,
    panels,
    editorBridge,
    outputBridge,
    windows,
    safely,
    keybindRevision,
    buildTick,
    navigation,
    menuItems
  }
  const detach = attachSessionCommands(context)

  publishSession(context)

  onCleanup(() => {
    stopKeybinds()
    detach()
  })

  return { page, editorBridge }
}
