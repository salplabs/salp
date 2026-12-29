import type {
  MinecraftEdition,
  BdsSettings,
  BdsStatus,
  BdsVersions,
  SalpDiagnostic
} from '@salpland/ide-runtime/protocol'
import type { BdsLogEntry } from '../../app/composables/useBdsServer'
import type { BuildState } from '../../app/composables/useBuildSession'
import type {
  LanguageServiceIndexing,
  LanguageServiceLogEntry,
  LanguageServiceStatus
} from '../../app/composables/useLanguageService'
import type { TerminalSessionTab } from '../../app/composables/useTerminalSessions'
import type { ProblemDiagnostic, ProblemItem } from '../../app/utils/problems'
import type { DebuggerCommands, DebuggerSnapshot } from './debuggerContracts'
/** Every contextual command belongs to the project revision that rendered it. */
export type OutputTicket = number
type BuildOutputSnapshot = {
  state: BuildState
  elapsedMs: number
  busy: boolean
  dirtyCount: number
  available: boolean
  profile: string
  profiles: { name: string; description: string }[]
}
export type ProblemsSnapshot = {
  entries: [string, readonly ProblemDiagnostic[]][]
  contentLog: {
    rawText: string
    paths: readonly string[]
    path: string | null
    selectedPath: string | null
    error: string | null
    truncated: boolean
    following: boolean
    native: boolean
  }
}
type LanguageOutputSnapshot = {
  status: LanguageServiceStatus
  error: string | null
  log: readonly LanguageServiceLogEntry[]
  indexing: LanguageServiceIndexing | null
}
type TerminalOutputSnapshot = {
  available: boolean
  sessions: readonly TerminalSessionTab[]
  activeSessionId: string | null
  creating: boolean
  error: string | null
}
export type ServerOutputSnapshot = {
  available: boolean
  status: BdsStatus | null
  settings: BdsSettings | null
  versions: BdsVersions | null
  log: readonly BdsLogEntry[]
  pending: string | null
  error: string | null
  /** The current build profile's `server` section, which overrides these settings at start. */
  pin?: { profile: string; edition?: MinecraftEdition; version?: string } | null
}
export type NativeOutputSnapshot = {
  revision: OutputTicket
  build: BuildOutputSnapshot
  problems: ProblemsSnapshot
  language: LanguageOutputSnapshot
  terminal: TerminalOutputSnapshot
  debugger: DebuggerSnapshot
  server: ServerOutputSnapshot
  fileIcons: Record<
    string,
    {
      icon: string
      color?: string
    }
  >
}
export type NativeOutputCommands = {
  build: {
    run(ticket: OutputTicket): void
    cancel(ticket: OutputTicket): void
    clear(ticket: OutputTicket): void
    setProfile(ticket: OutputTicket, profile: string): void
    openDiagnostic(ticket: OutputTicket, diagnostic: SalpDiagnostic): void
  }
  problems: {
    open(ticket: OutputTicket, path: string, item?: ProblemItem): void
    fix(ticket: OutputTicket, path: string, item: ProblemItem, title: string): void
    selectLog(ticket: OutputTicket, path: string | null): void
    importLog(ticket: OutputTicket, file: File): void
    clearLog(ticket: OutputTicket): void
    toggleFollowing(ticket: OutputTicket): void
  }
  language: {
    restart(ticket: OutputTicket): void
    copyReport(ticket: OutputTicket): void
    clear(ticket: OutputTicket): void
  }
  terminal: {
    create(ticket: OutputTicket): void
    select(ticket: OutputTicket, id: string): void
    rename(ticket: OutputTicket, id: string, label: string): void
    close(ticket: OutputTicket, id: string): void
    clear(ticket: OutputTicket, id: string): void
    send(ticket: OutputTicket, id: string, text: string): void
    /** Raw stdin for the selected native session (no local `$` echo). */
    write(ticket: OutputTicket, id: string, text: string): void
    /** Stop what the selected native session is running, like Ctrl+C in a PTY. */
    interrupt(ticket: OutputTicket, id: string): void
  }
  debugger: DebuggerCommands
  server: {
    start(ticket: OutputTicket): void
    stop(ticket: OutputTicket): void
    restart(ticket: OutputTicket): void
    acceptEula(ticket: OutputTicket): void
    openEula(ticket: OutputTicket): void
    openLocalNetworkSettings(ticket: OutputTicket): void
    openSettings(ticket: OutputTicket): void
    manageWorlds(ticket: OutputTicket): void
    command(ticket: OutputTicket, text: string): void
    clearLog(ticket: OutputTicket): void
  }
  openFile(ticket: OutputTicket, path: string, line?: number, column?: number): void
  reveal(ticket: OutputTicket, path: string): void
  requestIcon(ticket: OutputTicket, path: string): void
  copy(ticket: OutputTicket, text: string): Promise<boolean>
}
