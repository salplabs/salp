import { createMemo } from '@solidjs/signals'
import type { WindowsModel } from '../windows/contracts'
import type { TourEnvironment } from './guidedTourSteps'
import { compactKeybind, resolveKeybind } from '../actions/keybinds'
import { editorDefaultsStore } from '~/files/editorDefaults'
import { browserStorage } from '~/shared/persistentStorage'
import type { WorkbenchCommands } from '../host'
import { tourOs, createGuidedTours } from './tours'

/** Connects the guided tours to the open session: what it knows about this machine and its commands. */
export function createSessionTours(options: {
  session: Pick<WindowsModel['session'], 'shell' | 'layout' | 'library' | 'output'>
  commands: Pick<WorkbenchCommands, 'runAction'>
}) {
  const { session, commands } = options
  const os = tourOs()
  const editorDefaults = editorDefaultsStore()
  // Narrow reads, so a running build's output ticks never rebuild the open step.
  const { server } = session.output.host
  const serverRuntime = createMemo(() => server.status?.runtime ?? 'unknown')
  const serverNote = createMemo(() => server.status?.runtimeNote ?? null)
  const buildShortcut = createMemo(() => {
    const build = session.shell.appActions.registry.get('work.build')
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
      if (command.kind === 'pane') return session.shell.panels.showSidebar(command.id)
      if (
        command.id === 'work.build' &&
        ['saving', 'building'].includes(session.output.build.state().phase)
      )
        return
      commands.runAction(command.id)
    }
  })
}
