import { createMemo } from '@solidjs/signals'
import type { WindowsModel } from '../../windows/contracts'
import type { TourEnvironment } from '~/shared/guidedTourSteps'
import { compactKeybind, resolveKeybind } from '~/utils/actions'
import { editorDefaultsStore } from '~/utils/editorDefaults'
import { browserStorage } from '~/utils/persistentStorage'
import type { WorkbenchCommands } from '../hostContracts'
import { tourOs, createGuidedTours } from './tours'

/** Connects the guided tours to the open session: what it knows about this machine and its commands. */
export function createSessionTours(options: {
  session: Pick<WindowsModel['session'], 'shell' | 'layout' | 'library' | 'output'>
  commands: WorkbenchCommands
}) {
  const { session, commands } = options
  const os = tourOs()
  const editorDefaults = editorDefaultsStore()
  // Narrow reads, so a running build's output ticks never rebuild the open step.
  const { server } = session.output.host
  const serverRuntime = createMemo(() => server.status?.runtime ?? 'unknown')
  const serverNote = createMemo(() => server.status?.runtimeNote ?? null)
  const buildShortcut = createMemo(() => {
    const build = session.shell.ideActions.registry.get('work.build')
    const keybind = build && resolveKeybind(build)
    return keybind ? compactKeybind(keybind) : null
  })
  const minecraft = createMemo(
    (): TourEnvironment['minecraft'] => {
      const target = session.shell.minecraftSync.target()
      return {
        edition: session.shell.minecraftSync.edition(),
        state: target.kind,
        comMojang: target.kind === 'ready' ? target.comMojang : null
      }
    },
    {
      equals: (a, b) =>
        a.edition === b.edition && a.state === b.state && a.comMojang === b.comMojang
    }
  )
  const environment = createMemo<TourEnvironment>(() => ({
    desktop: session.library.workspace.runtimeKind() === 'tauri',
    os,
    hasProject: session.shell.hasProject(),
    minecraft: minecraft(),
    server: serverRuntime(),
    serverNote: serverNote(),
    buildShortcut: buildShortcut()
  }))
  return createGuidedTours({
    active: session.shell.dialogs.guidedTour,
    setActive: session.shell.dialogs.setGuidedTour,
    environment,
    offer: () => ({
      onboarded: editorDefaults.onboarded(),
      restoring: session.shell.restorePhase() !== 'idle',
      mobile: session.layout.mobileViewport(),
      hasProject: session.shell.hasProject(),
      libraryVisible: session.library.visible(),
      catalogLoading: session.library.workspace.catalog() === 'loading',
      projectCount: session.library.workspace.catalogProjects().length
    }),
    storage: browserStorage(),
    run: command => {
      if (command.kind === 'action') commands.runAction(command.id)
      else if (command.kind === 'build') commands.runBuild()
      else if (command.kind === 'quickOpen') commands.openCommandPalette('quickOpen')
      else if (command.kind === 'pane') session.shell.panels.showSidebar(command.id)
      else commands.showLibrary()
    }
  })
}
