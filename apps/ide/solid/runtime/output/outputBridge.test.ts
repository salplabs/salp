import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { $PROXY, createSignal, createStore, reconcile, runWithOwner } from '@solidjs/signals'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salpland/ide-runtime/browser/shell'
import type { PanelHost } from '../../../app/components/panel/panelHost'
import type { ProblemDiagnostic } from '../../../app/utils/problems'
import { groupProblems } from '../../../app/utils/problems'
import { initialBuildState } from '../../../app/utils/buildState'
import { createScriptDebugger } from '../../../app/workbench/debugger/scriptDebugger'
import type { BdsLogEntry } from '../../../app/composables/useBdsServer'
import type { LanguageServiceLogEntry } from '../../../app/composables/useLanguageService'
import type { BuildState } from '../../../app/composables/useBuildSession'
import { useTerminalSessions } from '../../../app/composables/useTerminalSessions'
import { useWorkbenchOutput } from './index'

const native = vi.hoisted(() => ({
  write: vi.fn(async () => {}),
  interrupt: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  create: vi.fn()
}))
vi.mock('@salpland/ide-runtime/desktop', () => ({ openNativeTerminalSession: native.create }))
const scopes: ReturnType<typeof createLifetime>[] = []
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.dispose()
  vi.clearAllMocks()
})
function fixture() {
  const scope = createLifetime()
  scopes.push(scope)
  native.create.mockResolvedValue({
    sessionId: 'terminal-one',
    shell: 'zsh',
    cwd: '/project',
    cwdProbe: 'pwd',
    write: native.write,
    interrupt: native.interrupt,
    close: native.close
  })
  return scope.run(() => {
    const project = createTestProjectWorkspace<OpenedProject | null>({
      id: 'one',
      origin: 'native',
      locationKey: '/project'
    } as OpenedProject)
    const terminal = useTerminalSessions(project)
    const debug = createScriptDebugger(
      vi.fn(async () => ({ value: [] })),
      vi.fn(),
      { project: () => null, build: async () => {} }
    )
    const initial: BuildState = {
      ...initialBuildState(),
      stats: null,
      diagnostics: [],
      overwrite: null
    }
    let acceptedBuild = { state: initial, elapsedMs: 0, isBuilding: false, dirtyCount: 0 }
    const [buildState, publishBuild] = createStore(structuredClone(acceptedBuild))
    const setBuild = (edit: (draft: typeof acceptedBuild) => void) => {
      const next = structuredClone(acceptedBuild)
      edit(next)
      acceptedBuild = next
      runWithOwner(null, () => publishBuild(reconcile(next)))
    }
    const build = {
      get state() {
        return buildState.state
      },
      get elapsedMs() {
        return buildState.elapsedMs
      },
      get isBuilding() {
        return buildState.isBuilding
      },
      get dirtyCount() {
        return buildState.dirtyCount
      },
      snapshot: () => acceptedBuild,
      run: vi.fn(),
      clear: vi.fn(),
      cancel: vi.fn()
    }
    const entries = createSignal(new Map<string, readonly ProblemDiagnostic[]>())
    const lintFix = vi.fn(),
      openFile = vi.fn(),
      importLog = vi.fn(async () => {})
    const host: PanelHost = {
      projectOpen: true,
      resolveFileIcon: vi.fn(() => ({ icon: 'file', color: 'green' })),
      openFile,
      revealInExplorer: vi.fn(),
      build,
      openDiagnostic: vi.fn(),
      diagnostics: {
        get problems() {
          return entries[0]()
        },
        applyLintFix: lintFix,
        contentLog: {
          rawText: '',
          paths: ['/logs/a.log'],
          path: null,
          selectedPath: null,
          error: null,
          truncated: false,
          following: true,
          native: true,
          select: vi.fn(),
          clear: vi.fn(),
          importLog,
          toggleFollowing: vi.fn()
        }
      },
      terminal: {
        available: true,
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
        create: () => {
          void terminal.createSession()
        },
        select: terminal.selectSession,
        rename: terminal.renameSession,
        close: id => {
          void terminal.closeSession(id)
        },
        clear: terminal.clearSession,
        send: text => {
          void terminal.sendCommand(text)
        },
        write: text => {
          void terminal.writeRaw(text)
        },
        interrupt: () => {
          void terminal.interruptSession()
        }
      },
      language: {
        status: 'ready',
        error: null,
        log: [],
        problems: new Map(),
        indexing: null,
        restart: vi.fn(),
        copyReport: vi.fn(),
        clearLog: vi.fn()
      },
      server: {
        available: true,
        status: null,
        settings: null,
        versions: null,
        log: [],
        pending: null,
        error: null,
        start: vi.fn(),
        stop: vi.fn(),
        restart: vi.fn(),
        acceptEula: vi.fn(),
        openEula: vi.fn(),
        openLocalNetworkSettings: vi.fn(),
        openSettings: vi.fn(),
        manageWorlds: vi.fn(),
        command: vi.fn(),
        clearLog: vi.fn(),
        updateSettings: vi.fn(),
        loadVersions: vi.fn()
      }
    }
    const serverLog = createSignal<readonly BdsLogEntry[]>([])
    const languageLog = createSignal<readonly LanguageServiceLogEntry[]>([])
    Object.defineProperty(host.server, 'log', { get: serverLog[0] })
    Object.defineProperty(host.language, 'log', { get: languageLog[0] })
    const reportError = vi.fn()
    const bridge = useWorkbenchOutput({
      minecraft: {
        state: () => ({
          link: null,
          setup: null,
          games: [],
          connected: false,
          reloadWaits: false,
          error: null
        }),
        setUp: async () => {},
        unlock: () => {}
      },
      host,
      debugger: debug,
      owner: project.project,
      currentOwner: project.currentProject,
      reportError,
      tick: () => 0
    })
    return {
      bridge,
      host,
      build,
      setBuild,
      debug,
      terminal,
      project,
      entries,
      lintFix,
      openFile,
      importLog,
      reportError,
      serverLog,
      languageLog,
      scope
    }
  })!
}
describe('native output bridge', () => {
  it('shares logged lines with the snapshot and copies no server state for a new line', async () => {
    const f = fixture()
    f.host.server.settings = { port: 19132 } as NonNullable<PanelHost['server']['settings']>
    const line = Object.freeze({ seq: 1, text: 'Server started.', level: 'info' as const })
    f.serverLog[1]([line])
    await whenSettled()
    const before = f.bridge.snapshot()
    expect(before.server.log[0]).toBe(line)

    f.serverLog[1]([line, Object.freeze({ seq: 2, text: 'Player joined.', level: 'info' })])
    await whenSettled()
    const after = f.bridge.snapshot()
    expect(after.server.log.map(entry => entry.seq)).toEqual([1, 2])
    expect(after.server.log[0]).toBe(line)
    expect(after.server.settings).toBe(before.server.settings)
    expect(after.language).toBe(before.language)

    const event = Object.freeze({ id: 1, time: 0, level: 'info' as const, message: 'Connected' })
    f.languageLog[1]([event])
    await whenSettled()
    expect(f.bridge.snapshot().language.log[0]).toBe(event)
    expect(f.bridge.snapshot().server).toBe(after.server)
  })
  it('uses the canonical terminal owner and rejects stale project/retired commands', async () => {
    const f = fixture()
    await f.terminal.createSession()
    await whenSettled()
    const ticket = f.bridge.snapshot().revision
    const commands = f.bridge.commands
    commands.server.manageWorlds(ticket)
    expect(f.host.server.manageWorlds).toHaveBeenCalledOnce()
    commands.terminal.send(ticket, 'missing', 'wrong')
    commands.terminal.send(ticket, 'terminal-one', 'echo hello')
    await whenSettled()
    expect(native.write).toHaveBeenCalledExactlyOnceWith('echo hello\npwd\n')
    expect(f.bridge.snapshot().terminal.sessions[0]!.output).toContain('$ echo hello')
    commands.terminal.write(ticket, 'terminal-one', '\u0003')
    await whenSettled()
    expect(native.write).toHaveBeenLastCalledWith('\u0003')
    commands.terminal.interrupt(ticket, 'missing')
    commands.terminal.interrupt(ticket, 'terminal-one')
    await whenSettled()
    expect(native.interrupt).toHaveBeenCalledOnce()
    expect(Reflect.get(f.bridge.snapshot().terminal.sessions[0]!, $PROXY)).toBeUndefined()
    commands.terminal.rename(ticket, 'terminal-one', 'Build shell')
    await whenSettled()
    expect(f.bridge.snapshot().terminal.sessions[0]!.label).toBe('Build shell')
    commands.terminal.clear(ticket, 'terminal-one')
    await whenSettled()
    expect(f.bridge.snapshot().terminal.sessions[0]!.output).toBe('')
    commands.terminal.close(ticket, 'terminal-one')
    await vi.waitFor(() => expect(f.terminal.sessions[0]()).toHaveLength(0))
    expect(native.close).toHaveBeenCalledOnce()
    f.project.select(previous => ({ ...previous!, id: 'replacement' }))
    commands.build.run(ticket)
    commands.server.manageWorlds(ticket)
    expect(f.host.server.manageWorlds).toHaveBeenCalledOnce()
    const writesBeforeStale = native.write.mock.calls.length
    commands.terminal.send(ticket, 'terminal-one', 'stale')
    expect(f.build.run).not.toHaveBeenCalled()
    expect(native.write).toHaveBeenCalledTimes(writesBeforeStale)
    await whenSettled()
    const next = f.bridge.snapshot().revision
    commands.build.run(next)
    expect(f.build.run).toHaveBeenCalledOnce()
    f.scope.dispose()
    commands.build.run(next)
    expect(f.build.run).toHaveBeenCalledOnce()
  })
  it('admits only current lint fixes, and keeps log imports in the existing owner', async () => {
    const f = fixture()
    const lint = {
      rule: 'todo/no-todo',
      category: 'plugin' as const,
      severity: 'warning' as const,
      path: 'BP/a.txt',
      message: 'Remove TODO',
      fixes: [{ title: 'Replace TODO', safe: true, edits: [] }]
    }
    f.entries[1](
      () =>
        new Map([['BP/a.txt', [{ provider: 'lint', severity: 2, message: lint.message, lint }]]])
    )
    await whenSettled()
    const ticket = f.bridge.snapshot().revision
    const item = groupProblems(new Map(f.bridge.snapshot().problems.entries))[0]!.items[0]!
    f.bridge.commands.problems.fix(ticket, 'BP/a.txt', item, 'Forged fix')
    expect(f.lintFix).not.toHaveBeenCalled()
    f.bridge.commands.problems.fix(ticket, 'BP/a.txt', item, 'Replace TODO')
    expect(f.lintFix).toHaveBeenCalledExactlyOnceWith(lint, 'Replace TODO')
    f.entries[1](() => new Map())
    await whenSettled()
    f.bridge.commands.problems.fix(ticket, 'BP/a.txt', item, 'Replace TODO')
    f.bridge.commands.problems.open(ticket, 'BP/a.txt', item)
    expect(f.lintFix).toHaveBeenCalledOnce()
    expect(f.openFile).not.toHaveBeenCalled()
    const file = new File(['[error] problem'], 'ContentLog.txt')
    f.bridge.commands.problems.importLog(ticket, file)
    expect(f.importLog).toHaveBeenCalledWith(file)
  })
  it('checks real debugger inspection/session identity and does not create a second debugger', async () => {
    const f = fixture()
    const frame = { id: 1, name: 'tick', filename: 'BP/main.ts', line: 7, column: 1 }
    // Session identity comes from the debugger's phase machine, so stand in for a live paused session.
    const real = f.debug.snapshot.bind(f.debug)
    const live = {
      status: 'paused' as const,
      sessionId: 'original-session',
      frames: [frame],
      inspectionVersion: 0
    }
    vi.spyOn(f.debug, 'snapshot').mockImplementation(() => ({ ...real(), ...live }))
    await whenSettled()
    const select = vi.spyOn(f.debug, 'selectFrame').mockResolvedValue(undefined)
    const stop = vi.spyOn(f.debug, 'dispose').mockResolvedValue(undefined)
    const ticket = f.bridge.snapshot().revision
    const inspection = f.bridge.snapshot().debugger.inspection
    f.bridge.commands.debugger.selectFrame(ticket, inspection, frame.id)
    expect(select).toHaveBeenCalledWith(frame)
    live.inspectionVersion++
    f.bridge.commands.debugger.selectFrame(ticket, inspection, frame.id)
    expect(select).toHaveBeenCalledOnce()
    live.sessionId = 'replacement-session'
    f.bridge.commands.debugger.stop(ticket, 'original-session')
    expect(stop).not.toHaveBeenCalled()
    f.bridge.commands.debugger.stop(ticket, 'replacement-session')
    expect(stop).toHaveBeenCalledOnce()
    f.bridge.commands.debugger.settings(ticket, { port: 0, mode: 'attach' })
    expect(f.debug.port()).toBe(19144)
    expect(f.debug.mode()).toBe('listen')
    await whenSettled()
    expect(f.reportError).not.toHaveBeenCalled()
  })
  it('rejects busy build mutations and ignores duplicate mounted icon requests', async () => {
    const f = fixture(),
      ticket = f.bridge.snapshot().revision
    f.setBuild(draft => {
      draft.isBuilding = true
    })
    f.bridge.commands.build.run(ticket)
    f.bridge.commands.build.clear(ticket)
    f.bridge.commands.build.cancel(ticket)
    expect(f.build.run).not.toHaveBeenCalled()
    expect(f.build.clear).not.toHaveBeenCalled()
    expect(f.build.cancel).toHaveBeenCalledOnce()
    const diagnostic = {
      kind: 'salpDiagnostic' as const,
      path: 'BP/first.json',
      line: 3,
      message: 'Invalid JSON'
    }
    f.setBuild(draft => {
      draft.state.diagnostics = [diagnostic]
    })
    f.bridge.commands.build.openDiagnostic(ticket, diagnostic)
    expect(f.host.openDiagnostic).toHaveBeenCalledOnce()
    f.setBuild(draft => {
      draft.state.diagnostics = [{ ...diagnostic, path: 'BP/replacement.json' }]
    })
    f.bridge.commands.build.openDiagnostic(ticket, diagnostic)
    expect(f.host.openDiagnostic).toHaveBeenCalledOnce()
    f.bridge.commands.requestIcon(ticket, 'BP/a.json')
    f.bridge.commands.requestIcon(ticket, 'BP/a.json')
    await whenSettled()
    expect(f.bridge.snapshot().fileIcons['BP/a.json']).toEqual({ icon: 'file', color: 'green' })
    expect(f.host.resolveFileIcon).toHaveBeenCalledOnce()
  })
})
