import type { ProfileSummary } from '~/shared/buildProfiles'
import type { Diagnostic as LspDiagnostic } from 'vscode-languageserver-protocol'
import type { ProblemDiagnostic } from '~/utils/problems'
import type {
  MinecraftEdition,
  BdsSettings,
  BdsStatus,
  BdsVersions,
  LintDiagnostic,
  SalpDiagnostic
} from '@salpland/ide-runtime/protocol'
import type { BdsLogEntry } from '~/composables/useBdsServer'
import type { BuildState } from '~/composables/useBuildSession'
import type {
  LanguageServiceIndexing,
  LanguageServiceLogEntry,
  LanguageServiceStatus
} from '~/composables/useLanguageService'
import type { TerminalSessionTab } from '~/composables/useTerminalSessions'

/**
 * Everything a bottom-panel view may read or do.
 */
export type PanelHost = {
  readonly projectOpen: boolean
  resolveFileIcon(path: string): { icon: string; color?: string | null }
  openFile(path: string, line?: number, column?: number): void | Promise<void>
  revealInExplorer(path: string): void

  readonly diagnostics: {
    readonly problems: ReadonlyMap<string, readonly ProblemDiagnostic[]>
    /** Stage the lint fix titled `title` for `diagnostic` as an unsaved edit. */
    applyLintFix(diagnostic: LintDiagnostic, title: string): void
    readonly contentLog: {
      readonly otherPacks: ReadonlyMap<string, readonly ProblemDiagnostic[]>
      readonly showOther: boolean
      toggleOther(): void
      readonly rawText: string
      readonly paths: readonly string[]
      readonly path: string | null
      readonly selectedPath: string | null
      readonly error: string | null
      readonly truncated: boolean
      readonly following: boolean
      readonly native: boolean
      select(path: string | null): void
      clear(): void
      importLog(file: File): Promise<void>
      toggleFollowing(): void
    }
  }

  readonly build: {
    readonly state: BuildState
    readonly elapsedMs: number
    readonly isBuilding: boolean
    readonly dirtyCount: number
    /** The open project's build profile, and every profile it can switch to. */
    readonly profile?: string
    readonly profiles?: readonly ProfileSummary[]
    /** Whether Build downloads an export instead of building into a target. */
    readonly downloads?: boolean
    setProfile?(profile: string): void
    run(): void
    cancel(): void
    clear(): void
  }
  openDiagnostic(diagnostic: SalpDiagnostic): void | Promise<void>

  readonly terminal: {
    readonly available: boolean
    readonly sessions: readonly TerminalSessionTab[]
    readonly activeSessionId: string | null
    readonly creating: boolean
    readonly error: string | null
    create(): void
    select(id: string): void
    rename(id: string, label: string): void
    close(id: string): void
    clear(id: string): void
    send(command: string): void
    /** Raw stdin for the active native session (no local `$` echo). */
    write(input: string): void
    /** Stop what the active native session is running. */
    interrupt(): void
  }

  // Bedrock Dedicated Server test runtime
  readonly server: {
    readonly available: boolean
    readonly status: BdsStatus | null
    readonly settings: BdsSettings | null
    readonly versions: BdsVersions | null
    readonly log: readonly BdsLogEntry[]
    readonly pending: string | null
    readonly error: string | null
    start(): void
    stop(): void
    restart(): void
    acceptEula(): void
    openEula(): void
    openLocalNetworkSettings(): void
    /** Open Settings at the Dedicated Server page. */
    openSettings(): void
    manageWorlds(): void
    command(text: string): void
    clearLog(): void
    updateSettings(settings: BdsSettings): void
    loadVersions(edition: MinecraftEdition): void
  }

  readonly language: {
    readonly status: LanguageServiceStatus
    readonly error: string | null
    readonly log: readonly LanguageServiceLogEntry[]
    readonly problems: ReadonlyMap<string, readonly LspDiagnostic[]>
    readonly indexing: LanguageServiceIndexing | null
    restart(): void | Promise<void>
    copyReport(): void | Promise<void>
    clearLog(): void
  }
}
