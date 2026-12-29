import { createLifetime } from '~/runtime/owner'
import { createEffect, createMemo, createRoot, createSignal, setContext } from '@solidjs/signals'
import { render, fireEvent } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { flush, OBSERVE } from 'solid-js'
import { whenSettled } from '~/runtime/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAgentController,
  type AgentController
} from '../../../app/workbench/agent/useAgentSidebar'
import { createAgentThread, type AgentThread } from '../../../app/workbench/agent/threads'
import { draftIdOf } from '../../../app/workbench/agent/drafts'
import type { AgentWorkspace } from '../../../app/workbench/agent/workspace'
import { createMemoryThreadStore } from '../../../app/workbench/agent/threadStore'
import { withDrafts, type DraftStore } from '../../../test/agentDrafts'
import type { SidebarHost } from '../../../app/shared/sidebarHost'
import { NativeAgentKey, useNativeAgent } from './useNativeAgent'
import { useNativeAgentPane } from './useNativeAgentPane'
import type { NativePaneAdapterInput } from '../editor/nativePaneInput'
import type { AgentServices } from '../../agent/contracts'
import { AgentThreadEditor } from '../../agent/AgentThreadEditor'
import { AgentReviewEditor } from '../../agent/AgentReviewEditor'
import { NativeAgent } from '../../agent/NativeAgent'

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
  let model!: AgentServices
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
    model = useNativeAgent({ shell: { agent } }, report)
  })
  cleanups.push(() => scope.dispose())
  agent.observeHostStatus({
    providers: [
      { id: 'claude', label: 'Claude Code', available: true, detail: null },
      { id: 'codex', label: 'Codex', available: true, detail: null }
    ]
  })
  agent.newThread()
  const id = options.stored?.[0]?.id ?? agent.snapshot().activeId!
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
    <AgentThreadEditor
      model={{
        state: { agent: f.model.state, threadId: f.id },
        commands: f.model.commands
      }}
    />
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
    expect(f.agent.draftOf(f.id)).toBe('Where do cows spawn?')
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
    expect(screen.queryByText(/Explored 1 file/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Worked for .* · Read 1 file/ }))
    flush()
    expect(screen.getByRole('log', { name: 'Agent transcript' }).textContent).toContain(
      'Explored 1 file'
    )
    fireEvent.click(screen.getByRole('button', { name: /^Thought/ }))
    flush()
    expect(screen.getByText('Checking spawn rules.')).toBeTruthy()
    expect(
      f.agent.snapshot().threads[0]!.messages.some(message => message.text.includes('Cows spawn'))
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
    await f.agent.submit(f.id, 'Fix the cow')
    mountThread(f)
    expect(await screen.findByText('Provider is busy')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Copy', exact: true })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByText('Recovered reply')
    const turns = fetch.mock.calls.filter(([url]) => String(url).includes('turn'))
    expect(turns).toHaveLength(2)
    expect(JSON.parse(turns[1]![1].body).prompt).toBe('Fix the cow')
  })
  it('retains requested file icons through draft and streamed publications and clears them on project retirement', async () => {
    const f = fixture()
    await whenSettled()
    const owner = f.model.state.owner
    const path = 'BP/entities/cow.json'
    f.model.commands.requestIcon(owner, path)
    await whenSettled()
    expect(f.model.state.icons[path]).toEqual({ icon: 'file' })
    f.agent.setDraft(f.id, 'Keep the icon mounted')
    await whenSettled()
    expect(f.model.state.icons[path]).toEqual({ icon: 'file' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        events([
          { type: 'text', id: 'reply', text: 'Still here', mode: 'replace' },
          { type: 'done' }
        ])
      )
    )
    await f.agent.submit(f.id)
    await whenSettled()
    expect(f.model.state.icons[path]).toEqual({ icon: 'file' })
    f.host.projectKey = 'new-icon-owner'
    await whenSettled()
    expect(f.model.state.icons).toEqual({})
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
    await f.model.commands.dispatch(f.model.state.owner, {
      type: 'mentions',
      thread: f.id,
      paths: ['BP/entities/cow.json']
    })
    expect(f.agent.mentionsOf(f.id)).toEqual(['BP/entities/cow.json'])
    await screen.findByRole('button', { name: 'Remove BP/entities/cow.json' })
    fireEvent.click(screen.getByRole('button', { name: 'Include current file' }))
    flush()
    expect(f.agent.snapshot().includeActiveFile).toBe(false)
    await f.model.commands.dispatch(f.model.state.owner, {
      type: 'provider',
      thread: f.id,
      value: 'codex'
    })
    expect(f.agent.snapshot().threads[0]!.provider).toBe('codex')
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
    await waitFor(() => expect(f.agent.changesetFor(take.id)).not.toBeNull())
    const owner = f.agent.snapshot().projectGeneration
    const menu = f.model.commands.threadMenu(owner, job.id).flat()
    expect(menu.find(item => item.id === 'archive')?.disabled).toBe(false)
    expect(menu.find(item => item.id === 'delete')?.disabled).toBe(true)
    const review = menu.find(item => item.label.includes('Ghost A'))!
    expect(review.label).toMatch(/Keep or reject/)
    await f.model.commands.dispatch(owner, { type: 'threadMenu', thread: job.id, item: review.id })
    expect(f.bridge.openThreadTab).toHaveBeenLastCalledWith(take.id, take.title)
    mountThread(f)
    fireEvent.click(await screen.findByRole('button', { name: 'Use this take' }))
    await waitFor(() =>
      expect(f.agent.changesetFor(job.id)?.entries[0]?.path).toBe('RP/ghost.json')
    )
    await waitFor(() => expect(f.agent.snapshot().reviewing).toEqual([]))
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(f.agent.changesetFor(take.id)).toBeNull())
    expect(f.agent.changesetFor(job.id)?.entries[0]?.path).toBe('RP/ghost.json')
    expect(
      f.model.commands
        .threadMenu(owner, take.id)
        .flat()
        .find(item => item.id === 'delete')?.disabled
    ).toBe(false)
  })

  it('removes a restored review card once its changes are kept from the thread', async () => {
    const f = fixture({ reviewPaths: ['BP/entities/one.json', 'BP/entities/two.json'] })
    await waitFor(() => expect(f.agent.snapshot().reviewLoading).toBe(false))
    mountThread(f)
    await screen.findByRole('button', { name: 'Agent changes' })
    fireEvent.click(screen.getByRole('button', { name: 'Keep all' }))
    flush()
    await waitFor(() => expect(f.agent.changesetFor(f.id)).toBeNull())
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Agent changes' })).toBeNull())
    expect(f.model.state.threads.find(thread => thread.id === f.id)?.review).toBeNull()
  })

  it.each(['Use the agent’s', 'Use mine'])('settles a review tab conflict with %s', async label => {
    const path = 'BP/entities/one.json'
    const f = fixture({ reviewPaths: [path] })
    await waitFor(() => expect(f.agent.snapshot().reviewLoading).toBe(false))
    f.files[path] = 'mine'
    await f.agent.acceptChanges(f.agent.changesetFor(f.id)!.id, [path])
    const review = render(() => (
      <AgentReviewEditor
        model={{
          state: { agent: f.model.state, threadId: f.id, file: path },
          commands: f.model.commands
        }}
      />
    ))
    cleanups.push(() => review.unmount())
    flush()
    const tab = within(review.container)
    await tab.findByText('The project changed the same lines.')
    fireEvent.click(tab.getByRole('button', { name: label }))
    flush()
    await waitFor(() => expect(f.agent.changesetFor(f.id)).toBeNull())
    expect(f.files[path]).toBe(label === 'Use mine' ? 'mine' : '{}')
  })

  it('reviews one file without accepting siblings and rejects stale approvals/project commands', async () => {
    const f = fixture({ reviewPaths: ['BP/entities/one.json', 'BP/entities/two.json'] })
    await waitFor(() => expect(f.agent.snapshot().reviewLoading).toBe(false))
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
        model={{
          state: {
            agent: f.model.state,
            threadId: f.id,
            file: 'BP/entities/one.json'
          },
          commands: f.model.commands
        }}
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
      expect(f.agent.changesetFor(f.id)?.entries.map(entry => entry.path)).toEqual([
        'BP/entities/two.json'
      ])
    )
    // Deciding the open file moves the review tab to the next undecided one.
    expect(f.bridge.openReviewTab).toHaveBeenLastCalledWith(f.id, 'BP/entities/two.json')
    const decide = vi.spyOn(f.agent, 'decidePermission')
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
    const permissionTurn = f.agent.submit(f.id, 'Run the reviewed command')
    await waitFor(() => expect(f.agent.snapshot().pending?.requestId).toBe('latest'))
    const owner = f.model.state.owner
    await f.model.commands.dispatch(owner, {
      type: 'permission',
      thread: f.id,
      request: 'retired',
      allow: true,
      always: false
    })
    expect(decide).not.toHaveBeenCalled()
    finishPermission()
    await permissionTurn
    f.host.projectKey = 'replacement'
    await f.model.commands.dispatch(owner, { type: 'draft', thread: null, value: 'stale' })
    expect(f.model.state.newDraft).not.toBe('stale')
    f.retire()
    await f.model.commands.dispatch(f.model.state.owner, {
      type: 'draft',
      thread: null,
      value: 'retired'
    })
    expect(f.model.state.newDraft).not.toBe('retired')
  })
  it('keeps the summon composer compact and preserves its draft and return focus when minimized', async () => {
    const f = fixture()
    const editor = document.createElement('button')
    editor.textContent = 'Editor focus target'
    document.body.append(editor)
    cleanups.push(() => editor.remove())
    const view = render(() => <NativeAgent model={f.model} />)
    cleanups.push(() => view.unmount())
    flush()
    editor.focus()
    f.agent.requestSummon()
    flush()
    const input = (await screen.findByRole('textbox', {
      name: 'Ask the agent'
    })) as HTMLTextAreaElement
    await waitFor(() => expect(document.activeElement).toBe(input))
    expect(input.rows).toBe(1)
    expect(input.closest('[data-appearance="plain"]')).toBeTruthy()
    fireEvent.input(input, { target: { value: 'Keep this draft when minimized' } })
    flush()
    expect(f.agent.draftOf(f.agent.snapshot().deskId!)).toBe('Keep this draft when minimized')
    expect(f.agent.draftOf(f.id)).toBe('')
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
    await f.agent.refreshStatus()
    flush()
    await screen.findByRole('button', { name: 'Set up' })
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    expect(reopened.disabled).toBe(true)
    expect(reopened.value).toBe('Keep this draft when minimized')
  })
  it('holds the summon pill while provider status resolves and expands only into the connected panel', async () => {
    const f = fixture()
    f.agent.observeHostStatus(null)
    let land!: () => void
    const refreshed = new Promise<void>(resolve => {
      land = resolve
    })
    const model = {
      ...f.model,
      commands: {
        ...f.model.commands,
        dispatch: async (
          owner: number,
          action: Parameters<typeof f.model.commands.dispatch>[1]
        ) => {
          if (action.type !== 'refresh') return f.model.commands.dispatch(owner, action)
          await refreshed
          f.agent.observeHostStatus({
            providers: [{ id: 'claude', label: 'Claude Code', available: true, detail: null }]
          })
        }
      }
    }
    const view = render(() => <NativeAgent model={model} />)
    cleanups.push(() => view.unmount())
    flush()
    f.agent.requestSummon()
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
    await waitFor(() => expect(f.agent.snapshot().reviewLoading).toBe(false))
    f.agent.newThread()
    expect(f.agent.snapshot().activeId).not.toBe(f.id)
    const view = render(() => <NativeAgent model={f.model} />)
    cleanups.push(() => view.unmount())
    flush()
    fireEvent.click(await screen.findByRole('button', { name: /2 changes to review/ }))
    flush()
    await screen.findByRole('textbox', { name: 'Ask the agent' })
    fireEvent.click(await screen.findByRole('button', { name: /^Keep the changes of/ }))
    await waitFor(() => expect(f.agent.changesetFor(f.id)).toBeNull())
  })

  it.each(['request', 'Cmd+I', 'Ctrl+I'] as const)(
    'opens the Desk through %s also beside a visible thread',
    async trigger => {
      const f = fixture()
      mountThread(f)
      await waitFor(() =>
        expect(f.model.state.threads.find(thread => thread.id === f.id)?.visible).toBe(true)
      )
      const view = render(() => (
        <>
          <button>Other editor</button>
          <NativeAgent model={f.model} />
        </>
      ))
      cleanups.push(() => view.unmount())
      flush()
      const editor = screen.getByRole('button', { name: 'Other editor' })
      editor.focus()
      if (trigger === 'request') f.agent.requestSummon()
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
      expect(f.agent.snapshot().activeId).toBe(f.id)
      expect(f.agent.snapshot().deskId).not.toBe(f.id)
    }
  )

  it('summons/minimizes with the canonical request and releases its global shortcut on disposal', async () => {
    const capture = OBSERVE!.diagnostics.capture()
    const f = fixture()
    const view = render(() => <NativeAgent model={f.model} />)
    cleanups.push(() => view.unmount())
    flush()
    f.agent.requestSummon()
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

it('admits an Agent pane only after context readiness and keeps its connection through plain context refreshes', async () => {
  const f = fixture()
  const context = createSignal<Record<string, unknown> | null>(null)
  let acceptedContext: Record<string, unknown> | null = null
  const publishContext = (value: Record<string, unknown> | null) => {
    acceptedContext = value
    context[1](value)
  }
  const session = createSignal({ tab: { kind: 'agent', id: 'agent-tab', threadId: f.id } })
  const scope = createLifetime()
  const adapter = scope.run(() => {
    setContext(NativeAgentKey, f.model)
    return useNativeAgentPane({
      key: createMemo(() => 'agent-key'),
      session: session[0],
      context: context[0],
      props: createMemo(() => ({ threadId: f.id })),
      loading: () => false,
      error: () => null,
      isCurrent: (value: unknown) => acceptedContext !== null && value === session[0](),
      retry() {},
      binding: {}
    } as unknown as NativePaneAdapterInput)
  })!
  cleanups.push(() => scope.dispose())
  expect(adapter.pane()).toBeNull()
  publishContext({ tab: session[0]().tab })
  await whenSettled()
  const connection = adapter.pane()!
  publishContext({ tab: session[0]().tab, actions: [] })
  await whenSettled()
  expect(adapter.pane()).toBe(connection)
  const commands = connection.model.commands as AgentServices['commands']
  publishContext(null)
  await commands.dispatch(f.model.state.owner, {
    type: 'draft',
    thread: f.id,
    value: 'retired command'
  })
  expect(f.agent.draftOf(f.id)).not.toBe('retired command')
  await whenSettled()
  expect(adapter.pane()).toBeNull()
})

it('keeps queued follow-up controls stable while the current canonical turn streams', async () => {
  const f = fixture()
  await waitFor(() => expect(f.agent.snapshot().reviewLoading).toBe(false))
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
  const turn = f.agent.submit(f.id, 'First request')
  await waitFor(() => expect(stream).toBeTruthy())
  f.agent.setDraft(f.id, 'Then update the animation')
  await f.agent.submit(f.id)
  mountThread(f)
  const remove = await screen.findByRole('button', { name: 'Remove queued message' })
  stream.enqueue(
    new TextEncoder().encode(
      `${JSON.stringify({ type: 'text', id: 'stream', text: 'Working on the first request', mode: 'replace' })}\n`
    )
  )
  await waitFor(() =>
    expect(f.agent.snapshot().threads[0]!.messages.some(message => message.id === 'stream')).toBe(
      true
    )
  )
  flush()
  expect(screen.getByRole('button', { name: 'Remove queued message' })).toBe(remove)
  fireEvent.click(remove)
  flush()
  expect(f.agent.queuedEntriesOf(f.id)).toEqual([])
  stream.close()
  await turn
})

it('a streamed reply changes the messages of its own thread and nothing else', async () => {
  const f = fixture({
    stored: [
      createAgentThread({ id: 'one', provider: 'codex', model: 'gpt-5', effort: 'medium' }),
      createAgentThread({ id: 'two', provider: 'codex', model: 'gpt-5', effort: 'medium' })
    ]
  })
  await waitFor(() => expect(f.model.state.threads.some(thread => thread.id === 'two')).toBe(true))
  await waitFor(() => expect(f.agent.snapshot().reviewLoading).toBe(false))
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
  const turn = f.agent.submit('one', 'First request')
  await waitFor(() => expect(stream).toBeTruthy())
  send('Working')
  const threadOf = (id: string) => f.model.state.threads.find(thread => thread.id === id)!
  const shown = (id: string) => JSON.stringify(threadOf(id).messages)
  await waitFor(() => expect(shown('one')).toContain('Working'))
  const changed: string[] = []
  const stop = createRoot(dispose => {
    const follow = (name: string, read: () => unknown) =>
      createEffect(read, () => void changed.push(name), { defer: true })
    follow('threads', () => f.model.state.threads)
    follow('limits', () => f.model.state.limits)
    follow('one.status', () => threadOf('one').status)
    follow('one.run', () => threadOf('one').run)
    follow('one.messages', () => shown('one'))
    follow('two.title', () => threadOf('two').title)
    follow('two.status', () => threadOf('two').status)
    follow('two.messages', () => shown('two'))
    return dispose
  })
  cleanups.push(stop)
  flush()
  const message = threadOf('one').messages.at(-1)
  send('Working on it')
  await waitFor(() => expect(shown('one')).toContain('Working on it'))
  flush()
  expect(new Set(changed)).toEqual(new Set(['one.messages']))
  expect(threadOf('one').messages.at(-1)).toBe(message)
  stream.close()
  await turn
})
