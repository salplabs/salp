import type { ProfileSummary } from '~/builds/buildProfiles'
import { Accessor } from '@solidjs/signals'

import type {
  LintDiagnostic,
  SalpDiagnostic,
  BdsSettings,
  MinecraftEdition
} from '@salplabs/ide-runtime/protocol'
import type { useBuildSession } from '~/builds/useBuildSession'
import type { useLanguageService } from '~/language/useLanguageService'
import type { useContentLogDiagnostics } from '~/language/useContentLogDiagnostics'
import type { useProjectDiagnostics } from '~/language/useProjectDiagnostics'
import type { useTerminalSessions } from '~/workbench/terminal/useTerminalSessions'
import type { BdsServerController } from '~/minecraft/useBdsServer'

/**
 * Plain getters
 * keep reads reactive without proxying sessions.
 */
export function useIdePanelHost(deps: {
  projectOpen: Accessor<boolean>
  terminalAvailable: Accessor<boolean>
  dirtyCount: Accessor<number>
  buildProfile: Accessor<string>
  buildProfiles: Accessor<readonly ProfileSummary[]>
  buildDownloads: Accessor<boolean>
  setBuildProfile: (profile: string) => unknown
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
}) {
  const { build, terminal, languageService, server } = deps

  return {
    get projectOpen() {
      return deps.projectOpen()
    },
    resolveFileIcon: deps.resolveFileIcon,
    openFile: (path: string, line?: number, column?: number) =>
      void deps.openFile(path, line, column),
    revealInExplorer: deps.revealInExplorer,

    diagnostics: {
      get problems() {
        return deps.projectDiagnostics.problems()
      },
      applyLintFix: (diagnostic: LintDiagnostic, title: string) =>
        void deps.applyLintFix(diagnostic, title),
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
          return deps.contentLog.paths()
        },
        get path() {
          return deps.contentLog.path()
        },
        get selectedPath() {
          return deps.contentLog.selectedPath()
        },
        get error() {
          return deps.contentLog.error()
        },
        get truncated() {
          return deps.contentLog.truncated()
        },
        get following() {
          return deps.contentLog.following()
        },
        get native() {
          return deps.terminalAvailable()
        },
        select(path: string | null) {
          deps.contentLog.setSelectedPath(() => path)
        },
        clear: () => deps.contentLog.clear(),
        importLog: (file: File) => deps.contentLog.importLog(file),
        toggleFollowing() {
          if (deps.contentLog.following()) deps.contentLog.setFollowing(() => false)
          else deps.contentLog.resume()
        }
      }
    },
    build: {
      get state() {
        return build.state()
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
        return deps.buildProfile()
      },
      get profiles() {
        return deps.buildProfiles()
      },
      get downloads() {
        return deps.buildDownloads()
      },
      // A failed switch is reported by the workspace error.
      setProfile: (profile: string) =>
        void Promise.resolve(deps.setBuildProfile(profile)).catch(() => {}),
      run: () => deps.runBuild(),
      cancel: () => build.cancel(),
      clear: () => build.clear()
    },
    openDiagnostic: (diagnostic: SalpDiagnostic) => void deps.openDiagnostic(diagnostic),

    terminal: {
      get available() {
        return deps.terminalAvailable()
      },
      get sessions() {
        return terminal.sessions()
      },
      get activeSessionId() {
        return terminal.activeSessionId()
      },
      get creating() {
        return terminal.creating()
      },
      get error() {
        return terminal.error()
      },
      create: () => void terminal.createSession(),
      select: (id: string) => terminal.selectSession(id),
      rename: (id: string, label: string) => terminal.renameSession(id, label),
      close: (id: string) => void terminal.closeSession(id),
      clear: (id: string) => terminal.clearSession(id),
      send: (command: string) => void terminal.sendCommand(command),
      write: (input: string) => void terminal.writeRaw(input),
      interrupt: () => void terminal.interruptSession()
    },

    server: {
      get available() {
        return server.available()
      },
      get status() {
        return server.status()
      },
      get settings() {
        return server.settings()
      },
      get versions() {
        return server.versions()
      },
      get log() {
        return server.log()
      },
      get pending() {
        return server.pending()
      },
      get error() {
        return server.error()
      },
      start: () => void server.start(),
      stop: () => void server.stop(),
      restart: () => void server.restart(),
      acceptEula: () => void server.acceptEula(),
      openEula: () => void deps.openEula(),
      openLocalNetworkSettings: () => void deps.openLocalNetworkSettings(),
      openSettings: () => void deps.openServerSettings(),
      manageWorlds: () => void deps.manageServerWorlds(),
      command: (text: string) => void server.command(text),
      clearLog: () => void server.clearLog(),
      updateSettings: (settings: BdsSettings) => void server.updateSettings(settings),
      loadVersions: (edition: MinecraftEdition) => void server.loadVersions(edition)
    },

    language: {
      get status() {
        return languageService.status()
      },
      get error() {
        return languageService.error()
      },
      get log() {
        return languageService.log()
      },
      get indexing() {
        return languageService.indexing()
      },
      restart: () => void deps.restartLanguageServer(),
      copyReport: () => void deps.copyLanguageServerReport(),
      clearLog: () => languageService.clearLog()
    }
  }
}
export type PanelHost = ReturnType<typeof useIdePanelHost>
