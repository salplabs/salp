import { createEffect, createSignal, onCleanup, setContext, untrack } from '@solidjs/signals'
import { createNotifications } from '../notifications'
import { AgentViewKey } from '../agent/agentViewKey'
import { createNotices } from '../notices'
import { useUiExtensions } from '../extensions/useUiExtensions'
import { createFeatureStudioModel } from '../featureStudio'

import { createLatePart } from '~/runtime/latePart'
import { useIdeIndexPage } from '~/pages/useIdeIndexPage'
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
import { loadRest, loadShown } from './loadShown'
import { loadRestorePlan } from './restorePlan'
import { createSessionState } from './state'

export function useWorkbenchSession(host: WorkbenchHostController) {
  // One session owns every island, including their provide/inject ancestry.
  const page = useIdeIndexPage()
  useUiExtensions(page, host.getUiExtensions?.())
  const { files, shell, sidebar, editor, output, dialogs } = page
  const commandBar = createCommandBar(page, reportError)
  const notices = createNotices(page, reportError)
  const agent = createLatePart(async () => {
    const [controller, { createAgentView }] = await Promise.all([
      shell.agent.load(),
      import('../agent/agentView')
    ])
    return () => createAgentView(controller, reportError)
  })
  setContext(AgentViewKey, agent)
  createEffect(shell.agent, loaded => {
    if (loaded) agent.load().catch(reportError)
  })
  // The Create Feature tab borrows this model through context.
  createFeatureStudioModel(page)
  const colorMode = useColorMode()
  const toast = useToast()
  const notifications = createNotifications(toast, reportError)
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
  const visiblePanes = () => [sidebar.desktopPane, sidebar.secondaryPane, sidebar.mobilePane]
  const explorer = createExplorer({
    host: sidebar.host,
    toast,
    clipboardStore: editor.documents.explorerClipboard,
    savedGroups: sidebar.savedGroups,
    touchedPaths: () => shell.agent()?.touchedPaths() ?? [],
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
    agent: shell.agent,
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
  loadRest(() => (shell.restorePhase ?? 'idle') === 'idle', [...page.laterParts, panels.worlds])
  const [editorWorkspace, showEditor] = createSignal<EditorWorkspace | null>(null)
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
  const windows = { page, commands: host.commands, colorMode }
  const context = {
    page,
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

  return { page, showEditor: (editor: EditorWorkspace | null) => void showEditor(editor) }
}
