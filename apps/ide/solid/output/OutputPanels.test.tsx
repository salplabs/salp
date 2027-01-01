import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createScriptDebugger } from '../../app/workbench/debugger/scriptDebugger'
import { initialBuildState } from '~/utils/buildState'
import { OutputPanels, preloadOutputs } from './OutputPanels'
import type { BdsStatus } from '@salplabs/ide-runtime/protocol'
import type { Output } from '../runtime/output'
import { LogViewport } from '@salplabs/ui'
import { parseContentLog } from '~/utils/contentLog'
import { groupProblems, problemRows, type ProblemDiagnostic } from '~/utils/problems'
import { problemsOf, ProblemTable } from '~/utils/problemTable'
import { problemMenu } from './problemMenus'
import { pickBrowserFile } from '~/utils/pickBrowserFile'

vi.mock('~/utils/pickBrowserFile', () => ({ pickBrowserFile: vi.fn(async () => null) }))
beforeAll(preloadOutputs)

function projectProblems(files: Iterable<[string, readonly ProblemDiagnostic[]]>) {
  const table = new ProblemTable()
  for (const [path, problems] of files)
    for (const source of ['lint', 'build', 'minecraft'] as const)
      table.set(
        source,
        path,
        problems.filter(problem => problem.provider === source)
      )
  return problemsOf(table)
}

function fixture() {
  const debug = createScriptDebugger(vi.fn(), vi.fn(), {
    project: () => null,
    build: async () => {}
  })
  const state = {
    build: {
      state: { ...initialBuildState(), stats: null, diagnostics: [], overwrite: null },
      isBuilding: false,
      dirtyCount: 2,
      elapsedMs: 0
    },
    problems: projectProblems([
      [
        'BP/a.json',
        [
          {
            provider: 'build',
            severity: 1,
            message: 'Build failure',
            range: { start: { line: 4, character: 2 }, end: { line: 4, character: 3 } }
          }
        ]
      ],
      ['', [{ provider: 'minecraft', severity: 2, message: 'Runtime failure', occurrences: 3 }]]
    ]),
    log: {
      otherPacks: new Map<string, readonly ProblemDiagnostic[]>(),
      showOther: false,
      rawText: '',
      paths: [] as string[],
      path: null,
      selectedPath: null as string | null,
      error: null,
      truncated: false,
      following: false,
      native: false
    },
    language: { status: 'error', error: 'Offline', log: [], indexing: null },
    terminal: {
      available: true,
      sessions: [
        {
          id: 'one',
          label: 'Terminal 1',
          shell: 'zsh',
          cwd: '/project',
          output: '\u001b[31mred output\u001b[0m',
          outputStart: 0,
          state: 'running',
          error: null
        }
      ],
      activeSessionId: 'one',
      creating: false,
      error: null
    },
    debugger: {
      ...debug.snapshot(),
      statusLabel: debug.statusLabel(),
      connected: debug.connected(),
      listenCommand: debug.listenCommand(),
      remoteCommand: debug.remoteCommand()
    },
    server: {
      available: true,
      status: {
        state: 'running',
        runtime: 'virtual-machine',
        eulaAccepted: true,
        localNetworkBlocked: false,
        needsRestart: false,
        installedVersion: '1.26.61.1',
        edition: 'stable',
        world: 'Salp Test World',
        addresses: ['192.168.1.20:19132'],
        logCursor: 2
      } as BdsStatus,
      log: [
        { seq: 0, text: '[INFO] Server started.', level: 'info' },
        { seq: 1, text: '[ERROR] Pack failed', level: 'error' }
      ],
      pending: null,
      error: null
    }
  }
  const commands = {
    openFile: vi.fn(),
    applyLintFix: vi.fn(),
    log: { select: vi.fn(), importLog: vi.fn(), toggleOther: vi.fn() },
    debugger: {
      configureSettings: vi.fn(),
      applyConfiguration: vi.fn(),
      configure: vi.fn(),
      control: vi.fn(),
      reloadWorld: vi.fn(),
      loadChildren: vi.fn(),
      submitConsole: vi.fn(),
      openLocation: vi.fn()
    },
    server: {
      acceptEula: vi.fn(),
      openEula: vi.fn(),
      openLocalNetworkSettings: vi.fn(),
      manageWorlds: vi.fn(),
      command: vi.fn()
    },
    setUp: vi.fn(async () => {}),
    unlock: vi.fn(async (_passcode: string) => {}),
    performance: vi.fn<Output['performance']>(),
    copy: vi.fn(async () => true)
  }
  return { state, commands }
}
type State = ReturnType<typeof fixture>['state']
type Commands = ReturnType<typeof fixture>['commands']

/** An object whose fields follow `read`, as getters or as accessors. */
const fields = (read: () => object, more: object, accessors = false) =>
  new Proxy(more, {
    get: (own, key) =>
      Reflect.get(own, key) ??
      (accessors ? () => Reflect.get(read(), key) : Reflect.get(read(), key))
  })
const outputOf = (state: () => State, commands: Commands, project: () => unknown = () => 1) =>
  ({
    host: {
      projectOpen: true,
      resolveFileIcon: () => ({ icon: 'file' }),
      openFile: commands.openFile,
      diagnostics: {
        get problems() {
          return state().problems
        },
        applyLintFix: commands.applyLintFix,
        contentLog: fields(() => state().log, commands.log)
      },
      build: fields(() => state().build, {}),
      language: fields(() => state().language, {}),
      terminal: fields(() => state().terminal, {}),
      server: fields(() => state().server, commands.server)
    },
    debugger: fields(() => state().debugger, commands.debugger, true),
    minecraft: {
      link: () => null,
      setup: () => 'needed',
      games: () => ['Minecraft'],
      connected: () => false,
      reloadWaits: () => false,
      error: () => null,
      setUp: commands.setUp,
      unlock: commands.unlock
    },
    project,
    performance: commands.performance,
    run: operation => void operation(),
    copy: commands.copy
  }) as Partial<Output> as Output
const captures: ReturnType<NonNullable<typeof OBSERVE>['diagnostics']['capture']>[] = []
afterEach(() => {
  for (const capture of captures.splice(0)) {
    expect(
      capture.events.filter(event =>
        [
          'STRICT_READ_UNTRACKED',
          'NO_OWNER_EFFECT',
          'REACTIVE_WRITE_IN_OWNED_SCOPE',
          'PRIMITIVE_IN_EFFECT_CALLBACK'
        ].includes(event.code)
      )
    ).toEqual([])
    capture.stop()
  }
})
function mount(initial: State, commands: Commands, initialTab: string) {
  const actions = document.createElement('div')
  document.body.append(actions)
  let tab!: (id: string) => unknown, publish!: (value: State) => unknown
  captures.push(OBSERVE!.diagnostics.capture())
  const view = render(() => {
    const [selected, setSelected] = createSignal(initialTab)
    const [state, setState] = createSignal(initial)
    tab = setSelected
    publish = setState
    return (
      <OutputPanels
        output={outputOf(state, commands)}
        activeTab={selected()}
        visible
        actionsTarget={actions}
      />
    )
  })
  flush()
  return { ...view, tab, publish, actions }
}
describe('native output presentation', () => {
  it('watches only while Performance is visible and not paused, and keeps its samples', async () => {
    const { state, commands } = fixture()
    const send = commands.performance
    send.mockResolvedValue({
      type: 'diagnostics',
      connection: 1,
      schema: {
        event: { descriptors: [{ name: 'Custom', stat_group_id: 'new', display_type: 'table' }] }
      },
      frames: [
        { event: { type: 'StatEvent2', tick: 1, stats: [{ name: 'entities', values: [42] }] } }
      ]
    })
    const view = mount(state, commands, 'performance')
    await view.findByText('42')
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        collectors: expect.objectContaining({
          entities: true,
          chunks: true,
          commands: true,
          packets: true,
          app_memory: true,
          client_memory: true
        })
      })
    )
    expect(view.container.querySelector('[role=tablist]')).toBeNull()
    const picker = screen.getByRole('combobox', { name: 'Performance category' })
    expect(view.actions.contains(picker)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    flush()
    await vi.waitFor(() =>
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ collectors: null }))
    )
    const calls = send.mock.calls.length
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(send).toHaveBeenCalledTimes(calls)
    expect(view.getByText('42')).toBeTruthy()
    fireEvent.keyDown(picker, { key: 'ArrowDown' })
    flush()
    fireEvent.click(await screen.findByRole('option', { name: 'Custom' }))
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    flush()
    await vi.waitFor(() =>
      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          collectors: expect.objectContaining({ new: true, entities: true })
        })
      )
    )
    view.tab('compiler')
    flush()
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ collectors: null }))
    expect(view.actions.contains(picker)).toBe(false)
    // Coming back shows the samples from before at once.
    send.mockReturnValue(new Promise(() => {}))
    view.tab('performance')
    flush()
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Performance category' }), {
      key: 'ArrowDown'
    })
    flush()
    fireEvent.click(await screen.findByRole('option', { name: 'World' }))
    flush()
    expect(view.getByText('42')).toBeTruthy()
    view.actions.remove()
    view.unmount()
  })
  it('collects hidden categories from the same frame and resets on reconnect', async () => {
    const { state, commands } = fixture()
    const send = commands.performance
    const packet = { type: 'diagnostics' as const, connection: 1, schema: null, frames: [] }
    send
      .mockResolvedValueOnce({
        ...packet,
        frames: [
          {
            event: {
              type: 'StatEvent2',
              tick: 1,
              stats: [
                { name: 'entities', values: [42] },
                { name: 'commands', values: [17] }
              ]
            }
          }
        ]
      })
      .mockResolvedValue(packet)
    const view = mount(state, commands, 'performance')
    await view.findByText('42')
    const picker = screen.getByRole('combobox', { name: 'Performance category' })
    async function choose(name: string) {
      fireEvent.keyDown(picker, { key: 'ArrowDown' })
      flush()
      fireEvent.click(await screen.findByRole('option', { name }))
      flush()
    }
    await choose('Timing')
    expect(view.getByText('17')).toBeTruthy()
    expect(view.queryByText('42')).toBeNull()
    await choose('World')
    expect(view.getByText('42')).toBeTruthy()
    await choose('Timing')
    send.mockResolvedValue({ ...packet, connection: 2 })
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ knownConnection: 2 }))
    )
    await choose('World')
    expect(view.queryByText('42')).toBeNull()
    view.unmount()
    view.actions.remove()
  })
  it('shows the values under the pointer in every chart and holds new samples meanwhile', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100)
    const { state, commands } = fixture()
    const send = commands.performance
    const frame = (tick: number, entities: number, loaded: number) => ({
      event: {
        type: 'StatEvent2',
        tick,
        stats: [
          { name: 'entities', values: [entities] },
          { name: 'chunks', children: [{ name: 'loaded', values: [loaded] }] }
        ]
      }
    })
    const packet = { type: 'diagnostics' as const, connection: 1, schema: null, frames: [] }
    send
      .mockResolvedValueOnce({ ...packet, frames: [frame(1, 71, 81), frame(21, 72, 82)] })
      .mockResolvedValue(packet)
    const view = mount(state, commands, 'performance')
    await view.findByText('72')
    const chart = view.getByLabelText('Entities')
    fireEvent.pointerMove(chart, { clientX: 0, clientY: 0 })
    flush()
    const values = await screen.findByText('1s ago')
    expect(values.parentElement!.textContent).toContain('71')
    expect(view.getByText('81')).toBeTruthy()
    send.mockResolvedValueOnce({ ...packet, frames: [frame(41, 73, 83)] })
    const calls = send.mock.calls.length
    await vi.waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(calls + 1), 3000)
    expect(view.queryByText('73')).toBeNull()
    fireEvent.pointerLeave(chart)
    flush()
    expect(view.getByText('73')).toBeTruthy()
    expect(view.getByText('83')).toBeTruthy()
    expect(screen.queryByText('1s ago')).toBeNull()
    view.unmount()
    view.actions.remove()
    width.mockRestore()
  })
  it('shows the samples of a new connection at once while the pointer is over a chart', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100)
    const { state, commands } = fixture()
    const send = commands.performance
    const packet = (connection: number, entities?: number) => ({
      type: 'diagnostics' as const,
      connection,
      schema: null,
      frames: entities
        ? [
            {
              event: {
                type: 'StatEvent2',
                tick: 1,
                stats: [{ name: 'entities', values: [entities] }]
              }
            }
          ]
        : []
    })
    send.mockResolvedValueOnce(packet(1, 71)).mockResolvedValue(packet(1))
    const view = mount(state, commands, 'performance')
    await view.findByText('71')
    fireEvent.pointerMove(view.getByLabelText('Entities'), { clientX: 0, clientY: 0 })
    flush()
    send.mockResolvedValueOnce(packet(2, 72)).mockResolvedValue(packet(2))
    expect(await view.findByText('72', {}, { timeout: 3000 })).toBeTruthy()
    view.unmount()
    view.actions.remove()
    width.mockRestore()
  })
  it('restores a custom category when the schema arrives after reconnecting', async () => {
    const { state, commands } = fixture()
    const send = commands.performance
    const schema = {
      event: { descriptors: [{ name: 'Custom', stat_group_id: 'custom', display_type: 'table' }] }
    }
    const packet = { type: 'diagnostics' as const, connection: 1, schema, frames: [] }
    send.mockResolvedValue(packet)
    const view = mount(state, commands, 'performance')
    const picker = await screen.findByRole('combobox', { name: 'Performance category' })
    fireEvent.keyDown(picker, { key: 'ArrowDown' })
    flush()
    fireEvent.click(await screen.findByRole('option', { name: 'Custom' }))
    flush()
    expect(await view.findByRole('table', { name: 'Custom' })).toBeTruthy()
    send
      .mockResolvedValueOnce({ ...packet, connection: null, schema: null })
      .mockResolvedValueOnce({ ...packet, connection: 2, schema: null })
      .mockResolvedValue({ ...packet, connection: 3 })
    await view.findByText('Set up Minecraft once')
    await view.findByRole('table', { name: 'Custom' }, { timeout: 2500 })
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          knownConnection: 3,
          collectors: expect.objectContaining({ custom: true, entities: true })
        })
      )
    )
    view.unmount()
    view.actions.remove()
  })
  it('recovers the in-flight samples on return without reviving an old handover', async () => {
    const { state, commands } = fixture()
    const first = Promise.withResolvers<Awaited<ReturnType<Output['performance']>>>()
    const send = commands.performance
    send.mockReturnValueOnce(first.promise).mockReturnValue(new Promise(() => {}))
    const view = mount(state, commands, 'performance')
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    view.tab('compiler')
    flush()
    first.resolve({
      type: 'diagnostics',
      connection: 1,
      schema: null,
      frames: [
        { event: { type: 'StatEvent2', tick: 1, stats: [{ name: 'entities', values: [42] }] } }
      ]
    })
    await first.promise
    view.tab('performance')
    flush()
    expect(await view.findByText('42')).toBeTruthy()
    expect(send.mock.calls.filter(([request]) => request.collectors)).toHaveLength(2)
    view.unmount()
    view.actions.remove()
  })

  it('asks once before moving a world and never accepts on release', async () => {
    const { state, commands } = fixture()
    const send = commands.performance
    const packet = { type: 'diagnostics' as const, connection: null, schema: null, frames: [] }
    send.mockResolvedValue({ ...packet, handover: { type: 'rejoin', offer: 'world' } })
    const view = mount(state, commands, 'performance')
    const button = await view.findByRole('button', { name: 'Rejoin world' })
    expect(view.getByText(/everyone in that world/).textContent).toContain('Chart history starts')
    await vi.waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(1), 2000)
    expect(view.getByRole('button', { name: 'Rejoin world' })).toBe(button)
    expect(send.mock.calls.every(([request]) => !request.rejoin)).toBe(true)
    send.mockResolvedValue({ ...packet, handover: { type: 'busy' } })
    fireEvent.click(button)
    flush()
    expect(view.queryByRole('button', { name: 'Rejoin world' })).toBeNull()
    await view.findByText(/Another Salp window is debugging/, {}, { timeout: 2000 })
    expect(view.queryByRole('button', { name: 'Rejoin world' })).toBeNull()
    send.mockResolvedValue({ ...packet, connection: 1 })
    await screen.findByText('Live', {}, { timeout: 2000 })
    view.unmount()
    view.actions.remove()
    expect(
      send.mock.calls.filter(([request]) => request.rejoin).map(([request]) => request.rejoin)
    ).toEqual(['world'])
    expect(send.mock.calls.at(-1)?.[0].collectors).toBeNull()
  })
  it('unlocks a local holder before showing the remote command', async () => {
    const { state, commands } = fixture()
    const remoteCommand = '/script debugger connect 192.0.2.1 19155'
    state.debugger = { ...state.debugger, bindHost: '0.0.0.0', remoteCommand }
    const packet = { type: 'diagnostics' as const, connection: null, schema: null, frames: [] }
    commands.performance.mockResolvedValue({ ...packet, handover: { type: 'unlockLocal' } })
    const view = mount(state, commands, 'performance')
    await view.findByText(/unlock the world on this computer/)
    expect(view.queryByText(remoteCommand)).toBeNull()
    fireEvent.input(view.getByLabelText('Debugger passcode'), { target: { value: 'local' } })
    fireEvent.click(view.getByRole('button', { name: 'Connect' }))
    expect(commands.unlock).toHaveBeenCalledWith('local')
    commands.performance.mockResolvedValue({ ...packet, handover: null })
    await view.findByText(remoteCommand, {}, { timeout: 2000 })
    expect(view.queryByLabelText('Debugger passcode')).toBeNull()
    view.unmount()
    view.actions.remove()
  })
  it('discards a pending rejoin when changing devices', async () => {
    const { state, commands } = fixture()
    const send = commands.performance
    const packet = { type: 'diagnostics' as const, connection: null, schema: null, frames: [] }
    send.mockResolvedValue({ ...packet, handover: { type: 'rejoin', offer: 'local' } })
    const view = mount(state, commands, 'performance')
    fireEvent.click(await view.findByRole('button', { name: 'Rejoin world' }))
    send.mockResolvedValue({ ...packet, handover: { type: 'rejoin', offer: 'remote' } })
    view.publish({ ...state, debugger: { ...state.debugger, bindHost: '0.0.0.0' } })
    flush()
    await view.findByText(/Then connect from the other device/)
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ remote: true }))
    expect(send.mock.calls.every(([request]) => !request.rejoin)).toBe(true)
    view.unmount()
    view.actions.remove()
  })
  it('shares the setup and the place of Minecraft between the debugger and Performance', async () => {
    const { state, commands } = fixture()
    commands.performance.mockResolvedValue({
      type: 'diagnostics',
      connection: null,
      schema: null,
      frames: []
    })
    for (const tab of ['debugger', 'performance']) {
      const view = mount(state, commands, tab)
      fireEvent.click(await view.findByRole('button', { name: 'Set up Minecraft' }))
      expect(view.getByRole('radiogroup', { name: 'Where Minecraft runs' })).toBeTruthy()
      view.unmount()
      view.actions.remove()
    }
    expect(commands.setUp).toHaveBeenCalledTimes(2)
    state.debugger = {
      ...state.debugger,
      bindHost: '0.0.0.0',
      remoteCommand: '/script debugger connect 192.0.2.1 19155'
    }
    const view = mount(state, commands, 'performance')
    expect(await view.findByText('/script debugger connect 192.0.2.1 19155')).toBeTruthy()
    expect(view.queryByRole('button', { name: 'Set up Minecraft' })).toBeNull()
    expect(commands.performance).toHaveBeenCalledWith(expect.objectContaining({ remote: true }))
    view.unmount()
    view.actions.remove()
  })
  it('starts over with another project and keeps its tabs otherwise', () => {
    const { state, commands } = fixture()
    const [project, open] = createSignal({ id: 'one' })
    const output = outputOf(() => state, commands, project)
    const [tab, setTab] = createSignal('server')
    const view = render(() => <OutputPanels output={output} activeTab={tab()} visible />)
    flush()
    const input = () =>
      view.queryByRole('textbox', { name: 'Server command', hidden: true }) as HTMLInputElement
    fireEvent.input(input(), { target: { value: 'say hi' } })
    setTab('problems')
    flush()
    expect(input().value).toBe('say hi')
    open({ id: 'two' })
    flush()
    expect(input()).toBeNull()
    setTab('server')
    flush()
    expect(input().value).toBe('')
    view.unmount()
  })
  it('preserves Problems filters across tab switches and opens real one-based locations', () => {
    const { state, commands } = fixture(),
      view = mount(state, commands, 'problems')
    const problems = view.getByRole('tree', { name: 'Problems' })
    expect(problems.textContent).toContain('Build failure')
    expect(problems.textContent).toContain('Runtime failure')
    fireEvent.click(
      [...problems.querySelectorAll('[role="treeitem"]')].find(row =>
        row.textContent?.includes('Build failure')
      )!
    )
    expect(commands.openFile).toHaveBeenCalledWith('BP/a.json', 5, 3)
    fireEvent.click(view.getByRole('button', { name: 'Build 1' }))
    flush()
    expect(view.queryByRole('treeitem', { name: /Build failure/ })).toBeNull()
    view.tab('compiler')
    flush()
    view.tab('problems')
    flush()
    expect(view.queryByRole('treeitem', { name: /Build failure/ })).toBeNull()
    expect(problems.textContent).toContain('Runtime failure')
    expect(view.actions.querySelector('[aria-label="Import Content Log…"]')).toBeTruthy()
    view.unmount()
    view.actions.remove()
  })
  it('wraps messages in a narrow panel and keeps that layout while the panel is hidden', async () => {
    const reports: ((width: number) => void)[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(report: (entries: object[]) => void) {
          reports.push(width => report([{ contentRect: { width, height: width } }]))
        }
        observe() {}
        disconnect() {}
      }
    )
    const { state, commands } = fixture()
    const view = mount(state, commands, 'problems')
    const rowHeight = (width: number) => {
      for (const report of reports) report(width)
      flush()
      return view.getAllByRole('treeitem')[0]!.style.height
    }
    expect(rowHeight(500)).toBe('36px')
    expect(rowHeight(900)).toBe('24px')
    expect(rowHeight(0)).toBe('24px')
    view.unmount()
    view.actions.remove()
    vi.unstubAllGlobals()
  })
  it('leaves the problems alone while another tab shows', () => {
    const { state, commands } = fixture()
    const table = new ProblemTable()
    const failure = (message: string): ProblemDiagnostic => ({ provider: 'build', message })
    table.set('build', 'BP/a.json', [failure('First failure')])
    const view = mount({ ...state, problems: problemsOf(table) }, commands, 'problems')
    const row = (name: RegExp) => view.queryByRole('treeitem', { name, hidden: true })
    expect(row(/First failure/)).not.toBeNull()
    view.tab('compiler')
    flush()
    table.set('build', 'BP/a.json', [failure('Second failure')])
    view.publish({ ...state, problems: problemsOf(table) })
    flush()
    expect(row(/Second failure/)).toBeNull()
    view.tab('problems')
    flush()
    expect(row(/Second failure/)).not.toBeNull()
    expect(row(/First failure/)).toBeNull()
    view.unmount()
    view.actions.remove()
  })
  it('keeps the focus, the selection and the menu on a problem while a file above it changes', async () => {
    const { state, commands } = fixture()
    const table = new ProblemTable()
    const failures = (path: string, ...messages: string[]) =>
      table.set(
        'build',
        path,
        messages.map(message => ({ provider: 'build', severity: 1, message }))
      )
    failures('BP/a.json', 'First')
    failures('BP/b.json', 'Second', 'Third')
    const view = mount({ ...state, problems: problemsOf(table) }, commands, 'problems')
    const third = () => view.getByRole('treeitem', { name: /Third/ })
    const change = (...messages: string[]) => {
      failures('BP/a.json', ...messages)
      view.publish({ ...state, problems: problemsOf(table) })
      flush()
    }
    const row = third()
    row.focus()
    fireEvent.mouseDown(row)
    flush()
    expect(row.getAttribute('aria-selected')).toBe('true')
    change('First', 'New', 'Another')
    expect(third()).toBe(row)
    expect(document.activeElement).toBe(row)
    expect(row.getAttribute('aria-selected')).toBe('true')
    expect(row.getAttribute('aria-posinset')).toBe('2')
    fireEvent.contextMenu(row)
    flush()
    change()
    expect(third()).toBe(row)
    expect(row.getAttribute('aria-selected')).toBe('true')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy Message' }))
    await vi.waitFor(() => expect(commands.copy).toHaveBeenCalledWith('Third'))
    view.unmount()
    view.actions.remove()
  })
  it('groups other packs without adding file actions or project counts', () => {
    const { state, commands } = fixture()
    state.log.otherPacks.set('C:/other/behavior_packs/Foreign', [
      { provider: 'minecraft', message: 'Foreign failure', severity: 1 }
    ])
    const view = mount(state, commands, 'problems')
    expect(view.queryByText('Foreign failure')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: /Other packs/ }))
    expect(commands.log.toggleOther).toHaveBeenCalled()
    view.publish({ ...state, log: { ...state.log, showOther: true } })
    flush()
    expect(view.getByRole('button', { name: 'Errors' }).textContent).toBe('1')
    expect(view.getByText('Foreign')).toBeDefined()
    fireEvent.click(view.getByRole('treeitem', { name: /Foreign failure/ }))
    expect(commands.openFile).not.toHaveBeenCalled()
    view.unmount()
    view.actions.remove()
  })
  it('updates native content-log choices and returns to following the latest log', async () => {
    const { state, commands } = fixture()
    state.log.native = true
    const view = mount(state, commands, 'problems')
    const selector = view.getByRole('combobox', { name: 'Minecraft content log' })
    expect(selector.textContent).toContain('Follow latest content log')
    const path = '/logs/ContentLog-first.txt'
    const withPath = { ...state, log: { ...state.log, paths: [path] } }
    view.publish(withPath)
    flush()
    fireEvent.keyDown(selector, { key: 'ArrowDown' })
    flush()
    fireEvent.click(await screen.findByRole('option', { name: 'ContentLog-first.txt' }))
    await vi.waitFor(() => expect(commands.log.select).toHaveBeenLastCalledWith(path))
    view.publish({ ...withPath, log: { ...withPath.log, selectedPath: path } })
    flush()
    fireEvent.keyDown(selector, { key: 'ArrowDown' })
    flush()
    fireEvent.click(await screen.findByRole('option', { name: 'Follow latest content log' }))
    await vi.waitFor(() => expect(commands.log.select).toHaveBeenLastCalledWith(null))
    view.unmount()
    view.actions.remove()
  })
  it('preserves full script stacks when copying concise Problems rows and filters information', async () => {
    const { state, commands } = fixture()
    const message =
      'TypeError: failed\n    at interact (main.ts:12:3)\n\nCaused by: Error: nested\n    at tick (main.ts:20:1)'
    const raw = `22:00:00[Scripting][error]-${message}\n22:00:01[Scripting][inform]-Game loaded\n`
    state.problems = projectProblems(parseContentLog(raw, ['BP/scripts/main.ts'], '', true))
    state.log.rawText = raw
    const view = mount(state, commands, 'problems')
    expect(view.getByText('TypeError: failed')).toBeDefined()
    expect(
      view.getByText('Game loaded', { ignore: '[role=tooltip], [role=tooltip] *' })
    ).toBeDefined()
    expect(view.queryByText(message)).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'Information and verbose logs' }))
    flush()
    expect(view.queryByRole('treeitem', { name: /Game loaded/ })).toBeNull()
    fireEvent.click(view.getByRole('treeitem', { name: /TypeError: failed/ }))
    expect(commands.openFile).toHaveBeenCalledWith('BP/scripts/main.ts', 12, 3)
    // The error comes before the information, below the row of the file.
    const row = problemRows(groupProblems(state.problems), new Set()).at(1)!
    expect(row).toMatchObject({ kind: 'item', item: { summary: 'TypeError: failed' } })
    const copy = vi.fn()
    const menu = problemMenu(row, outputOf(() => state, commands).host, copy).flat()
    for (const label of [
      'Copy Message',
      'Copy Details',
      'Copy With Location',
      'Copy Raw Log Entry'
    ]) {
      menu.find(item => item.label === label)!.onSelect?.()
      expect(copy.mock.calls.at(-1)![0]).toContain(message)
    }
    fireEvent.click(view.actions.querySelector('[aria-label="Copy Loaded Log"]')!)
    await vi.waitFor(() => expect(commands.copy).toHaveBeenCalledWith(raw))
    flush()
    expect(view.getByText('Copied to clipboard.')).toBeDefined()
    view.unmount()
    view.actions.remove()
  })
  it('imports a content log from the empty state picker or the toolbar, ignoring a cancelled pick', async () => {
    const { state, commands } = fixture()
    const view = mount({ ...state, problems: projectProblems([]) }, commands, 'problems')
    const log = new File(['[Scripting][error]-TypeError'], 'ContentLog.txt')
    expect(view.getByRole('button', { name: 'Import Minecraft content log' })).toBeDefined()
    // FilePicker's own input; the toolbar adds none.
    const inputs = view.container.querySelectorAll<HTMLInputElement>('input[type="file"]')
    expect(inputs).toHaveLength(1)
    const input = inputs[0]
    expect(input!.accept).toBe('.txt,.log')
    Object.defineProperty(input!, 'files', { configurable: true, value: [log] })
    fireEvent.change(input!)
    flush()
    expect(commands.log.importLog).toHaveBeenLastCalledWith(log)
    const toolbar = view.actions.querySelector<HTMLElement>('[aria-label="Import Content Log…"]')!
    fireEvent.click(toolbar)
    await vi.waitFor(() => expect(pickBrowserFile).toHaveBeenLastCalledWith('.txt,.log'))
    expect(commands.log.importLog).toHaveBeenCalledOnce()
    vi.mocked(pickBrowserFile).mockResolvedValueOnce(log)
    fireEvent.click(toolbar)
    await vi.waitFor(() => expect(commands.log.importLog).toHaveBeenCalledTimes(2))
    view.unmount()
    view.actions.remove()
  })
  it('offers safe lint fixes inline and all suggested fixes in the context menu', () => {
    const { state, commands } = fixture()
    const lint = {
      rule: 'todo/no-todo',
      category: 'plugin' as const,
      severity: 'warning' as const,
      path: 'BP/a.txt',
      message: 'Remove TODO',
      fixes: [
        { title: 'Replace with DONE', safe: true, edits: [] },
        { title: 'Delete the line', safe: false, edits: [] }
      ]
    }
    state.problems = projectProblems([
      ['BP/a.txt', [{ provider: 'lint', severity: 2, message: lint.message, lint }]]
    ])
    const view = mount(state, commands, 'problems')
    fireEvent.click(view.getByRole('button', { name: 'Fix: Replace with DONE' }))
    expect(commands.applyLintFix).toHaveBeenCalledWith(lint, 'Replace with DONE')
    expect(commands.openFile).not.toHaveBeenCalled()
    const row = problemRows(groupProblems(state.problems), new Set()).at(1)!
    const menu = problemMenu(row, outputOf(() => state, commands).host, vi.fn())
    expect(menu[0]!.map(item => item.label)).toEqual([
      'Fix: Replace with DONE',
      'Suggested fix: Delete the line'
    ])
    menu[0]![1]!.onSelect?.()
    expect(commands.applyLintFix).toHaveBeenLastCalledWith(lint, 'Delete the line')
    view.unmount()
    view.actions.remove()
  })
  it('hosts the interactive xterm surface for the selected session', () => {
    const { state, commands } = fixture(),
      view = mount(state, commands, 'terminal')
    expect(view.getByRole('group', { name: 'Native terminal' })).toBeTruthy()
    expect(view.queryByRole('textbox', { name: 'Terminal command' })).toBeNull()
    view.unmount()
    view.actions.remove()
  })
  it('submits the accepted debugger text before reactive publication', () => {
    const { state, commands } = fixture()
    state.debugger = {
      ...state.debugger,
      status: 'paused',
      connected: true,
      sessionId: 'debug-one'
    }
    const view = mount(state, commands, 'terminal')
    view.tab('debugger')
    flush()
    const console = view.getByRole('textbox', { name: 'Console input' }) as HTMLInputElement
    fireEvent.input(console, { target: { value: 'count + 1' } })
    fireEvent.submit(console.closest('form')!)
    expect(commands.debugger.submitConsole).toHaveBeenCalledExactlyOnceWith('count + 1')
    flush()
    expect(console.value).toBe('')
    view.publish({ ...state, debugger: { ...state.debugger, history: ['first', 'count + 1'] } })
    flush()
    fireEvent.keyDown(console, { key: 'ArrowUp' })
    fireEvent.keyDown(console, { key: 'ArrowUp' })
    flush()
    expect(console.value).toBe('first')
    fireEvent.keyDown(console, { key: 'ArrowDown' })
    fireEvent.keyDown(console, { key: 'ArrowDown' })
    flush()
    expect(console.value).toBe('')
    view.unmount()
    view.actions.remove()
  })
  it('requires remote debugger passcode confirmation and renders inspection/actions natively', async () => {
    const { state, commands } = fixture()
    state.debugger = {
      ...state.debugger,
      status: 'configuring',
      connected: false,
      sessionId: 'debug-one',
      plugins: [{ name: 'Pack', moduleUuid: 'script' }],
      target: 'script',
      peerAddress: '192.0.2.20',
      requiresPasscode: true
    }
    const view = mount(state, commands, 'debugger')
    const submit = view.getByRole('button', { name: 'Start debugging' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.submit(submit.closest('form')!)
    expect(commands.debugger.configure).not.toHaveBeenCalled()
    const passcode = view.getByLabelText('Debugger passcode')
    fireEvent.input(passcode, { target: { value: 'secret' } })
    expect(commands.debugger.applyConfiguration).toHaveBeenCalledWith({ passcode: 'secret' })
    view.publish({ ...state, debugger: { ...state.debugger, passcode: 'secret' } })
    flush()
    expect(submit.disabled).toBe(true)
    fireEvent.submit(submit.closest('form')!)
    expect(commands.debugger.configure).not.toHaveBeenCalled()
    view.publish({
      ...state,
      debugger: { ...state.debugger, passcode: 'secret', peerConfirmed: true }
    })
    flush()
    expect(submit.disabled).toBe(false)
    fireEvent.submit(submit.closest('form')!)
    expect(commands.debugger.configure).toHaveBeenCalledWith()
    view.publish({
      ...state,
      debugger: {
        ...state.debugger,
        status: 'paused',
        statusLabel: 'Paused on breakpoint',
        connected: true,
        frames: [{ id: 1, name: 'tick', filename: 'BP/main.ts', line: 7, column: 1 }],
        scopes: [{ name: 'Local', reference: 3 }],
        children: { 3: [{ name: 'count', value: '12', type: 'number' }] },
        watches: ['count * 2'],
        watchResults: { 'count * 2': { value: '24' } }
      }
    })
    flush()
    expect(view.getByRole('tree', { name: 'Variables' }).textContent).toMatch(/count:\s*12/)
    expect(view.getByRole('tree', { name: 'Variables' }).textContent).toMatch(/count \* 2:\s*24/)
    fireEvent.click(view.actions.querySelector('[aria-label="Reload Minecraft"]')!)
    flush()
    fireEvent.click(screen.getByRole('menuitem', { name: /^Reload World/ }))
    await vi.waitFor(() => expect(commands.debugger.reloadWorld).toHaveBeenCalledWith())
    fireEvent.click(view.actions.querySelector('[aria-label="Step Over"]')!)
    expect(commands.debugger.control).toHaveBeenCalledWith('next')
    view.unmount()
    view.actions.remove()
  })
  it('gives a running game to the console and keeps still during a step', () => {
    vi.useFakeTimers()
    const { state, commands } = fixture()
    const show = (status: 'running' | 'paused', frames = 0): State => ({
      ...state,
      debugger: {
        ...state.debugger,
        status,
        statusLabel: status === 'paused' ? 'Paused on breakpoint' : 'Running',
        connected: true,
        sessionId: 'debug-one',
        breakpoints: { 'BP/main.ts': [7] },
        frames: Array.from({ length: frames }, (_, id) => ({
          id,
          name: 'tick',
          filename: 'BP/main.ts',
          line: 7,
          column: 1
        }))
      }
    })
    const view = mount(show('running'), commands, 'debugger')
    const publish = (next: State) => {
      view.publish(next)
      flush()
    }
    const inspected = () =>
      !view
        .getByLabelText('Variables', { selector: 'section' })
        .parentElement!.classList.contains('hidden')
    const steps = () => view.actions.querySelector('[aria-label="Step Over"]')
    expect(inspected()).toBe(false)
    expect(steps()).toBeNull()
    publish(show('paused', 1))
    expect(inspected()).toBe(true)
    expect(view.getByText('Paused on breakpoint')).toBeTruthy()
    // A step keeps the frames, and pauses again or runs on.
    publish(show('running', 1))
    expect(inspected()).toBe(true)
    expect(steps()!.getAttribute('aria-disabled')).toBe('true')
    vi.advanceTimersByTime(600)
    flush()
    expect(inspected()).toBe(false)
    // Continuing clears them, so the console has the panel again at once.
    publish(show('paused', 1))
    publish(show('running'))
    expect(inspected()).toBe(false)
    vi.useRealTimers()
    fireEvent.click(view.actions.querySelector('[aria-label="Breakpoints"]')!)
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'main.ts:7' }))
    expect(commands.debugger.openLocation).toHaveBeenCalledWith('BP/main.ts', 7)
    view.unmount()
    view.actions.remove()
  })
  it('follows streams only near the viewport bottom and disconnects listeners/observers on disposal', async () => {
    let append!: (value: string) => unknown
    const view = render(() => {
      const [text, setText] = createSignal('first')
      append = setText
      return <LogViewport ariaLabel="Test log">{text()}</LogViewport>
    })
    const node = view.getByRole('log')
    Object.defineProperties(node, {
      scrollHeight: { configurable: true, value: 500 },
      clientHeight: { configurable: true, value: 100 }
    })
    node.scrollTop = 400
    fireEvent.scroll(node)
    append('second')
    flush()
    await Promise.resolve()
    expect(node.scrollTop).toBe(500)
    node.scrollTop = 100
    fireEvent.scroll(node)
    append('third')
    flush()
    await Promise.resolve()
    expect(node.scrollTop).toBe(100)
    const remove = vi.spyOn(node, 'removeEventListener')
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect')
    view.unmount()
    expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function))
    expect(disconnect).toHaveBeenCalled()
  })
})

describe('paused debugger', () => {
  const paused = (state: State): State['debugger'] => ({
    ...state.debugger,
    status: 'paused',
    connected: true,
    sessionId: 'debug-one',
    frames: [{ id: 1, name: 'tick', filename: 'BP/main.ts', line: 7, column: 1 }],
    scopes: [{ name: 'Local', reference: 3 }]
  })

  it('keeps the last variables during a step until the new ones are read, also expanded ones', () => {
    const { state, commands } = fixture()
    state.debugger = {
      ...paused(state),
      watches: [],
      children: {
        3: [{ name: 'player', value: '{…}', variablesReference: 4 }],
        4: [{ name: 'health', value: '20' }]
      }
    }
    const view = mount(state, commands, 'debugger')
    fireEvent.click(view.getByRole('treeitem', { name: /player/ }))
    flush()
    const text = () => view.getByRole('tree', { name: 'Variables' }).textContent
    const publish = (patch: Partial<State['debugger']>) => {
      view.publish({ ...state, debugger: { ...state.debugger, inspectionVersion: 1, ...patch } })
      flush()
    }
    expect(text()).toContain('health: 20')
    publish({ inspecting: true, scopes: [], children: {} })
    expect(text()).toContain('health: 20')
    const scopes = [{ name: 'Local', reference: 5 }]
    const local = [{ name: 'player', value: '{…}', variablesReference: 6 }]
    publish({ inspecting: false, scopes, children: { 5: local } })
    expect(text()).toContain('health: 20')
    expect(commands.debugger.loadChildren).toHaveBeenLastCalledWith(6)
    publish({
      inspecting: false,
      scopes,
      children: { 5: local, 6: [{ name: 'health', value: '19' }] }
    })
    expect(text()).toContain('health: 19')
    view.unmount()
    view.actions.remove()
  })

  it('shows variables that could not be read and asks again when reopened', () => {
    const { state, commands } = fixture()
    state.debugger = paused(state)
    const view = mount(state, commands, 'debugger')
    expect(commands.debugger.loadChildren).toHaveBeenCalledTimes(1)
    view.publish({
      ...state,
      debugger: { ...state.debugger, childErrors: { 3: 'Minecraft did not answer' } }
    })
    flush()
    const tree = view.getByRole('tree', { name: 'Variables' })
    expect(tree.textContent).toContain('Could not load: Minecraft did not answer')
    expect(commands.debugger.loadChildren).toHaveBeenCalledTimes(1)
    const scope = () => view.getByRole('treeitem', { name: /Local/ })
    fireEvent.click(scope())
    flush()
    expect(view.queryByRole('treeitem', { name: /Could not load/ })).toBeNull()
    fireEvent.click(scope())
    flush()
    expect(commands.debugger.loadChildren).toHaveBeenCalledTimes(2)
    view.unmount()
    view.actions.remove()
  })
})

describe('dedicated server output', () => {
  it('shows the join address, server console and sends commands to the running server', () => {
    const { state, commands } = fixture(),
      view = mount(state, commands, 'server')
    expect(view.getByRole('status').textContent).toContain('Running')
    expect(view.getByText('192.168.1.20:19132')).toBeTruthy()
    expect(view.getByRole('log', { name: 'Server console' }).textContent).toContain(
      '[ERROR] Pack failed'
    )
    const input = view.getByRole('textbox', { name: 'Server command' }) as HTMLInputElement
    fireEvent.input(input, { target: { value: 'give @a diamond' } })
    fireEvent.submit(input.closest('form')!)
    expect(commands.server.command).toHaveBeenCalledWith('give @a diamond')
    flush()
    // ArrowUp brings back the sent command; ArrowDown past it restores the unsent draft.
    fireEvent.input(input, { target: { value: 'say hi' } })
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    flush()
    expect(input.value).toBe('give @a diamond')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    flush()
    expect(input.value).toBe('say hi')
    fireEvent.click(view.getByText('192.168.1.20:19132'))
    expect(commands.copy).toHaveBeenCalledWith('192.168.1.20:19132')
    fireEvent.click(view.actions.querySelector('[aria-label="Manage Worlds"]')!)
    expect(commands.server.manageWorlds).toHaveBeenCalledWith()
  })

  it('shows the version a switching server is preparing before its download finishes', () => {
    const { state, commands } = fixture()
    const status = {
      ...state.server.status!,
      state: 'installing' as const,
      edition: 'preview' as const,
      version: '1.26.70.22',
      message: 'Bedrock Dedicated Server 1.26.70.22: 40 MiB (31%)'
    }
    const view = mount({ ...state, server: { ...state.server, status } }, commands, 'server')
    expect(view.getByText('1.26.70.22 · Preview')).toBeTruthy()
    expect(view.queryByText(/1\.26\.61\.1/)).toBeNull()
    expect(
      view.getByText(/40 MiB \(31%\)/, { ignore: '[role=tooltip], [role=tooltip] *' })
    ).toBeTruthy()
  })

  it('asks for the Minecraft EULA before the server can start', () => {
    const { state, commands } = fixture()
    const view = mount(
      {
        ...state,
        server: {
          ...state.server,
          status: { ...state.server.status!, state: 'stopped', eulaAccepted: false, addresses: [] },
          log: []
        }
      },
      commands,
      'server'
    )
    fireEvent.click(view.getByRole('button', { name: 'Read EULA' }))
    expect(commands.server.openEula).toHaveBeenCalledWith()
    fireEvent.click(view.getByRole('button', { name: 'Accept' }))
    expect(commands.server.acceptEula).toHaveBeenCalledWith()
    expect((view.getByRole('button', { name: 'Start Server' }) as HTMLButtonElement).disabled).toBe(
      true
    )
  })

  it('guides users to the macOS Local Network setting when the relay is blocked', () => {
    const { state, commands } = fixture()
    const view = mount(
      {
        ...state,
        server: { ...state.server, status: { ...state.server.status!, localNetworkBlocked: true } }
      },
      commands,
      'server'
    )
    expect(view.getByText(/blocking Salp from your local network/)).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Open Settings' }))
    expect(commands.server.openLocalNetworkSettings).toHaveBeenCalledWith()
  })
})
