import { createMemo } from '@solidjs/signals'

import { trackKeybinds } from '../../../app/utils/actions'
import { debuggerShortcuts } from '../../../app/workbench/debugger/debuggerActions'
import type { ScriptDebugger } from '../../../app/workbench/debugger/scriptDebugger'
import type { DebuggerCommands, DebuggerSnapshot } from '../../output/debuggerContracts'
import type { OutputScope } from './scope'

/** Minecraft on this computer, which live reload, the debugger and Performance share. */
export type MinecraftLink = {
  state: () => DebuggerSnapshot['minecraft']
  setUp: () => Promise<void>
  unlock: (passcode: string) => void
}

export function useOutputDebugger(
  debug: ScriptDebugger,
  scope: OutputScope,
  minecraft: MinecraftLink
) {
  const inspection = debug.inspectionRevision
  const shortcuts = createMemo(() => {
    trackKeybinds()
    return debuggerShortcuts()
  })
  const state: DebuggerSnapshot = {
    get mode() {
      return debug.mode()
    },
    get host() {
      return debug.host()
    },
    get port() {
      return debug.port()
    },
    get buildFirst() {
      return debug.buildFirst()
    },
    get connectHost() {
      return debug.connectHost()
    },
    get bindHost() {
      return debug.bindHost()
    },
    get pauseOnExceptions() {
      return debug.pauseOnExceptions()
    },
    get breakpointsActive() {
      return debug.breakpointsActive()
    },
    get target() {
      return debug.target()
    },
    get passcode() {
      return debug.passcode()
    },
    get peerConfirmed() {
      return debug.peerConfirmed()
    },
    get available() {
      return debug.available()
    },
    get status() {
      return debug.status()
    },
    get statusLabel() {
      return debug.statusLabel()
    },
    get connected() {
      return debug.connected()
    },
    get sessionId() {
      return debug.sessionId()
    },
    get inspection() {
      return inspection()
    },
    get error() {
      return debug.error()
    },
    get warnings() {
      return debug.warnings()
    },
    get modules() {
      return debug.modules()
    },
    get plugins() {
      return debug.plugins()
    },
    get requiresPasscode() {
      return debug.requiresPasscode()
    },
    get peerAddress() {
      return debug.peerAddress()
    },
    get peerTrusted() {
      return debug.peerTrusted()
    },
    get link() {
      return debug.link()
    },
    get loadedPacks() {
      return debug.loadedPacks()
    },
    get needsRejoin() {
      return debug.needsRejoin()
    },
    get minecraft() {
      return minecraft.state()
    },
    get lanAddress() {
      return debug.lanAddress()
    },
    get configurationBusy() {
      return debug.configurationBusy()
    },
    get configured() {
      return debug.configured()
    },
    get mappingCount() {
      return debug.mappingCount()
    },
    get lastBuildFailed() {
      return debug.lastBuildFailed()
    },
    get listenCommand() {
      return debug.listenCommand()
    },
    get remoteCommand() {
      return debug.remoteCommand()
    },
    get frames() {
      return debug.frames()
    },
    get selectedFrame() {
      return debug.selectedFrame()
    },
    get scopes() {
      return debug.scopes()
    },
    get inspecting() {
      return debug.inspecting()
    },
    get children() {
      return debug.children()
    },
    get childErrors() {
      return debug.childErrors()
    },
    get shortcuts() {
      return shortcuts()
    },
    get watches() {
      return debug.watches()
    },
    get watchResults() {
      return debug.watchResults()
    },
    get breakpoints() {
      return debug.breakpoints()
    },
    get verified() {
      return debug.verified()
    },
    get breakpointMessages() {
      return debug.breakpointMessages()
    },
    get output() {
      return debug.output()
    },
    get history() {
      return debug.history()
    }
  }
  const run = (ticket: number, operation: () => unknown) =>
    scope.run(ticket, () => (debug.available() ? operation() : undefined))
  const session = (ticket: number, id: string | null, operation: () => unknown) =>
    run(ticket, () => (id === debug.snapshot().sessionId ? operation() : undefined))
  const commands: DebuggerCommands = {
    async performance(request) {
      const { tauriServiceRequest } = await import('@salpland/ide-runtime/desktop')
      const result = await tauriServiceRequest({ domain: 'debugger', request })
      if (result.type === 'diagnostics') return result
      throw new Error('Unexpected diagnostics response')
    },
    setUpMinecraft: () => minecraft.setUp(),
    unlockMinecraft: passcode => minecraft.unlock(passcode),
    settings: (ticket, patch) =>
      run(ticket, () => {
        const accepted: Parameters<typeof debug.configureSettings>[0] = {}
        for (const key of ['pauseOnExceptions', 'breakpointsActive'] as const)
          if (typeof patch[key] === 'boolean') accepted[key] = patch[key]
        if (debug.snapshot().status === 'idle') {
          if (patch.mode === 'listen' || patch.mode === 'attach') accepted.mode = patch.mode
          if (patch.bindHost === '127.0.0.1' || patch.bindHost === '0.0.0.0')
            accepted.bindHost = patch.bindHost
          if (
            patch.port !== undefined &&
            Number.isInteger(patch.port) &&
            patch.port > 0 &&
            patch.port <= 65535
          )
            accepted.port = patch.port
          for (const key of ['host', 'connectHost'] as const)
            if (typeof patch[key] === 'string') accepted[key] = patch[key]
          if (typeof patch.buildFirst === 'boolean') accepted.buildFirst = patch.buildFirst
        }
        debug.configureSettings(accepted)
      }),
    configure: (ticket, id, patch) =>
      session(ticket, id, () => {
        const current = debug.snapshot()
        // Before connecting, only the pack can be chosen.
        if (current.status === 'idle') {
          if (current.modules.some(module => module.moduleUuid === patch.target))
            debug.applyConfiguration({ target: patch.target! })
          return
        }
        if (current.status !== 'configuring' || current.configurationBusy || current.configured)
          return
        const accepted: Parameters<typeof debug.applyConfiguration>[0] = {}
        if (
          typeof patch.target === 'string' &&
          current.plugins.some(plugin => plugin.moduleUuid === patch.target)
        )
          accepted.target = patch.target
        if (typeof patch.passcode === 'string') accepted.passcode = patch.passcode
        if (typeof patch.peerConfirmed === 'boolean') accepted.peerConfirmed = patch.peerConfirmed
        debug.applyConfiguration(accepted)
      }),
    start: ticket =>
      run(ticket, () => (debug.snapshot().status === 'idle' ? debug.start() : undefined)),
    stop: (ticket, id) => session(ticket, id, () => debug.dispose()),
    rejoinWorld: (ticket, id) => session(ticket, id, () => debug.rejoinWorld()),
    debugLoadedPack: (ticket, id, moduleUuid) =>
      session(ticket, id, () => debug.debugLoadedPack(moduleUuid)),
    finishConfiguration: (ticket, id) => session(ticket, id, () => debug.configure()),
    control: (ticket, id, action) => session(ticket, id, () => debug.control(action)),
    reload: (ticket, id) => session(ticket, id, () => debug.reloadScripts()),
    reloadWorld: (ticket, id) => session(ticket, id, () => debug.reloadWorld()),
    selectFrame: (ticket, version, id) =>
      run(ticket, () => {
        const current = debug.snapshot(),
          frame = current.frames.find(frame => frame.id === id)
        if (version === current.inspectionVersion && current.status === 'paused' && frame)
          return debug.selectFrame(frame)
      }),
    loadChildren: (ticket, version, reference) =>
      run(ticket, () => {
        const current = debug.snapshot()
        return version === current.inspectionVersion && current.status === 'paused'
          ? debug.loadChildren(reference)
          : undefined
      }),
    addWatch: (ticket, expression) => run(ticket, () => debug.addWatch(expression)),
    removeWatch: (ticket, expression) => run(ticket, () => debug.removeWatch(expression)),
    removeBreakpoint: (ticket, path, line) =>
      run(ticket, () =>
        debug.setBreakpoints(
          path,
          (debug.snapshot().breakpoints[path] ?? []).filter(entry => entry !== line)
        )
      ),
    clearBreakpoints: ticket => run(ticket, () => debug.clearBreakpoints()),
    clearConsole: ticket => run(ticket, () => debug.clearConsole()),
    submit: (ticket, id, text) =>
      session(ticket, id, () =>
        ['running', 'paused'].includes(debug.snapshot().status)
          ? debug.submitConsole(text)
          : undefined
      ),
    openLocation: (ticket, path, line, column) =>
      run(ticket, () => debug.openLocation(path, line, column)),
    revealOutput: (ticket, path) =>
      run(ticket, () =>
        debug.snapshot().modules.some(module => module.outputPath === path)
          ? debug.revealOutput(path)
          : undefined
      ),
    dismissError: ticket => run(ticket, () => debug.applyState({ error: '' }))
  }
  return { state, commands }
}
