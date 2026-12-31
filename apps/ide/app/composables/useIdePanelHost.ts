import type { ProfileSummary } from '~/shared/buildProfiles'
import { Accessor } from '@solidjs/signals'

import type { LintDiagnostic, SalpDiagnostic } from '@salplabs/ide-runtime/protocol'
import type { PanelHost } from '~/components/panel/panelHost'
import type { useBuildSession } from './useBuildSession'
import type { useLanguageService } from './useLanguageService'
import type { useContentLogDiagnostics } from './useContentLogDiagnostics'
import type { useProjectDiagnostics } from './useProjectDiagnostics'
import type { useTerminalSessions } from './useTerminalSessions'
import type { BdsServerController } from './useBdsServer'

/**
 * Build the {@link PanelHost} every bottom-panel view injects. Plain getters
 * over the shell's refs keep reads reactive without deep-proxying sessions.
 */
export function useIdePanelHost(deps: {
  projectOpen: Accessor<boolean>
  terminalAvailable: Accessor<boolean>
  dirtyCount: Accessor<number>
  buildProfile?: Accessor<string>
  buildProfiles?: Accessor<readonly ProfileSummary[]>
  buildDownloads?: Accessor<boolean>
  setBuildProfile?: (profile: string) => unknown
  build: ReturnType<typeof useBuildSession>
  terminal: ReturnType<typeof useTerminalSessions>
  languageService: ReturnType<typeof useLanguageService>
  projectDiagnostics: ReturnType<typeof useProjectDiagnostics>
  contentLog: ReturnType<typeof useContentLogDiagnostics>
  server: BdsServerController
  openEula: () => unknown
  openLocalNetworkSettings: () => unknown
  openServerSettings: () => unknown
  manageServerWorlds: () => unknown
  resolveFileIcon: (path: string) => { icon: string; color?: string | null }
  openFile: (path: string, line?: number, column?: number) => unknown
  applyLintFix: (diagnostic: LintDiagnostic, title: string) => unknown
  revealInExplorer: (path: string) => void
  openDiagnostic: (diagnostic: SalpDiagnostic) => unknown
  restartLanguageServer: () => unknown
  copyLanguageServerReport: () => unknown
  runBuild: () => void
}): PanelHost {
  const { build, terminal, languageService, server } = deps
  const buildState = build.state[0]

  return {
    get projectOpen() {
      return deps.projectOpen()
    },
    resolveFileIcon: path => deps.resolveFileIcon(path),
    openFile: (path, line, column) => void deps.openFile(path, line, column),
    revealInExplorer: path => deps.revealInExplorer(path),

    diagnostics: {
      get problems() {
        return deps.projectDiagnostics.problems()
      },
      applyLintFix: (diagnostic, title) => void deps.applyLintFix(diagnostic, title),
      contentLog: {
        get otherPacks() {
          return deps.contentLog.otherPacks()
        },
        get showOther() {
          return deps.contentLog.showOther()
        },
        toggleOther: () => deps.contentLog.toggleOther(),
        get rawText() {
          return deps.contentLog.rawText()
        },
        get paths() {
          return deps.contentLog.paths[0]()
        },
        get path() {
          return deps.contentLog.path[0]()
        },
        get selectedPath() {
          return deps.contentLog.selectedPath[0]()
        },
        get error() {
          return deps.contentLog.error[0]()
        },
        get truncated() {
          return deps.contentLog.truncated[0]()
        },
        get following() {
          return deps.contentLog.following[0]()
        },
        get native() {
          return deps.terminalAvailable()
        },
        select(path) {
          deps.contentLog.selectedPath[1](() => path)
        },
        clear: () => deps.contentLog.clear(),
        importLog: file => deps.contentLog.importLog(file),
        toggleFollowing() {
          if (deps.contentLog.following[0]()) deps.contentLog.following[1](() => false)
          else deps.contentLog.resume()
        }
      }
    },
    build: {
      get state() {
        return buildState()
      },
      get elapsedMs() {
        return build.elapsedMs()
      },
      get isBuilding() {
        return build.isBuilding()
      },
      get dirtyCount() {
        return deps.dirtyCount()
      },
      get profile() {
        return deps.buildProfile?.()
      },
      get profiles() {
        return deps.buildProfiles?.() ?? []
      },
      get downloads() {
        return deps.buildDownloads?.() ?? false
      },
      // A failed switch is reported by the workspace error.
      setProfile: profile => void Promise.resolve(deps.setBuildProfile?.(profile)).catch(() => {}),
      run: () => deps.runBuild(),
      cancel: () => build.cancel(),
      clear: () => build.clear()
    },
    openDiagnostic: diagnostic => void deps.openDiagnostic(diagnostic),

    terminal: {
      get available() {
        return deps.terminalAvailable()
      },
      get sessions() {
        return terminal.sessions[0]()
      },
      get activeSessionId() {
        return terminal.activeSessionId[0]()
      },
      get creating() {
        return terminal.creating[0]()
      },
      get error() {
        return terminal.error[0]()
      },
      create: () => void terminal.createSession(),
      select: id => terminal.selectSession(id),
      rename: (id, label) => terminal.renameSession(id, label),
      close: id => void terminal.closeSession(id),
      clear: id => terminal.clearSession(id),
      send: command => void terminal.sendCommand(command),
      write: input => void terminal.writeRaw(input),
      interrupt: () => void terminal.interruptSession()
    },

    server: {
      get available() {
        return server.available()
      },
      get status() {
        return server.status[0]()
      },
      get settings() {
        return server.settings[0]()
      },
      get versions() {
        return server.versions[0]()
      },
      get log() {
        return server.log[0]()
      },
      get pending() {
        return server.pending[0]()
      },
      get error() {
        return server.error[0]()
      },
      start: () => void server.start(),
      stop: () => void server.stop(),
      restart: () => void server.restart(),
      acceptEula: () => void server.acceptEula(),
      openEula: () => void deps.openEula(),
      openLocalNetworkSettings: () => void deps.openLocalNetworkSettings(),
      openSettings: () => void deps.openServerSettings(),
      manageWorlds: () => void deps.manageServerWorlds(),
      command: text => void server.command(text),
      clearLog: () => server.clearLog(),
      updateSettings: settings => void server.updateSettings(settings),
      loadVersions: edition => void server.loadVersions(edition)
    },

    language: {
      get status() {
        return languageService.status[0]()
      },
      get error() {
        return languageService.error[0]()
      },
      get log() {
        return languageService.log[0]()
      },
      get problems() {
        return languageService.problems[0]()
      },
      get indexing() {
        return languageService.indexing[0]()
      },
      restart: () => void deps.restartLanguageServer(),
      copyReport: () => void deps.copyLanguageServerReport(),
      clearLog: () => languageService.clearLog()
    }
  }
}
