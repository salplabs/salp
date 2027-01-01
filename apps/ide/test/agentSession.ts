import { vi } from 'vite-plus/test'
import { useToast } from '~/shell/notifications/useToast'
import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import type { AgentEvent } from '@salplabs/agent-host/protocol'
import {
  decideAgentPermission,
  fetchAgentStatus,
  streamAgentTurn,
  submitAgentTool
} from '~/workbench/agent/client'
import { createMemoryThreadStore, type ThreadStore } from '~/workbench/agent/threads/threadStore'
import {
  createMemoryToolImageStore,
  type ToolImageStore
} from '~/workbench/agent/tools/toolImageStore'
import type { AgentWorkspace } from '~/workbench/agent/tools/tools'
import { createAgentController, type AgentController } from '~/workbench/agent/agentController'
import { runView } from '~/workbench/agent/threads/run'
import { withDrafts, type DraftStore, type MemoryDraftOptions } from './agentDrafts'
import { mountOwner } from './owner'

/*
 * The agent over a project in memory. A test file that uses it mocks the connection to the agent
 * host with `vi.mock('./client', () => import('../../../test/agentClient'))`.
 */

export type Emit = (event: AgentEvent) => unknown

const mounted: ReturnType<typeof mountOwner>[] = []
export function setup(
  read = async () => '{}',
  imageStore: ToolImageStore = createMemoryToolImageStore(),
  threadStore: ThreadStore = createMemoryThreadStore(),
  draftStore: DraftStore = new Map()
) {
  const projectListeners = new Set<() => void>()
  let projectKey = 'first'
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
    projectPath: null,
    activePath: 'BP/entity.json',
    editorSelection: () => null,
    readText: read,
    listProjectFiles: () => [],
    openFile: vi.fn(),
    worktreeChanged: vi.fn(),
    refreshGitStatus: vi.fn(),
    withDirtyGuard: vi.fn(async (action: () => Promise<void>) => {
      await action()
      return true
    }),
    withFileGuard: vi.fn(async () => true)
  } as unknown as SidebarHost & { projectKey: string }
  const workspace: AgentWorkspace = {
    readText: vi.fn(read),
    listDirectory: vi.fn(async () => []),
    listFiles: vi.fn(async () => []),
    search: vi.fn(async () => []),
    writeBytes: vi.fn(async () => {}),
    writeText: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    diagnostics: async () => [],
    build: vi.fn(async () => ''),
    gitStatus: vi.fn(async () => ''),
    gitDiff: vi.fn(async () => '')
  }
  const lint = vi.fn<NonNullable<MemoryDraftOptions['lint']>>(() => [])
  const project = withDrafts({
    live: workspace,
    store: draftStore,
    project: () => projectKey,
    lint
  })
  /** Builds use one draft at a time, as the page does it. */
  let tested: string | null = null
  const bridge = {
    openThreadTab: vi.fn(),
    closeThreadTab: vi.fn(),
    retitleThreadTab: vi.fn(),
    drafts: {
      current: () => tested,
      shown: () => tested,
      move: vi.fn((draft: { id: string }) => void (tested = draft.id)),
      test: vi.fn(async (draft: { id: string }) => void (tested = draft.id)),
      changed: vi.fn(),
      stop: vi.fn(async () => void (tested = null))
    }
  }
  let agent!: AgentController
  const window = mountOwner(() => {
    agent = createAgentController(host, bridge, project, imageStore, threadStore)
  })
  mounted.push(window)
  agent.providers.observe({
    providers: [{ id: 'claude', label: 'Claude Code', available: true, detail: null }]
  })
  agent.actions.create()
  return {
    agent,
    host,
    workspace,
    lint,
    draftStore,
    bridge,
    project,
    /** Closes the window. */
    close: window.unmount,
    id: agent.threads.activeId.now!
  }
}

/** Reopening with the stores of an earlier setup finds its threads and drafts again. */
export function writableSetup(
  files: Record<string, string>,
  stores: { threads?: ThreadStore; drafts?: DraftStore } = {}
) {
  const read = async (path?: string) => (path && path in files ? files[path]! : null) as string
  const context = setup(read as () => Promise<string>, undefined, stores.threads, stores.drafts)
  vi.mocked(context.workspace.listFiles).mockImplementation(async () => Object.keys(files))
  vi.mocked(context.workspace.readText).mockImplementation(async path => files[path] ?? null)
  vi.mocked(context.workspace.writeText).mockImplementation(async (path, contents) => {
    files[path] = contents
  })
  vi.mocked(context.workspace.remove).mockImplementation(async path => {
    Reflect.deleteProperty(files, path)
  })
  return context
}

/** A turn that writes these files and ends. */
export const writes =
  (files: Record<string, string>, requestId = (path: string) => path) =>
  async (_request: unknown, emit: Emit) => {
    for (const [path, contents] of Object.entries(files))
      await emit({
        type: 'toolRequest',
        requestId: requestId(path),
        name: 'Write',
        input: { path, contents }
      })
  }

/** What a thread's turn shows, without waiting for the next update of the page. */
export function shownRun(agent: AgentController, threadId: string) {
  const run = agent.runs.findNow(threadId)
  return run && runView(run)
}

export const loadError = (agent: AgentController) =>
  agent.threads.conflict.now ?? agent.changes.error.now

/** What the last call of the provider was asked. */
export const lastTurn = () => vi.mocked(streamAgentTurn).mock.calls.at(-1)![0]

/** The first turn whose prompt has this text. */
export const turnOf = (text: string) =>
  vi.mocked(streamAgentTurn).mock.calls.find(([request]) => request.prompt.includes(text))?.[0]

/** A turn with a provider session that answers and ends. */
export const answers = (session: string, text: string) => async (_request: unknown, emit: Emit) => {
  await emit({ type: 'session', providerSessionId: session })
  await emit({ type: 'text', id: session, text, mode: 'replace' })
}

/** Turns by a part of their prompt, for threads that run side by side. */
export function script(turns: Record<string, (emit: Emit) => unknown>) {
  vi.mocked(streamAgentTurn).mockImplementation(async (request, emit) => {
    const key = Object.keys(turns).find(text => request.prompt.includes(text))
    if (key) await turns[key]!(emit)
  })
}

/** The agent uses a tool. */
export const call = (emit: Emit, name: string, input: Record<string, unknown>) =>
  emit({ type: 'toolRequest', requestId: crypto.randomUUID(), name, input } as AgentEvent)

/** For `script`: a turn that writes one file. */
export const write = (path: string, contents: string) => (emit: Emit) =>
  call(emit, 'Write', { path, contents })

/** The files a thread changed. */
export const paths = (agent: AgentController, id: string) =>
  agent.changes.findNow(id)?.entries.map(entry => entry.path) ?? []

export const titled = (agent: AgentController, title: string) =>
  agent.threads.list.now.find(thread => thread.title === title)!

/** Before each test. */
export function resetAgent() {
  localStorage.clear()
  vi.resetAllMocks()
  vi.mocked(fetchAgentStatus).mockResolvedValue({ providers: [] })
  vi.mocked(submitAgentTool).mockResolvedValue()
  vi.mocked(decideAgentPermission).mockResolvedValue()
}

/** After each test. */
export function closeAgents() {
  useToast().clear()
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
}
