import { createMemo } from '@solidjs/signals'
import type { PackReload } from '@salplabs/ide-runtime/protocol'
import { createBreakpoints } from './breakpoints'
import { createConnectionSettings, type DebuggerConnectionSettings } from './connectionSettings'
import { createDebuggerConsole, type ConsoleLevel, type SourceLink } from './debuggerConsole'
import { createDebuggerSession, errorMessage, type Send } from './debuggerSession'
import { createInspection, type OpenFile } from './inspection'
import { createMinecraftConnection } from './minecraftConnection'
import { createScriptTarget, type DebuggedProject } from './scriptTarget'

export type SetupContext = {
  project: () => DebuggedProject | null
  build: () => Promise<void>
  revealOutput?: (path: string) => Promise<void>
}

/** The service tells when scripts were loaded again, whoever asked for it. */
type ReloadEvent = { reload: PackReload; state: 'sent' | 'ran' | 'held' | 'needed' | 'waiting' }

/** Minecraft's `PrintEvent.logLevel` uses the VS Code debug adapter levels. */
const LOG_LEVELS: ConsoleLevel[] = ['debug', 'log', 'warn', 'error', 'error']
const STOP_REASONS: Record<string, string> = {
  breakpoint: 'Paused on breakpoint',
  exception: 'Paused on exception',
  step: 'Paused after step',
  pause: 'Paused',
  entry: 'Paused on entry'
}

/**
 * Debugs the scripts of the project in Minecraft. This module has the commands and events that
 * concern several parts. Each part owns what its name says.
 */
export function createScriptDebugger(send: Send, openFile: OpenFile, context: SetupContext) {
  const session = createDebuggerSession(send)
  const settings = createConnectionSettings()
  const console = createDebuggerConsole()
  const breakpoints = createBreakpoints(session, settings)
  const inspection = createInspection(session, openFile)
  const target = createScriptTarget(session, settings, () => context.project())
  const connection = createMinecraftConnection({
    session,
    settings,
    target,
    breakpoints,
    console,
    build: () => context.build(),
    onEvent,
    onLeft: inspection.reset
  })
  const { log } = console
  const { epoch: epochNow, isCurrent, fail } = session
  const statusNow = () => session.values.now.status

  const statusLabel = createMemo(() => {
    switch (session.values.read.status()) {
      case 'idle':
        return 'Not connected'
      case 'building':
        return 'Building scripts…'
      case 'listening':
        return 'Waiting for Minecraft…'
      case 'connecting':
        return 'Connecting to Minecraft…'
      case 'configuring':
        return 'Choose a script pack'
      case 'running':
        return 'Running'
      case 'paused':
        return STOP_REASONS[inspection.values.read.stopReason()] ?? 'Paused'
    }
  })
  const connected = createMemo(() => {
    const status = session.values.read.status()
    return status === 'running' || status === 'paused'
  })

  function onEvent(event: Record<string, unknown>, epoch: number): Promise<void> | void {
    switch (event.type) {
      case 'PrintEvent':
        log(
          LOG_LEVELS[Number(event.logLevel ?? 1)] ?? 'log',
          String(event.message ?? '').trimEnd(),
          event.sourceLinks as SourceLink[] | undefined
        )
        return
      case 'NotificationEvent':
        log('system', String(event.message ?? ''))
        return
      case 'ReloadEvent':
        return onReload(event as ReloadEvent, epoch)
      case 'disconnected':
        if (settings.values.now.mode === 'attach')
          log(
            'system',
            `Minecraft disconnected${event.message ? `: ${String(event.message)}` : ''}`
          )
        return
      case 'ThreadEvent':
        if (typeof event.thread === 'number' && event.reason !== 'exited')
          inspection.values.set({ thread: event.thread })
        return
      case 'StoppedEvent':
        enter('paused')
        return inspection.pausedAt(Number(event.thread), String(event.reason ?? ''), epoch)
    }
  }

  function enter(kind: 'running' | 'paused') {
    const { sessionId } = session.values.now
    if (!sessionId) throw new Error(`Cannot enter ${kind} without a session`)
    session.enter({ kind, sessionId })
  }

  function configureSettings(patch: Partial<DebuggerConnectionSettings>) {
    const previous = { ...settings.values.now }
    settings.values.set(patch)
    const { sessionId, configured } = session.values.now
    if (!sessionId || !configured) return
    const epoch = epochNow()
    const { breakpointsActive, pauseOnExceptions } = settings.values.now
    if (previous.breakpointsActive !== breakpointsActive)
      void breakpoints.syncAll().catch(cause => fail(epoch, cause))
    if (previous.pauseOnExceptions !== pauseOnExceptions)
      void send({ type: 'setPauseOnExceptions', sessionId, enabled: pauseOnExceptions }).catch(
        cause => fail(epoch, cause)
      )
  }

  // ── Running and stepping ──────────────────────────────────────────────

  async function control(action: 'continue' | 'pause' | 'next' | 'stepIn' | 'stepOut') {
    if (statusNow() !== (action === 'pause' ? 'running' : 'paused')) return
    const epoch = epochNow()
    const isLastChange = inspection.leavePause()
    // Keep the inspection state until Minecraft accepts the request, so a
    // rejected command can restore the pause without losing its controls.
    if (action !== 'pause') enter('running')
    try {
      await session.command(action, { threadId: inspection.values.now.thread })
      if (!isCurrent(epoch) || !isLastChange() || action === 'pause') return
      inspection.values.set({ stopReason: '' })
      if (action === 'continue') inspection.clear()
      else inspection.values.set({ sourcePath: null })
    } catch (error) {
      if (!isCurrent(epoch) || !isLastChange()) return
      if (action !== 'pause') {
        enter('paused')
        inspection.resume(epoch)
      }
      fail(epoch, error)
    }
  }

  // ── Reloading ─────────────────────────────────────────────────────────

  async function runMinecraftCommand(command: string) {
    const { sessionId, configured } = session.values.now
    if (!sessionId || !configured) throw new Error('Connect to Minecraft to run commands')
    await send({ type: 'runCommand', sessionId, command })
  }

  /** {@link onReload} hears when Minecraft has reloaded. */
  async function reloadMinecraft(command: 'reload' | 'reload all') {
    const epoch = epochNow()
    try {
      if (statusNow() === 'paused') await control('continue')
      if (statusNow() !== 'running' || !isCurrent(epoch)) return
      await runMinecraftCommand(command)
    } catch (error) {
      fail(epoch, error)
    }
  }

  /** Maps and breakpoints belong to the scripts Minecraft runs, so they change only when those do. */
  async function onReload({ reload, state }: ReloadEvent, epoch: number) {
    if (state === 'held') {
      log('system', 'Scripts are paused. Minecraft reloads once you continue.')
      return
    }
    if (state === 'needed') {
      log('system', 'Build finished. Reload Minecraft to use the new scripts.')
      return
    }
    if (state === 'waiting') {
      log(
        'warn',
        'Return to Minecraft and the world reloads. If it doesn’t, type /reload all in chat.'
      )
      return
    }
    if (reload === 'packs') {
      log('system', 'Reloading the world. Debugging goes on once it is open again.')
      return
    }
    try {
      await target.loadSources()
      if (!isCurrent(epoch)) return
      await breakpoints.syncAll()
      if (isCurrent(epoch))
        log(
          'system',
          state === 'ran' ? 'Reloaded scripts in Minecraft.' : 'Sent /reload to Minecraft.'
        )
    } catch (error) {
      fail(epoch, error)
    }
  }

  /** Builds reload connected games on this computer; say so for others, which they can't. */
  function onBuildSucceeded() {
    if (statusNow() !== 'running' && statusNow() !== 'paused') return
    if (settings.values.now.mode === 'listen' && connection.values.now.peerTrusted) return
    log('system', 'Build finished. Reload scripts in Minecraft once it has the new pack.')
  }

  // ── Console and files ─────────────────────────────────────────────────

  /** Runs console input: `/command` goes to Minecraft, anything else is evaluated in the paused frame. */
  async function submitConsole(input: string) {
    const text = input.trim()
    if (!text) return
    console.enter(text)
    try {
      if (text.startsWith('/')) {
        await runMinecraftCommand(text)
        return
      }
      if (statusNow() !== 'paused') {
        log(
          'system',
          'Expressions are evaluated while paused. Start with / to run a Minecraft command.'
        )
        return
      }
      const result = await inspection.evaluate(text)
      log('result', result.value)
      void inspection.watches.refresh()
    } catch (error) {
      log('error', errorMessage(error))
    }
  }

  const showError = (error: unknown) => session.setError(errorMessage(error))

  async function revealOutput(path: string) {
    try {
      await context.revealOutput?.(path)
    } catch (error) {
      session.setError(
        `Build the project first, then open the compiled pack: ${errorMessage(error)}`
      )
    }
  }

  async function openLocation(path: string, line: number, column = 1) {
    try {
      await openFile(path, line, column)
    } catch (error) {
      showError(error)
    }
  }

  return {
    /** Whether this app can reach Minecraft. */
    available: () => true,
    ...session.values.read,
    ...settings.values.read,
    ...console.values.read,
    ...breakpoints.values.read,
    ...inspection.values.read,
    ...inspection.watches.values.read,
    ...target.values.read,
    ...connection.values.read,
    remoteCommand: settings.remoteCommand,
    listenCommand: settings.listenCommand,
    statusLabel,
    connected,
    /** All values as they are now. */
    snapshot: () => ({
      ...session.values.now,
      ...settings.values.now,
      ...console.values.now,
      ...breakpoints.values.now,
      ...inspection.values.now,
      ...inspection.watches.values.now,
      ...target.values.now,
      ...connection.values.now
    }),
    start: connection.start,
    configure: connection.configure,
    applyConfiguration: connection.applyConfiguration,
    rejoinWorld: connection.rejoinWorld,
    dispose: connection.dispose,
    configureSettings,
    refreshProject: target.refreshProject,
    debugLoadedPack: target.chooseLoadedPack,
    /** Shows the breakpoints of a project whose modules aren't known yet. */
    openProject(saved: Record<string, number[]>) {
      breakpoints.restore(saved)
      target.values.set({ modules: [] })
      session.setError('')
    },
    control,
    pause: () => control('pause'),
    continue: () => control('continue'),
    selectFrame: inspection.selectFrame,
    loadChildren: inspection.loadChildren,
    evaluate: inspection.evaluate,
    addWatch: inspection.watches.add,
    removeWatch: inspection.watches.remove,
    setWatches: inspection.watches.replace,
    setBreakpoints: breakpoints.set,
    toggleBreakpoint: breakpoints.toggle,
    clearBreakpoints: breakpoints.clear,
    /** Load scripts again because the user asked. */
    reloadScripts: () => reloadMinecraft('reload'),
    /** Everything the packs contain. Minecraft leaves the world and opens it again. */
    reloadWorld: () => reloadMinecraft('reload all'),
    onBuildSucceeded,
    submitConsole,
    clearConsole: console.clear,
    log,
    showError,
    dismissError: () => session.setError(''),
    revealOutput,
    openLocation,
    /** Ends the session for good, when the window closes. */
    destroy() {
      void connection.dispose()
      session.close()
    }
  }
}
export type ScriptDebugger = ReturnType<typeof createScriptDebugger>
