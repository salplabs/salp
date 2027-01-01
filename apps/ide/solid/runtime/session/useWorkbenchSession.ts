import { createEffect, createSignal, onCleanup, setContext, untrack } from '@solidjs/signals'
import { createNotifications } from '../notifications'
import { AgentViewKey } from '../agent/agentViewKey'
import { createNotices } from '../notices'
import { useUiExtensions } from '../extensions/useUiExtensions'
import { createFeatureStudioModel } from '../featureStudio'

import { createLatePart } from '~/runtime/latePart'
import { createSession } from '~/session/createSession'
import { useColorMode } from '~/composables/useColorMode'
import { ideContributions } from '~/workbench/editor/ideCompositionStore'
import { useToast } from '~/composables/useToast'
import { createCommandBar } from '../commandBar'
import { createExplorer } from '../explorer'
import { useWorkbenchWorkflows } from '../workflowBridge'
import { createPanels } from '../panels'
import { createOutput } from '../output'
import type { EditorWorkspace } from '../editor/group'
import type { WorkbenchHostController } from '../host'
import { attachSessionCommands } from './commands'
import { loadShown } from './loadShown'
import { loadRestorePlan } from './restorePlan'
import { createSessionState } from './state'

export function useWorkbenchSession(host: WorkbenchHostController) {
  // One session owns every island, including their provide/inject ancestry.
  const session = createSession()
  useUiExtensions(session, host.getUiExtensions?.())
  const { files, shell, sidebar, sidebarLayout, editor, output, guard, persistence } = session
  const { folderSetup } = session.project
  const commandBar = createCommandBar(session, reportError)
  const notices = createNotices(session, reportError)
  const agent = createLatePart(async () => {
    const [controller, { createAgentView }] = await Promise.all([
      session.agent.load(),
      import('../agent/agentView')
    ])
    return () => createAgentView(controller, reportError)
  })
  setContext(AgentViewKey, agent)
  createEffect(session.agent, loaded => {
    if (loaded) agent.load().catch(reportError)
  })
  // The Create Feature tab borrows this model through context.
  createFeatureStudioModel(session)
  const colorMode = useColorMode()
  const toast = useToast()
  const notifications = createNotifications(toast, reportError)
  const workflows = useWorkbenchWorkflows({
    dirty: guard.request,
    setup: folderSetup.request,
    close: () => {
      if (!persistence.closeConfirmOpen()) return null
      const payload = persistence.closeConfirmPayload()
      if (!payload) return null
      return {
        token: persistence.currentCloseRequest()?.token ?? payload,
        busy: persistence.closeConfirmBusy(),
        count: persistence.closeConfirmCount(),
        files: persistence.closeConfirmFiles().map(path => files.intake.displayPath(path))
      }
    },
    current: () => ({
      dirty: guard.currentRequest(),
      close: persistence.currentCloseRequest(),
      setup: folderSetup.current()
    }),
    resolveDirty: guard.resolveDirty,
    resolveClose: choice =>
      choice === 'save'
        ? persistence.saveAndCloseConfirm()
        : choice === 'discard'
          ? persistence.discardAndCloseConfirm()
          : persistence.cancelCloseConfirm()
  })
  const visiblePanes = () => [
    sidebarLayout.desktopSidebarPaneId(),
    sidebarLayout.desktopSecondaryPaneId(),
    sidebarLayout.mobileSidebarPaneId()
  ]
  const explorer = createExplorer({
    host: sidebar.host,
    toast,
    clipboardStore: editor.documents.explorerClipboard,
    savedGroups: sidebar.savedGroups,
    touchedPaths: () => session.agent()?.touchedPaths() ?? [],
    shown: () => visiblePanes().includes('explorer'),
    ownerRevision: () => editor.documents.activationRevision()
  })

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

  const panels = createPanels({
    uiExtensions: host.getUiExtensions?.(),
    host: sidebar.host,
    toast,
    agent: session.agent,
    ownerRevision: () => editor.documents.activationRevision(),
    visible: visiblePanes
  })
  const savedPlan = loadRestorePlan(shell.initialProjectId)
  loadShown({
    plan: savedPlan,
    panes: Object.values(untrack(shell.panels.regionPanes)),
    contributions: ideContributions(),
    agent,
    threads: panels.agent
  })
  const [editorWorkspace, showEditor] = createSignal<EditorWorkspace | null>(null)
  const { liveReload } = session
  const outputContent = createOutput({
    host: output.host,
    debugger: output.debugger,
    minecraft: {
      link: () => liveReload.status()?.link ?? null,
      setup: liveReload.setup,
      games: session.shell.minecraftSync.games,
      connected: liveReload.connected,
      reloadWaits: () => liveReload.status()?.reloadWaits ?? false,
      error: liveReload.error,
      setUp: () => liveReload.setUp(),
      unlock: liveReload.unlock
    },
    project: session.library.workspace.project,
    currentProject: session.library.workspace.currentProject,
    reportError
  })
  const windows = { session, commands: host.commands, colorMode }
  const context = {
    session,
    host,
    notices,
    agent,
    notifications,
    commandBar,
    explorer,
    workflows,
    colorMode,
    panels,
    editorWorkspace,
    outputContent,
    windows,
    savedPlan,
    safely
  }
  host.show(createSessionState(context))
  onCleanup(attachSessionCommands(context))

  return { session, showEditor: (editor: EditorWorkspace | null) => void showEditor(editor) }
}
