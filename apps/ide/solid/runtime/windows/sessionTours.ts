import { createMemo } from '@solidjs/signals'
import type { useIdeIndexPage } from '~/pages/useIdeIndexPage'
import type { TourEnvironment } from '~/shared/guidedTours'
import { compactKeybind, resolveKeybind } from '~/utils/actions'
import { editorDefaultsStore } from '~/utils/editorDefaults'
import { browserStorage } from '~/utils/persistentStorage'
import type { NativeOutputSnapshot } from '../../output/contracts'
import type { WorkbenchHost } from '../host'
import { tourOs, useGuidedTours } from './tours'

/** Connects the guided tours to the open session: what it knows about this machine and its commands. */
export function useSessionGuidedTours(options: {
  page: ReturnType<typeof useIdeIndexPage>
  outputBridge: { snapshot(): NativeOutputSnapshot }
  host: Pick<WorkbenchHost, 'commands'>
}) {
  const { page, host } = options
  const os = tourOs()
  const editorDefaults = editorDefaultsStore()
  // Narrow reads, so a running build's output ticks never rebuild the open step.
  const serverRuntime = createMemo(
    () => options.outputBridge.snapshot().server.status?.runtime ?? 'unknown'
  )
  const serverNote = createMemo(
    () => options.outputBridge.snapshot().server.status?.runtimeNote ?? null
  )
  const buildShortcut = createMemo(() => {
    const build = page.shell.ideActions.registry.get('work.build')
    const keybind = build && resolveKeybind(build)
    return keybind ? compactKeybind(keybind) : null
  })
  const minecraft = createMemo(
    (): TourEnvironment['minecraft'] => {
      const target = page.shell.minecraftSync.target()
      return {
        edition: page.shell.minecraftSync.edition(),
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
    desktop: page.library.workspace.runtimeKind() === 'tauri',
    os,
    hasProject: page.shell.hasProject,
    minecraft: minecraft(),
    server: serverRuntime(),
    serverNote: serverNote(),
    buildShortcut: buildShortcut()
  }))
  return useGuidedTours({
    active: () => page.shell.guidedTour,
    setActive: value => {
      page.shell.guidedTour = value
    },
    environment,
    offer: () => ({
      onboarded: editorDefaults.onboarded(),
      restoring: (page.shell.restorePhase ?? 'idle') !== 'idle',
      mobile: page.shell.mobileViewport,
      hasProject: page.shell.hasProject,
      libraryVisible: page.library.visible,
      catalogLoading: page.library.workspace.catalog() === 'loading',
      projectCount: page.library.workspace.catalogProjects().length
    }),
    storage: browserStorage(),
    run: command => {
      if (command.kind === 'action') host.commands.runAction(command.id)
      else if (command.kind === 'build') host.commands.runBuild()
      else if (command.kind === 'quickOpen') host.commands.openCommandPalette('quickOpen')
      else if (command.kind === 'pane') page.shell.panels.showSidebar(command.id)
      else host.commands.showLibrary()
    }
  })
}
