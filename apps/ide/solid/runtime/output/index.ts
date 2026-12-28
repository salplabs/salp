import {
  BUILT_IN_PROFILES,
  DEFAULT_PROFILE,
  offeredProfiles,
  profileDescription
} from '~/shared/buildProfiles'
import { createEffect, createMemo } from '@solidjs/signals'

import type { PanelHost } from '../../../app/components/panel/panelHost'
import type { ScriptDebugger } from '../../../app/workbench/debugger/scriptDebugger'
import type { NativeOutputCommands, NativeOutputSnapshot } from '../../output/contracts'
import { createFileIcons } from '../fileIcons'
import { createOutputScope, outputData } from './scope'
import { useOutputDebugger, type MinecraftLink } from './debuggerBridge'
import { useOutputProblems } from './problemsBridge'
import { writeClipboardText } from '@salpland/ui'
/** One adapter over the existing five panel owners; no native service is started here. */
export function useWorkbenchOutput(options: {
  host: PanelHost
  debugger: ScriptDebugger
  minecraft: MinecraftLink
  owner: () => unknown
  currentOwner?: () => unknown
  reportError: (cause: unknown) => void
  tick: () => number
}) {
  const { host } = options
  const scope = createOutputScope(options.owner, options.reportError, options.currentOwner)
  const debuggerBridge = useOutputDebugger(options.debugger, scope, options.minecraft)
  const problems = useOutputProblems(host, scope)
  const fileIcons = createFileIcons(path => {
    const { icon, color } = host.resolveFileIcon(path)
    return { icon, color: color ?? undefined }
  })
  {
    let initialized = false
    createEffect(
      () => scope.revision[0](),
      () => {
        if (!initialized) {
          initialized = true
          return
        }
        fileIcons.clear()
      }
    )
  }
  const buildState = createMemo(() => outputData(host.build.state))
  const build = createMemo(() => ({
    state: buildState(),
    elapsedMs: host.build.state.startedAt
      ? Math.max(0, (host.build.state.finishedAt ?? options.tick()) - host.build.state.startedAt)
      : 0,
    busy: host.build.isBuilding,
    dirtyCount: host.build.dirtyCount,
    available: host.projectOpen,
    profile: host.build.profile ?? DEFAULT_PROFILE,
    profiles: offeredProfiles(
      host.build.profiles ?? BUILT_IN_PROFILES,
      host.build.downloads ?? false,
      host.build.profile ?? DEFAULT_PROFILE
    ).map(profile => ({
      name: profile.name,
      description: profileDescription(profile, host.build.downloads)
    }))
  }))
  const terminal = createMemo(() => ({
    available: host.terminal.available,
    sessions: outputData([...host.terminal.sessions]),
    activeSessionId: host.terminal.activeSessionId,
    creating: host.terminal.creating,
    error: host.terminal.error
  }))
  // A server prints several lines a second: a new line must not copy the settings, and a
  // status change must not touch the log.
  const serverState = createMemo(() => ({
    available: host.server.available,
    status: outputData(host.server.status),
    settings: outputData(host.server.settings),
    versions: outputData(host.server.versions),
    pending: host.server.pending,
    error: host.server.error
  }))
  const server = createMemo(() => ({ ...serverState(), log: host.server.log }))
  const languageState = createMemo(() => ({
    status: host.language.status,
    error: host.language.error,
    indexing: outputData(host.language.indexing)
  }))
  const language = createMemo(() => ({ ...languageState(), log: host.language.log }))
  const snapshot = createMemo<NativeOutputSnapshot>(() => ({
    revision: scope.revision[0](),
    build: build(),
    terminal: terminal(),
    problems: problems.snapshot(),
    language: language(),
    debugger: debuggerBridge.snapshot(),
    server: server(),
    fileIcons: fileIcons.icons()
  }))
  const currentBuild = () =>
    host.build.snapshot?.() ?? { state: host.build.state, isBuilding: host.build.isBuilding }
  const terminalOperation = (ticket: number, id: string, operation: () => unknown) =>
    scope.run(ticket, () => {
      if (host.terminal.available && host.terminal.sessions.some(session => session.id === id))
        return operation()
    })
  const serverOperation = (ticket: number, operation: () => unknown) =>
    scope.run(ticket, () => {
      if (host.server.available) return operation()
    })
  const commands: NativeOutputCommands = {
    build: {
      run: ticket =>
        scope.run(ticket, () => {
          if (host.projectOpen && !currentBuild().isBuilding) host.build.run()
        }),
      cancel: ticket =>
        scope.run(ticket, () => {
          if (currentBuild().isBuilding) host.build.cancel()
        }),
      clear: ticket =>
        scope.run(ticket, () => {
          if (!currentBuild().isBuilding) host.build.clear()
        }),
      setProfile: (ticket, profile) =>
        scope.run(ticket, () => {
          if (host.projectOpen) host.build.setProfile?.(profile)
        }),
      openDiagnostic: (ticket, captured) =>
        scope.run(ticket, () => {
          const diagnostic = currentBuild().state.diagnostics.find(
            item =>
              item.path === captured.path &&
              item.line === captured.line &&
              item.column === captured.column &&
              item.message === captured.message
          )
          if (diagnostic?.path) return host.openDiagnostic(diagnostic)
        })
    },
    problems: problems.commands,
    language: {
      restart: ticket =>
        scope.run(ticket, () =>
          host.language.status !== 'connecting' && host.language.status !== 'recovering'
            ? host.language.restart()
            : undefined
        ),
      copyReport: ticket => scope.run(ticket, () => host.language.copyReport()),
      clear: ticket => scope.run(ticket, () => host.language.clearLog())
    },
    terminal: {
      create: ticket =>
        scope.run(ticket, () => {
          if (host.terminal.available && !host.terminal.creating) host.terminal.create()
        }),
      select: (ticket, id) => terminalOperation(ticket, id, () => host.terminal.select(id)),
      rename: (ticket, id, label) =>
        terminalOperation(ticket, id, () => {
          if (label.trim()) host.terminal.rename(id, label)
        }),
      close: (ticket, id) => terminalOperation(ticket, id, () => host.terminal.close(id)),
      clear: (ticket, id) => terminalOperation(ticket, id, () => host.terminal.clear(id)),
      send: (ticket, id, text) =>
        terminalOperation(ticket, id, () => {
          if (
            host.terminal.activeSessionId === id &&
            host.terminal.sessions.find(session => session.id === id)?.state === 'running' &&
            text.trim()
          )
            host.terminal.send(text)
        }),
      write: (ticket, id, text) =>
        terminalOperation(ticket, id, () => {
          if (
            host.terminal.activeSessionId === id &&
            host.terminal.sessions.find(session => session.id === id)?.state === 'running' &&
            text
          )
            host.terminal.write(text)
        }),
      interrupt: (ticket, id) =>
        terminalOperation(ticket, id, () => {
          if (
            host.terminal.activeSessionId === id &&
            host.terminal.sessions.find(session => session.id === id)?.state === 'running'
          )
            host.terminal.interrupt()
        })
    },
    debugger: debuggerBridge.commands,
    server: {
      start: ticket => serverOperation(ticket, () => host.server.start()),
      stop: ticket => serverOperation(ticket, () => host.server.stop()),
      restart: ticket => serverOperation(ticket, () => host.server.restart()),
      acceptEula: ticket => serverOperation(ticket, () => host.server.acceptEula()),
      openEula: ticket => scope.run(ticket, () => host.server.openEula()),
      openLocalNetworkSettings: ticket =>
        scope.run(ticket, () => host.server.openLocalNetworkSettings()),
      openSettings: ticket => scope.run(ticket, () => host.server.openSettings()),
      manageWorlds: ticket => serverOperation(ticket, () => host.server.manageWorlds()),
      command: (ticket, text) =>
        serverOperation(ticket, () => {
          if (text.trim()) host.server.command(text)
        }),
      clearLog: ticket => scope.run(ticket, () => host.server.clearLog())
    },
    openFile: (ticket, path, line, column) =>
      scope.run(ticket, () => {
        if (path) return host.openFile(path, line, column)
      }),
    reveal: (ticket, path) =>
      scope.run(ticket, () => {
        if (host.projectOpen && path) host.revealInExplorer(path)
      }),
    requestIcon: (ticket, path) => {
      if (scope.current(ticket) && path) fileIcons.request(path)
    },
    copy: async (ticket, text) => {
      if (!scope.current(ticket)) return false
      try {
        await writeClipboardText(text)
        return scope.current(ticket)
      } catch (cause) {
        if (scope.current(ticket)) options.reportError(cause)
        return false
      }
    }
  }
  return { snapshot, commands }
}
