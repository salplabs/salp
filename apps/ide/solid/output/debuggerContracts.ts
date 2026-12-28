import type {
  DebuggerRequest,
  DebuggerResponse,
  DebuggerModule,
  DebuggerPlugin,
  MinecraftLinkState
} from '@salpland/ide-runtime/protocol'
import type {
  ConsoleEntry,
  ConnectionMode,
  DebuggerStatus,
  Frame,
  Scope,
  Variable,
  WatchResult
} from '../../app/workbench/debugger/scriptDebugger'
import type { DebuggerShortcuts } from '../../app/workbench/debugger/debuggerActions'
import type { OutputTicket } from './contracts'

export type DebuggerSettings = {
  mode: ConnectionMode
  host: string
  port: number
  buildFirst: boolean
  connectHost: string
  bindHost: '127.0.0.1' | '0.0.0.0'
  pauseOnExceptions: boolean
  breakpointsActive: boolean
}
export type DebuggerConfiguration = {
  target: string
  passcode: string
  peerConfirmed: boolean
}
export type DebuggerSnapshot = DebuggerSettings &
  DebuggerConfiguration & {
    available: boolean
    status: DebuggerStatus
    statusLabel: string
    connected: boolean
    sessionId: string | null
    inspection: number
    error: string
    warnings: string[]
    modules: DebuggerModule[]
    plugins: DebuggerPlugin[]
    requiresPasscode: boolean
    peerAddress: string
    peerTrusted: boolean
    /** What Salp waits for while Minecraft isn't attached. */
    link: MinecraftLinkState | null
    /** The script packs of a connected game that lacks this project's. */
    loadedPacks: string[] | null
    /** Debugging this pack takes joining the world again. */
    needsRejoin: boolean
    /** Minecraft is connected to Salp, whether or not anyone debugs. */
    minecraftConnected: boolean
    configurationBusy: boolean
    configured: boolean
    mappingCount: number
    lastBuildFailed: boolean
    commandToCopy: string
    frames: Frame[]
    selectedFrame: Frame | null
    scopes: Scope[]
    children: Record<number, Variable[]>
    /** Why the children of a reference couldn't be read. */
    childErrors: Record<number, string>
    /** The keys of each command, as the user set them. */
    shortcuts: DebuggerShortcuts
    watches: string[]
    watchResults: Record<string, WatchResult>
    breakpoints: Record<string, number[]>
    verified: Record<string, number[]>
    breakpointMessages: Record<string, Record<number, string>>
    output: ConsoleEntry[]
    history: string[]
  }
export type PerformanceRequest = (
  request: Extract<DebuggerRequest, { type: 'diagnostics' | 'enableClientDiagnostics' }>
) => Promise<Extract<DebuggerResponse, { type: 'diagnostics' | 'clientDiagnostics' }>>
export type DebuggerCommands = {
  performance: PerformanceRequest
  settings(ticket: OutputTicket, patch: Partial<DebuggerSettings>): void
  configure(
    ticket: OutputTicket,
    session: string | null,
    patch: Partial<DebuggerConfiguration>
  ): void
  start(ticket: OutputTicket): void
  stop(ticket: OutputTicket, session: string | null): void
  /** Let the world be joined again, so this pack can be debugged. */
  rejoinWorld(ticket: OutputTicket, session: string | null): void
  debugLoadedPack(ticket: OutputTicket, session: string | null): void
  finishConfiguration(ticket: OutputTicket, session: string | null): void
  control(
    ticket: OutputTicket,
    session: string | null,
    action: 'continue' | 'pause' | 'next' | 'stepIn' | 'stepOut'
  ): void
  reload(ticket: OutputTicket, session: string | null): void
  selectFrame(ticket: OutputTicket, inspection: number, id: number): void
  loadChildren(ticket: OutputTicket, inspection: number, reference: number): void
  addWatch(ticket: OutputTicket, expression: string): void
  removeWatch(ticket: OutputTicket, expression: string): void
  removeBreakpoint(ticket: OutputTicket, path: string, line: number): void
  clearBreakpoints(ticket: OutputTicket): void
  clearConsole(ticket: OutputTicket): void
  submit(ticket: OutputTicket, session: string | null, text: string): void
  openLocation(ticket: OutputTicket, path: string, line: number, column?: number): void
  revealOutput(ticket: OutputTicket, path: string): void
  dismissError(ticket: OutputTicket): void
}
