import { followChanges } from '../../testState'
import { createLatePart, type LatePart } from '~/runtime/latePart'
import { createLifetime } from '~/runtime/owner'
import { createSignal, setContext } from '@solidjs/signals'
import { render, fireEvent } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { flush, OBSERVE } from 'solid-js'
import { whenSettled } from '~/runtime/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAgentController,
  type AgentController
} from '../../../app/workbench/agent/agentController'
import { createAgentThread, type AgentThread } from '../../../app/workbench/agent/threads'
import { approvalsOf } from '../../../app/workbench/agent/run'
import { draftIdOf } from '../../../app/workbench/agent/drafts'
import type { AgentWorkspace } from '../../../app/workbench/agent/workspace'
import { createMemoryThreadStore } from '../../../app/workbench/agent/threadStore'
import { withDrafts, type DraftStore } from '../../../test/agentDrafts'
import type { SidebarHost } from '../../../app/shared/sidebarHost'
import { createAgentView, type AgentView } from './agentView'
import { AgentViewKey } from './agentViewKey'
import { agentPane } from './panes'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'
import { showSession } from '../editor/sessionPane.fixture'
import { AgentThreadEditor } from '../../agent/AgentThreadEditor'
import { AgentReviewEditor } from '../../agent/AgentReviewEditor'
import { AgentDock } from '../../agent/AgentDock'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  vi.unstubAllGlobals()
  localStorage.clear()
})
function events(value: unknown[]) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of value)
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`))
        controller.close()
      }
    }),
    { status: 200 }
  )
}
function fixture(options: { reviewPaths?: string[]; stored?: AgentThread[] } = {}) {
  let projectKey = 'native-agent-test'
  const projectListeners = new Set<() => void>()
  const host = {
    get projectKey() {
      return projectKey
    },
    set projectKey(value: string) {
      projectKey = value
      for (const listener of projectListeners) listener()
    },
    subscribeProjectChange(listener: () => void) {
      projectListeners.add(listener)
      return () => projectListeners.delete(listener)
    },
    projectName: 'Test',
    projectPath: '/tmp/test',
    activePath: 'BP/entities/cow.json',
    editorSelection: () => null,
    readText: async () => null,
    listProjectFiles: vi.fn(() => ['BP/entities/cow.json', 'RP/texts/en_US.lang']),
    openFile: vi.fn(),
    worktreeChanged: vi.fn(),
    refreshGitStatus: vi.fn()
  }
  let agent!: AgentController
  let model!: AgentView
  const report = vi.fn()
  const scope = createLifetime()
  const files: Record<string, string> = {}
  const drafts: DraftStore = new Map()
  const live = {
    readText: async (path: string) => files[path] ?? null,
    listFiles: async () => Object.keys(files),
    writeText: async (path: string, text: string) => void (files[path] = text)
  } as unknown as AgentWorkspace
  const bridge = {
    openThreadTab: vi.fn(),
    closeThreadTab: vi.fn(),
    retitleThreadTab: vi.fn(),
    openReviewTab: vi.fn()
  }
  const threads = createMemoryThreadStore()
  if (options.stored)
    threads.projects.set(projectKey, new Map(options.stored.map(thread => [thread.id, thread])))
  scope.run(() => {
    agent = createAgentController(
      host as unknown as SidebarHost,
      bridge,
      withDrafts({ live, store: drafts, project: () => projectKey }),
      undefined,
      threads
    )
    model = createAgentView(agent, report)
  })
  cleanups.push(() => scope.dispose())
  agent.providers.observe({
    providers: [
      { id: 'claude', label: 'Claude Code', available: true, detail: null },
      { id: 'codex', label: 'Codex', available: true, detail: null }
    ]
  })
  agent.actions.create()
  const id = options.stored?.[0]?.id ?? agent.threads.activeId.now!
  // Threads load first, so the draft is there when the review asks for it.
  if (options.reviewPaths)
    drafts.set(`${projectKey}/${draftIdOf(id)}`, {
      title: '',
      changes: new Map(options.reviewPaths.map(path => [path, { before: null, after: '{}' }])),
      checkpoints: new Map()
    })
  return { agent, model, id, host, report, bridge, files, retire: () => scope.dispose() }
}
function mountThread(f: ReturnType<typeof fixture>) {
  const view = render(() => (
    <AgentThreadEditor model={{ agent: f.model, threadId: f.id, file: () => '' }} />
  ))
  cleanups.push(() => view.unmount())
  flush()
  return view
}

function checkDiagnostics(
  capture: ReturnType<NonNullable<typeof OBSERVE>['diagnostics']['capture']>
) {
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

describe('native Agent over the real canonical controller', () => {
  it('streams reasoning, grouped tools and markdown without remounting the focused composer', async () => {
    const capture = OBSERVE!.diagnostics.capture()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        events([
          { type: 'thinking', id: 'think', text: 'Checking spawn rules.' },
          {
            type: 'tool',
            id: 'read',
            name: 'mcp__salp__Read',
            summary: 'BP/entities/cow.json',
            output: '1|{}',
            status: 'done'
          },
          { type: 'text', id: 'reply', text: 'Cows spawn in **plains**.', mode: 'replace' },
          { type: 'done' }
        ])
      )
    )
    const f = fixture()
    mountThread(f)
    const input = (await screen.findByRole('textbox', {
      name: 'Agent prompt'
    })) as HTMLTextAreaElement
    input.focus()
    fireEvent.input(input, { target: { value: 'Where do cows spawn?' } })
    flush()
    expect(f.agent.next.draftNow(f.id)).toBe('Where do cows spawn?')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(screen.getByRole('log', { name: 'Agent transcript' }).textContent).toContain(
        'Cows spawn in plains.'
      )
    )
    flush()
    expect(screen.getByRole('textbox', { name: 'Agent prompt' })).toBe(input)
    expect(document.activeElement).toBe(input)
    // The finished turn folds behind what it did.
    await waitFor(() => expect(screen.queryByText(/Explored 1 file/)).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: /Worked for .* · Read 1 file/ }))
    flush()
    expect(screen.getByRole('log', { name: 'Agent transcript' }).textContent).toContain(
      'Explored 1 file'
    )
    fireEvent.click(screen.getByRole('button', { name: /^Thought/ }))
    flush()
    expect(screen.getByText('Checking spawn rules.')).toBeTruthy()
    expect(
      f.agent.threads.list.now[0]!.messages.some(message => message.text.includes('Cows spawn'))
    ).toBe(true)
    checkDiagnostics(capture)
  })
  it('retries an early provider failure without showing an empty Copy action', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('Provider is busy'))
      .mockImplementation(async () =>
        events([
          { type: 'text', id: 'reply', text: 'Recovered reply', mode: 'replace' },
          { type: 'done' }
        ])
      )
    vi.stubGlobal('fetch', fetch)
    const f = fixture()
    await whenSettled()
    await f.agent.turns.submit(f.id, 'Fix the cow')
    mountThread(f)
    expect(await screen.findByText('Provider is busy')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Copy', exact: true })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByText('Recovered reply')
    const turns = fetch.mock.calls.filter(([url]) => String(url).includes('turn'))
    expect(turns).toHaveLength(2)
    expect(JSON.parse(turns[1]![1].body).prompt).toBe('Fix the cow')
  })
  // Choosing an @ file is covered by `TextTriggerMenu` and `createMentionFiles`: jsdom's
  // synthetic typing doesn't open ui-sdk's suggestions.
  it('attaches mentions and preserves provider/context settings', async () => {
    const f = fixture()
    mountThread(f)
    const input = (await screen.findByRole('textbox', {
      name: 'Agent prompt'
    })) as HTMLTextAreaElement
    expect(input.getAttribute('aria-haspopup')).toBe('listbox')
    f.model.setMentions(f.id, ['BP/entities/cow.json'])
    expect(f.agent.next.mentionsNow(f.id)).toEqual(['BP/entities/cow.json'])
    await screen.findByRole('button', { name: 'Remove BP/entities/cow.json' })
    fireEvent.click(screen.getByRole('button', { name: 'Include current file' }))
    flush()
    expect(f.agent.providers.defaults.now.includeActiveFile).toBe(false)
    f.model.setProvider(f.id, 'codex')
    expect(f.agent.threads.list.now[0]!.provider).toBe('codex')
  })
  it('opens the named archived take from its job to use or reject the pending changes', async () => {
    const job = createAgentThread({
      id: 'job',
      provider: 'claude',
      model: 'sonnet',
      effort: 'medium'
    })
    const take = {
      ...job,
      id: 'take-a',
      title: 'Ghost A',
      archivedAt: Date.now(),
      take: 'A',
      parentId: job.id,
      draftOver: job.id
    }
    const f = fixture({ stored: [take, job], reviewPaths: ['RP/ghost.json'] })
    await waitFor(() => expect(f.agent.changes.findNow(take.id)).not.toBeNull())
    const menu = f.model.menu(job.id).flat()
    expect(menu.find(item => item.id === 'archive')?.disabled).toBe(false)
    expect(menu.find(item => item.id === 'delete')?.disabled).toBe(true)
    const review = menu.find(item => item.label.includes('Ghost A'))!
    expect(review.label).toMatch(/Keep or reject/)
    f.model.runMenu(job.id, review.id)
    expect(f.bridge.openThreadTab).toHaveBeenLastCalledWith(take.id, take.title)
    mountThread(f)
    fireEvent.click(await screen.findByRole('button', { name: 'Use this take' }))
    await waitFor(() =>
      expect(f.agent.changes.findNow(job.id)?.entries[0]?.path).toBe('RP/ghost.json')
    )
    await waitFor(() => expect(f.agent.review.inProgress.now.size).toBe(0))
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(f.agent.changes.findNow(take.id)).toBeNull())
    expect(f.agent.changes.findNow(job.id)?.entries[0]?.path).toBe('RP/ghost.json')
    expect(
      f.model
        .menu(take.id)
        .flat()
        .find(item => item.id === 'delete')?.disabled
    ).toBe(false)
  })

  it('removes a restored review card once its changes are kept from the thread', async () => {
    const f = fixture({ reviewPaths: ['BP/entities/one.json', 'BP/entities/two.json'] })
    await waitFor(() => expect(f.agent.changes.loading.now).toBe(false))
    mountThread(f)
    await screen.findByRole('button', { name: 'Agent changes' })
    fireEvent.click(screen.getByRole('button', { name: 'Keep all' }))
    flush()
    await waitFor(() => expect(f.agent.changes.findNow(f.id)).toBeNull())
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Agent changes' })).toBeNull())
    expect(f.model.thread(f.id)?.review).toBeNull()
  })

  it.each(['Use the agent’s', 'Use mine'])('settles a review tab conflict with %s', async label => {
    const path = 'BP/entities/one.json'
    const f = fixture({ reviewPaths: [path] })
    await waitFor(() => expect(f.agent.changes.loading.now).toBe(false))
    f.files[path] = 'mine'
    await f.agent.review.accept(f.id, [path])
    const review = render(() => (
      <AgentReviewEditor model={{ agent: f.model, threadId: f.id, file: () => path }} />
    ))
    cleanups.push(() => review.unmount())
    flush()
    const tab = within(review.container)
    await tab.findByText('The project changed the same lines.')
    fireEvent.click(tab.getByRole('button', { name: label }))
    flush()
    await waitFor(() => expect(f.agent.changes.findNow(f.id)).toBeNull())
    expect(f.files[path]).toBe(label === 'Use mine' ? 'mine' : '{}')
  })

  it('reviews one file without accepting siblings and ignores an approval of an earlier request', async () => {
    const f = fixture({ reviewPaths: ['BP/entities/one.json', 'BP/entities/two.json'] })
    await waitFor(() => expect(f.agent.changes.loading.now).toBe(false))
    mountThread(f)
    const toggle = await screen.findByRole('button', { name: 'Agent changes' })
    expect(screen.queryByRole('button', { name: 'Review BP/entities/one.json' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Keep all' })).toBeTruthy()
    fireEvent.click(toggle)
    flush()
    expect(localStorage.getItem('salp-ide-agent-tray-collapsed:tab')).toBe('0')
    fireEvent.click(await screen.findByRole('button', { name: 'Review BP/entities/one.json' }))
    flush()
    expect(f.bridge.openReviewTab).toHaveBeenLastCalledWith(f.id, 'BP/entities/one.json')
    const review = render(() => (
      <AgentReviewEditor
        model={{ agent: f.model, threadId: f.id, file: () => 'BP/entities/one.json' }}
      />
    ))
    cleanups.push(() => review.unmount())
    flush()
    const files = await within(review.container).findByRole('tree', { name: 'Changed files' })
    await waitFor(() =>
      expect(
        within(files)
          .getAllByRole('treeitem')
          .filter(row => row.getAttribute('aria-level') === '2')
          .map(row => row.getAttribute('aria-selected'))
      ).toEqual(['true', 'false'])
    )
    fireEvent.click(within(files).getByRole('treeitem', { name: /two\.json/ }))
    expect(f.bridge.openReviewTab).toHaveBeenLastCalledWith(f.id, 'BP/entities/two.json')
    f.bridge.openReviewTab.mockClear()
    fireEvent.click(within(review.container).getByRole('button', { name: 'Keep file' }))
    flush()
    await waitFor(() =>
      expect(f.agent.changes.findNow(f.id)?.entries.map(entry => entry.path)).toEqual([
        'BP/entities/two.json'
      ])
    )
    // Deciding the open file moves the review tab to the next undecided one.
    expect(f.bridge.openReviewTab).toHaveBeenLastCalledWith(f.id, 'BP/entities/two.json')
    const decide = vi.spyOn(f.agent.runs, 'decidePermission')
    let finishPermission!: () => void
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    `${JSON.stringify({ type: 'permission', requestId: 'latest', tool: 'Bash', summary: 'echo test' })}\n`
                  )
                )
                finishPermission = () => controller.close()
              }
            })
          )
      )
    )
    const permissionTurn = f.agent.turns.submit(f.id, 'Run the reviewed command')
    await waitFor(() =>
      expect(approvalsOf(f.agent.runs.findNow(f.id)!)[0]?.requestId).toBe('latest')
    )
    f.model.decidePermission(f.id, 'retired', true)
    expect(decide).not.toHaveBeenCalled()
    finishPermission()
    await permissionTurn
  })
  it('keeps the summon composer compact and preserves its draft and return focus when minimized', async () => {
    const f = fixture()
    const editor = document.createElement('button')
    editor.textContent = 'Editor focus target'
    document.body.append(editor)
    cleanups.push(() => editor.remove())
    const view = render(() => <AgentDock model={f.model} />)
    cleanups.push(() => view.unmount())
    flush()
    editor.focus()
    f.agent.desk.summon()
    flush()
    const input = (await screen.findByRole('textbox', {
      name: 'Ask the agent'
    })) as HTMLTextAreaElement
    await waitFor(() => expect(document.activeElement).toBe(input))
    expect(input.rows).toBe(1)
    expect(input.closest('[data-appearance="plain"]')).toBeTruthy()
    fireEvent.input(input, { target: { value: 'Keep this draft when minimized' } })
    flush()
    expect(f.agent.next.draftNow(f.agent.threads.deskNow()!.id)).toBe(
      'Keep this draft when minimized'
    )
    expect(f.agent.next.draftNow(f.id)).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Minimize agent' }))
    flush()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Ask the agent' })).toBeNull())
    expect(document.activeElement).toBe(editor)
    fireEvent.keyDown(document.body, { key: 'i', ctrlKey: true })
    flush()
    const reopened = (await screen.findByRole('textbox', {
      name: 'Ask the agent'
    })) as HTMLTextAreaElement
    expect(reopened.value).toBe('Keep this draft when minimized')
    await waitFor(() => expect(document.activeElement).toBe(reopened))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('Use the desktop app for local agents.')
      })
    )
    await f.agent.providers.refresh()
    flush()
    await screen.findByRole('button', { name: 'Set up' })
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    expect(reopened.disabled).toBe(true)
    expect(reopened.value).toBe('Keep this draft when minimized')
  })
  it('holds the summon pill while provider status resolves and expands only into the connected panel', async () => {
    const f = fixture()
    f.agent.providers.observe(null)
    let land!: () => void
    const refreshed = new Promise<void>(resolve => {
      land = resolve
    })
    const model: AgentView = {
      ...f.model,
      run: async work => {
        if (work !== f.agent.providers.refresh) return f.model.run(work)
        await refreshed
        f.agent.providers.observe({
          providers: [{ id: 'claude', label: 'Claude Code', available: true, detail: null }]
        })
      }
    }
    const view = render(() => <AgentDock model={model} />)
    cleanups.push(() => view.unmount())
    flush()
    f.agent.desk.summon()
    flush()
    const pill = await screen.findByRole('button', { name: /Connecting to the agent/ })
    expect(pill.getAttribute('aria-busy')).toBe('true')
    expect(screen.queryByRole('dialog', { name: 'Ask the agent' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Set up' })).toBeNull()
    land()
    const input = (await screen.findByRole('textbox', {
      name: 'Ask the agent'
    })) as HTMLTextAreaElement
    expect(input.disabled).toBe(false)
    expect(screen.queryByRole('button', { name: 'Set up' })).toBeNull()
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Connecting to the agent/ })).toBeNull()
    )
  })

  it('surfaces a restored review from an older thread in the pill and keeps it from the Desk', async () => {
    const f = fixture({ reviewPaths: ['BP/entities/one.json', 'BP/entities/two.json'] })
    await waitFor(() => expect(f.agent.changes.loading.now).toBe(false))
    f.agent.actions.create()
    expect(f.agent.threads.activeId.now).not.toBe(f.id)
    const view = render(() => <AgentDock model={f.model} />)
    cleanups.push(() => view.unmount())
    flush()
    fireEvent.click(await screen.findByRole('button', { name: /2 changes to review/ }))
    flush()
    await screen.findByRole('textbox', { name: 'Ask the agent' })
    fireEvent.click(await screen.findByRole('button', { name: /^Keep the changes of/ }))
    await waitFor(() => expect(f.agent.changes.findNow(f.id)).toBeNull())
  })

  it.each(['request', 'Cmd+I', 'Ctrl+I'] as const)(
    'opens the Desk through %s also beside a visible thread',
    async trigger => {
      const f = fixture()
      mountThread(f)
      await waitFor(() => expect(f.model.thread(f.id)?.visible).toBe(true))
      const view = render(() => (
        <>
          <button>Other editor</button>
          <AgentDock model={f.model} />
        </>
      ))
      cleanups.push(() => view.unmount())
      flush()
      const editor = screen.getByRole('button', { name: 'Other editor' })
      editor.focus()
      if (trigger === 'request') f.agent.desk.summon()
      else
        expect(
          fireEvent.keyDown(editor, {
            key: 'i',
            metaKey: trigger === 'Cmd+I',
            ctrlKey: trigger === 'Ctrl+I'
          })
        ).toBe(false)
      flush()
      const prompt = await screen.findByRole('textbox', { name: 'Ask the agent' })
      await waitFor(() => expect(document.activeElement).toBe(prompt))
      expect(f.agent.threads.activeId.now).toBe(f.id)
      expect(f.agent.threads.deskNow()?.id).not.toBe(f.id)
    }
  )

  it('summons/minimizes with the canonical request and releases its global shortcut on disposal', async () => {
    const capture = OBSERVE!.diagnostics.capture()
    const f = fixture()
    const view = render(() => <AgentDock model={f.model} />)
    cleanups.push(() => view.unmount())
    flush()
    f.agent.desk.summon()
    flush()
    const dialog = await screen.findByRole('dialog', { name: 'Ask the agent' })
    expect(dialog.getAttribute('aria-modal')).toBe('false')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    flush()
    expect(screen.queryByRole('dialog', { name: 'Ask the agent' })).toBeNull()
    fireEvent.keyDown(document.body, { key: 'i', ctrlKey: true })
    flush()
    await screen.findByRole('dialog', { name: 'Ask the agent' })
    view.unmount()
    const event = new KeyboardEvent('keydown', { key: 'i', ctrlKey: true, cancelable: true })
    document.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    checkDiagnostics(capture)
  })
})

/** The pane of a thread, with the agent as the session lends it. */
function showAgent(id: string, part: LatePart<AgentView>) {
  const session = {
    tab: { kind: 'agent', id: 'agent-tab', path: '', threadId: id },
    resources: [],
    viewState: {}
  } as unknown as EditorSession
  const [chrome, setChrome] = createSignal<() => unknown>(() => null)
  const shown = showSession({ createPane: agentPane }, null, {
    provide: () => setContext(AgentViewKey, part),
    // The toolbar follows the commands of the pane, and the services follow the toolbar.
    services: () => ({ fontSize: chrome()() ? 14 : 13 })
  })
  setChrome(() => shown.handle)
  cleanups.push(shown.dispose)
  return { ...shown, open: () => shown.select(session) }
}

it('opens a thread once it is settled, although its services follow its commands', async () => {
  const f = fixture()
  const part = { error: () => null, load: async () => f.model, show() {} }
  const shown = showAgent(
    f.id,
    Object.assign(() => f.model, part)
  )
  expect(shown.pane()).toBeNull()
  expect(shown.handle()).toBeNull()
  shown.open()
  await whenSettled()
  // Its threads still load, so it would show too little at first and then move.
  expect(f.agent.changes.loading.now).toBe(true)
  expect(shown.pane()).toBeNull()
  await waitFor(() => expect(shown.pane()).not.toBeNull())
  const pane = shown.pane()
  expect(pane).toMatchObject({ type: 'feature', model: { threadId: f.id } })
  expect(shown.handle()).not.toBeNull()
  await whenSettled()
  expect(shown.pane()).toBe(pane)
  shown.select(null)
  await whenSettled()
  expect(shown.pane()).toBeNull()
  expect(shown.handle()).toBeNull()
})

it('says when the code of the agent did not load, and tries again', async () => {
  const f = fixture()
  await waitFor(() => expect(f.agent.changes.loading.now).toBe(false))
  const load = vi.fn(async () => () => f.model)
  load.mockRejectedValueOnce(new Error('offline'))
  const shown = showAgent(f.id, createLatePart(load))
  shown.open()
  await waitFor(() => expect(shown.pane()).toMatchObject({ type: 'error', message: 'offline' }))
  expect(shown.handle()).toBeNull()
  const failed = shown.pane()
  if (failed?.type === 'error') failed.retry?.()
  await waitFor(() => expect(shown.pane()).toMatchObject({ type: 'feature' }))
})

it('keeps queued follow-up controls stable while the current canonical turn streams', async () => {
  const f = fixture()
  await waitFor(() => expect(f.agent.changes.loading.now).toBe(false))
  let stream!: ReadableStreamDefaultController<Uint8Array>
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              stream = controller
            }
          })
        )
    )
  )
  const turn = f.agent.turns.submit(f.id, 'First request')
  await waitFor(() => expect(stream).toBeTruthy())
  f.agent.next.setDraft(f.id, 'Then update the animation')
  await f.agent.turns.submit(f.id)
  mountThread(f)
  const remove = await screen.findByRole('button', { name: 'Remove queued message' })
  stream.enqueue(
    new TextEncoder().encode(
      `${JSON.stringify({ type: 'text', id: 'stream', text: 'Working on the first request', mode: 'replace' })}\n`
    )
  )
  await screen.findByText('Working on the first request')
  expect(screen.getByRole('button', { name: 'Remove queued message' })).toBe(remove)
  fireEvent.click(remove)
  flush()
  expect(f.agent.next.queuedNow(f.id)).toEqual([])
  stream.close()
  await turn
})

it('shows the threads that the agent already knows when its view is made', async () => {
  const thread = createAgentThread({
    id: 'one',
    provider: 'codex',
    model: 'gpt-5',
    effort: 'medium'
  })
  const f = fixture({ stored: [{ ...thread, title: 'Stored' }] })
  await waitFor(() => expect(f.agent.changes.loading.now).toBe(false))
  const scope = createLifetime()
  cleanups.push(() => scope.dispose())
  expect(scope.run(() => createAgentView(f.agent, f.report))!.titleOf('one')).toBe('Stored')
})

it('a streamed reply changes the messages of its own thread and nothing else', async () => {
  const f = fixture({
    stored: [
      createAgentThread({ id: 'one', provider: 'codex', model: 'gpt-5', effort: 'medium' }),
      createAgentThread({ id: 'two', provider: 'codex', model: 'gpt-5', effort: 'medium' })
    ]
  })
  await waitFor(() => expect(f.model.threads().some(thread => thread.id === 'two')).toBe(true))
  await waitFor(() => expect(f.agent.changes.loading.now).toBe(false))
  let stream!: ReadableStreamDefaultController<Uint8Array>
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(new ReadableStream({ start: controller => void (stream = controller) }))
    )
  )
  const send = (text: string) =>
    stream.enqueue(
      new TextEncoder().encode(
        `${JSON.stringify({ type: 'text', id: 'stream', text, mode: 'replace' })}\n`
      )
    )
  const turn = f.agent.turns.submit('one', 'First request')
  await waitFor(() => expect(stream).toBeTruthy())
  send('Working')
  const threadOf = (id: string) => f.model.thread(id)!
  const shown = (id: string) => JSON.stringify(threadOf(id).messages)
  await waitFor(() => expect(shown('one')).toContain('Working'))
  const message = threadOf('one').messages.at(-1)
  const changed = await followChanges({
    threads: f.model.threads,
    limits: () => f.agent.providers.limits.value,
    'one.status': () => threadOf('one').status,
    'one.run': () => threadOf('one').run,
    'one.messages': () => shown('one'),
    'two.title': () => threadOf('two').title,
    'two.status': () => threadOf('two').status,
    'two.messages': () => shown('two')
  })
  expect(
    await changed(async () => {
      send('Working on it')
      await waitFor(() => expect(shown('one')).toContain('Working on it'))
    })
  ).toEqual(['one.messages'])
  expect(threadOf('one').messages.at(-1)).toBe(message)
  stream.close()
  await turn
})
