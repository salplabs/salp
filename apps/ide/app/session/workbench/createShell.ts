import { createEffect, createMemo, setContext, untrack } from '@solidjs/signals'
import { createNotifications } from '~/shell/notifications/toasts'
import { AgentViewKey } from '~/workbench/agent/agentViewKey'
import { createNotices } from '~/shell/notifications/notices'
import { loadUiModules } from '~/extensions/uiModules'
import { useUiExtensions } from '~/extensions/ui/useUiExtensions'
import { createFeatureStudioModel } from '~/features/featureStudio/featureStudio'

import { createLatePart } from '~/shared/latePart'
import type { Session } from '../createSession'
import { useColorMode } from '~/settings/useColorMode'
import { useToast } from '~/shell/notifications/useToast'
import { createCommandBar } from '~/shell/commandBar/commandBar'
import { createExplorer } from '~/workbench/explorer/explorer'
import { useWorkbenchWorkflows } from '~/shell/workflows/workflowBridge'
import { createPanels } from '~/shell/sidebar/panels'
import { createOutput } from '~/workbench/output/output'
import type { UiExtensionHost } from '@salplabs/ide-extension-api'
import type { WorkbenchHost } from '~/shell/host'
import { createShellCommands } from './commands'
import { loadShown } from './loadShown'
import { loadRestorePlan } from './restorePlan'
import { createSessionState } from './state'
import { createWorkbenchWorkspace } from './workspace'

export function createShell(session: Session, extensions: UiExtensionHost): WorkbenchHost {
  useUiExtensions(session, extensions)
  const uiModules = loadUiModules(extensions, session.extensions.installed)
  const { files, shell, sidebar, editor, output, closing, folderSetup, layout } = session
  const { sidebarLayout } = layout
  const commandBar = createCommandBar(session, reportError)
  const notices = createNotices(session, reportError)
  const agent = createLatePart(async () => {
    const [controller, { createAgentView }] = await Promise.all([
      session.agent.load(),
      import('~/workbench/agent/agentView')
    ])
    return () => createAgentView(controller, reportError)
  })
  setContext(AgentViewKey, agent)
  createEffect(session.agent, loaded => {
    if (loaded) agent.load().catch(reportError)
  })
  // The Create Feature tab borrows this model through context.
  createFeatureStudioModel(session)
  // After the contexts above. Solid gives a memo the ones that exist when it is created.
  const editorWorkspace = createMemo(() =>
    session.shell.hasEditor() ? untrack(() => createWorkbenchWorkspace(session)) : null
  )
  const colorMode = useColorMode()
  const toast = useToast()
  const notifications = createNotifications(toast, reportError)
  const workflows = useWorkbenchWorkflows({
    unsaved: closing.question,
    setup: folderSetup.request,
    current: () => ({ unsaved: closing.questionNow(), setup: folderSetup.requestNow() }),
    answer: closing.answer,
    displayPath: files.intake.displayPath
  })
  const visiblePanes = () => [
    sidebarLayout.desktopSidebarPaneId(),
    sidebarLayout.desktopSecondaryPaneId(),
    sidebarLayout.mobileSidebarPaneId()
  ]
  const explorer = createExplorer({
    host: sidebar.explorer,
    toast,
    subscribeMoves: editor.documents.subscribeMoves,
    clipboardStore: editor.documents.explorerClipboard,
    savedGroups: sidebar.savedGroups,
    touchedPaths: () => session.agent()?.changes.touchedPaths() ?? [],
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
    uiErrors: uiModules.errors,
    sidebar,
    toast,
    agent: session.agent,
    ownerRevision: () => editor.documents.activationRevision(),
    visible: visiblePanes
  })
  const savedPlan = loadRestorePlan(shell.initialProjectId)
  loadShown({
    plan: savedPlan,
    panes: Object.values(untrack(shell.panels.regionPanes)),
    editors: editor.documents.editors,
    agent,
    threads: panels.agent
  })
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
    projectNow: session.library.workspace.projectNow,
    reportError
  })
  const commands = createShellCommands({ session, workflows, colorMode, safely, agent })
  const { library, creation, exportDialog, deviceLink, buildMethod } = session
  const windows = {
    session: {
      extensions: { prompts: session.extensions.prompts },
      shell,
      layout,
      library,
      files: { intake: files.intake },
      editor: { documents: editor.documents },
      output,
      creation,
      exportDialog,
      deviceLink,
      buildMethod,
      liveReload
    },
    commands,
    colorMode
  }
  return {
    commands,
    state: createSessionState({
      session,
      notices,
      commandBar,
      explorer,
      workflows,
      panels,
      editorWorkspace,
      outputContent,
      savedPlan,
      safely
    }),
    windows,
    agent,
    notifications,
    getUiExtensions: () => extensions
  }
}
