import type {
  DebuggerRequest,
  DebuggerResponse,
  MinecraftLinkState
} from '@salplabs/ide-runtime/protocol'
import type { Breakpoints } from './breakpoints'
import type { ConnectionSettings } from './connectionSettings'
import type { DebuggerConsole } from './debuggerConsole'
import type { DebuggerSession } from './debuggerSession'
import { createValues } from './debuggerValues'
import type { ScriptTarget } from './scriptTarget'

type Attached = Extract<DebuggerResponse, { type: 'attached' }>
type Waiting = Extract<DebuggerResponse, { type: 'waiting' }>

type DebuggerConfigurationPatch = {
  target?: string
  passcode?: string
  peerConfirmed?: boolean
}

const POLL_WAIT_MS = 1500

/**
 * Finds Minecraft, configures the session and reads its events until one side leaves:
 *
 * ```text
 * start ─▶ listen ─▶ attached ─▶ configure ─▶ poll ─▶ dispose
 *            ▲                                  │
 *            └───── Minecraft left the world ◀──┘
 * ```
 *
 * With `attach`, Salp connects to Minecraft, and a session that ends isn't continued.
 */
export function createMinecraftConnection(options: {
  session: DebuggerSession
  settings: ConnectionSettings
  target: ScriptTarget
  breakpoints: Breakpoints
  console: DebuggerConsole
  build(): Promise<void>
  /** Handles what scripts and the service report. */
  onEvent(event: Record<string, unknown>, epoch: number): Promise<void> | void
  /** The scripts that were debugged are gone, and with them where they were paused. */
  onLeft(): void
}) {
  const { session, settings, target, breakpoints } = options
  const { log } = options.console
  const values = createValues({
    passcode: '',
    requiresPasscode: false,
    peerAddress: '',
    peerTrusted: false,
    /** What Salp waits for while Minecraft isn't attached. */
    link: null as MinecraftLinkState | null,
    /** Debugging this pack takes joining the world again, which the user decides. */
    needsRejoin: false,
    lastBuildFailed: false
  })
  const { now } = values
  const { send } = session
  let timer: ReturnType<typeof setTimeout> | undefined
  /** What the service offers to join the world again, so its next connection debugs this pack. */
  let offer: string | null = null
  /** The offer that the user accepted. */
  let rejoin: string | null = null

  const isListening = () => settings.values.now.mode === 'listen'
  const detach = (sessionId: string) => send({ type: 'detach', sessionId })

  async function start() {
    const disconnect = dispose()
    const epoch = session.epoch()
    await disconnect
    if (!session.isCurrent(epoch)) return
    session.setError('')
    target.values.set({ warnings: [] })
    try {
      settings.validate()
      if (settings.values.now.buildFirst) await build(epoch)
      if (!session.isCurrent(epoch)) return
      await target.refreshProject()
      if (!session.isCurrent(epoch)) return
      if (!target.values.now.modules.length)
        throw new Error(
          'This project has no script module. Add a "script" module to your behavior pack manifest first.'
        )
      // The mode can change before the answer arrives.
      const isJoining = isListening()
      const response = (await send(isJoining ? joinRequest() : attachRequest())) as
        | Attached
        | Waiting
      if (!session.isCurrent(epoch)) {
        await detach(response.sessionId)
        return
      }
      if (isJoining) await onJoined(response, epoch)
      else await onAttached(response as Attached, epoch)
    } catch (error) {
      await abandon(epoch, error)
    }
  }

  async function build(epoch: number) {
    session.enter({ kind: 'building' })
    values.set({ lastBuildFailed: false })
    try {
      await options.build()
    } catch (error) {
      if (session.isCurrent(epoch)) values.set({ lastBuildFailed: true })
      throw error
    }
  }

  /** Ends the session because of `error`, unless another one has started. */
  async function abandon(epoch: number, error: unknown) {
    if (!session.isCurrent(epoch)) return
    session.fail(epoch, error)
    await dispose()
  }

  const attachRequest = (): DebuggerRequest => ({
    type: 'attach',
    host: settings.values.now.host.trim(),
    port: Number(settings.values.now.port),
    targetModuleUuid: target.values.now.target || null,
    passcode: null
  })

  const joinRequest = (): DebuggerRequest => ({
    type: 'join',
    sessionId: session.sessionIdNow(),
    targetModuleUuids: target.uuids(),
    remote: settings.values.now.bindHost === '0.0.0.0',
    rejoin
  })

  async function waitForMinecraft(epoch: number) {
    const request = joinRequest()
    rejoin = null
    try {
      const response = (await send(request)) as Attached | Waiting
      if (session.isCurrent(epoch)) await onJoined(response, epoch)
    } catch (error) {
      await abandon(epoch, error)
    }
  }

  async function onJoined(response: Attached | Waiting, epoch: number) {
    const { sessionId } = response
    if (session.phaseNow().kind !== 'listening') session.enter({ kind: 'listening', sessionId })
    if (response.type === 'attached') {
      await onAttached(response, epoch)
      return
    }
    offer = response.rejoinOffer
    values.set({ link: response.link, needsRejoin: !!offer && !rejoin })
    target.values.set({ loadedPacks: response.loadedPacks })
    timer = setTimeout(() => void waitForMinecraft(epoch), 50)
  }

  async function onAttached(response: Attached, epoch: number) {
    const { sessionId, configured = false } = response
    session.enter({ kind: 'connecting', sessionId })
    session.enter({
      kind: 'configuring',
      sessionId,
      configured,
      flight: null,
      peerConfirmed: false
    })
    values.set({
      requiresPasscode: response.requiresPasscode ?? false,
      peerAddress: response.peerAddress ?? '',
      peerTrusted: response.loopback ?? false,
      link: null,
      needsRejoin: false
    })
    try {
      target.match(response.plugins ?? [], response.targetModuleUuid ?? null)
    } catch (error) {
      await abandon(epoch, error)
      return
    }
    if (configured || (target.values.now.target && !now.requiresPasscode)) await configure()
  }

  function applyConfiguration({
    target: chosen,
    passcode,
    peerConfirmed
  }: DebuggerConfigurationPatch) {
    if (chosen !== undefined) target.choose(chosen)
    if (passcode !== undefined) values.set({ passcode })
    if (peerConfirmed !== undefined) session.updateConfiguration({ peerConfirmed })
  }

  /** Apply optional pack/passcode patch, then finish configuration into a running session. */
  async function configure(patch: DebuggerConfigurationPatch = {}) {
    applyConfiguration(patch)
    const epoch = session.epoch()
    const phase = session.phaseNow()
    if (phase.kind !== 'configuring' || phase.flight === epoch) return
    const { sessionId, configured, peerConfirmed } = phase
    const targetModuleUuid = target.values.now.target
    if (!configured && now.requiresPasscode && !now.peerTrusted && !peerConfirmed) {
      session.setError(
        'Confirm that the connected address belongs to Minecraft before sending the passcode.'
      )
      return
    }
    if (!targetModuleUuid) {
      session.setError('Choose the script pack to debug.')
      return
    }
    session.updateConfiguration({ flight: epoch })
    session.setError('')
    try {
      if (!configured)
        await send({
          type: 'configure',
          sessionId,
          targetModuleUuid,
          passcode: now.passcode || null,
          confirmedPeerAddress: peerConfirmed ? now.peerAddress : null
        })
      if (!session.isCurrent(epoch)) return
      session.updateConfiguration({ configured: true })
      values.set({ passcode: '' })
      await target.loadSources()
      if (!session.isCurrent(epoch)) return
      await breakpoints.syncAll()
      if (!session.isCurrent(epoch)) return
      if (settings.values.now.pauseOnExceptions)
        await send({ type: 'setPauseOnExceptions', sessionId, enabled: true })
      if (!session.isCurrent(epoch)) return
      await session.command('resume')
      if (!session.isCurrent(epoch)) return
      session.enter({ kind: 'running', sessionId })
      session.setError('')
      log('system', `Connected to ${target.nameNow()} in Minecraft (${now.peerAddress}).`)
      void poll(epoch)
    } catch (error) {
      session.fail(epoch, error)
      if (await hasLeft(epoch)) waitAgain()
    } finally {
      const phase = session.phaseNow()
      if (phase.kind === 'configuring' && phase.flight === epoch)
        session.updateConfiguration({ flight: null })
    }
  }

  /** Whether a failure in listen mode came from Minecraft disconnecting. */
  async function hasLeft(epoch: number) {
    const sessionId = session.sessionIdNow()
    if (!isListening() || !sessionId || !session.isCurrent(epoch)) return false
    try {
      const response = (await send({ type: 'poll', sessionId, waitMs: 0 })) as {
        connected: boolean
      }
      return session.isCurrent(epoch) && !response.connected
    } catch {
      return false
    }
  }

  async function poll(epoch: number) {
    const sessionId = session.sessionIdNow()
    if (!sessionId || !session.isCurrent(epoch)) return
    try {
      const response = (await send({ type: 'poll', sessionId, waitMs: POLL_WAIT_MS })) as {
        connected: boolean
        events: Record<string, unknown>[]
      }
      if (!session.isCurrent(epoch)) return
      for (const envelope of response.events) {
        const handled = options.onEvent(
          (envelope.event ?? envelope) as Record<string, unknown>,
          epoch
        )
        if (!handled) continue
        await handled
        if (!session.isCurrent(epoch)) return
      }
      if (!response.connected && isListening()) {
        log('system', 'Minecraft left the world. Debugging goes on when it connects again.')
        waitAgain()
        return
      }
      if (!response.connected) {
        log('system', 'Debugger disconnected. Start debugging again to reconnect.')
        await dispose()
        return
      }
    } catch (error) {
      await abandon(epoch, error)
      return
    }
    if (session.isCurrent(epoch)) timer = setTimeout(() => void poll(epoch), 0)
  }

  /** Follow the same session once Minecraft connects again; breakpoints and watches stay. */
  function waitAgain() {
    const sessionId = session.sessionIdNow()
    if (!sessionId) return
    const epoch = session.nextEpoch()
    clearTimeout(timer)
    session.enter({ kind: 'listening', sessionId })
    target.values.set({ mappingCount: 0 })
    breakpoints.forgetVerified()
    options.onLeft()
    void waitForMinecraft(epoch)
  }

  /**
   * Ends the session. Breakpoints, console and watches survive for the next run, and a game that
   * connected to Salp stays connected for live reload.
   */
  async function dispose() {
    const sessionId = session.sessionIdNow()
    session.enter({ kind: 'idle' })
    const epoch = session.nextEpoch()
    // Consent is for the session that asked, not the next one.
    rejoin = null
    offer = null
    clearTimeout(timer)
    target.reset()
    values.set({
      passcode: '',
      requiresPasscode: false,
      peerAddress: '',
      peerTrusted: false,
      link: null,
      needsRejoin: false
    })
    breakpoints.forgetVerified()
    options.onLeft()
    if (!sessionId) return
    try {
      await detach(sessionId)
    } catch (error) {
      session.fail(epoch, error)
    }
  }

  return {
    values,
    start,
    configure,
    applyConfiguration,
    dispose,
    /** The user lets the world be joined again, so its next connection debugs this pack. */
    rejoinWorld() {
      if (!now.needsRejoin) return
      rejoin = offer
      values.set({ needsRejoin: false })
    }
  }
}
