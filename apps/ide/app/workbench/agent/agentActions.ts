import { createMemo } from '@solidjs/signals'
import type { ActionKeybind, AppAction } from '~/shell/actions/actions'
import type { LatePart } from '~/shared/latePart'
import type { AgentController } from './agentController'

const HOUR = 3_600_000

/** Shortcuts that also work while the user types to the agent. */
const AGENT_KEYBINDS = {
  next: { key: 'j', primary: true, shift: true },
  done: { key: 'k', primary: true, shift: true },
  snooze: { key: 'h', primary: true, shift: true }
} satisfies Record<string, ActionKeybind>

/**
 * Commands for the thread the user looks at, and to get to the next one that needs them. `project`
 * is another object each time that one opens.
 */
export function agentActions(
  agent: LatePart<AgentController>,
  project: () => unknown
): AppAction[] {
  const shown = () => {
    const threads = agent()?.threads
    const id = threads?.activeId.value
    return id && threads?.visible.value[id] ? id : null
  }
  /** For the thread on screen, so the agent is there already. */
  const act = (run: (agent: AgentController, id: string) => void) => () => {
    const id = shown()
    if (id) run(agent()!, id)
  }
  /** For the project it was chosen in: another one can open while the agent loads. */
  const actLate = (run: (agent: AgentController) => void) => async () => {
    const chosenIn = project()
    const loaded = await agent.load()
    if (project() === chosenIn) run(loaded)
  }
  const base = { category: 'Agent', control: 'button' } as const
  const onThread = { ...base, when: () => !!shown() }
  return [
    {
      ...base,
      id: 'agent.nextThread',
      title: 'Go to Next Thread That Needs You',
      icon: 'i-lucide-arrow-right',
      defaultKeybind: AGENT_KEYBINDS.next,
      when: ctx => ctx.hasProject,
      run: actLate(agent => agent.actions.openNextWaiting())
    },
    {
      ...base,
      id: 'agent.newThread',
      title: 'New Agent Thread',
      icon: 'i-lucide-plus',
      when: ctx => ctx.hasProject,
      run: actLate(agent => agent.actions.create())
    },
    {
      ...onThread,
      id: 'agent.done',
      title: 'Mark Thread as Done and Go to Next',
      icon: 'i-lucide-check',
      defaultKeybind: AGENT_KEYBINDS.done,
      run: act((agent, id) => {
        agent.actions.settle(id)
        agent.actions.openNextWaiting()
      })
    },
    {
      ...onThread,
      id: 'agent.snooze',
      title: 'Snooze Thread for an Hour',
      icon: 'i-lucide-moon',
      defaultKeybind: AGENT_KEYBINDS.snooze,
      run: act((agent, id) => {
        agent.actions.snooze(id, Date.now() + HOUR)
        agent.actions.openNextWaiting()
      })
    },
    {
      ...onThread,
      id: 'agent.fork',
      title: 'Fork Thread',
      icon: 'i-lucide-git-fork',
      run: act((agent, id) => agent.actions.fork(id))
    },
    {
      ...onThread,
      id: 'agent.sideChat',
      title: 'Start Side Chat',
      icon: 'i-lucide-message-circle',
      run: act((agent, id) => agent.actions.sideChat(id))
    },
    {
      ...onThread,
      id: 'agent.archive',
      title: 'Archive Thread',
      icon: 'i-lucide-archive',
      run: act((agent, id) => agent.removal.archive(id))
    },
    {
      ...base,
      id: 'agent.undo',
      title: 'Undo Last Thread Change',
      icon: 'i-lucide-undo-2',
      when: () => !!agent()?.threads.undoable.value,
      run: () => agent()?.threads.undo()
    }
  ]
}

/** How many drafts the Build menu offers. */
const TESTED_LIMIT = 8

/**
 * What Build uses: a thread's draft, or the project again. The list changes only when what
 * the menu shows does.
 */
export function draftTestActions(part: LatePart<AgentController>): () => AppAction[] {
  const drafts = createMemo(() => {
    const agent = part()
    if (!agent?.providers.native) return '[]'
    const tested = agent.test.shown()
    const changed = new Set(agent.changes.list.value.map(entry => entry.threadId))
    const shown = agent.threads.list.value
      .filter(
        thread =>
          thread.id === tested ||
          (changed.has(thread.id) && !thread.archivedAt && (!thread.draftOver || thread.take))
      )
      .sort(
        (a, b) => Number(b.id === tested) - Number(a.id === tested) || b.updatedAt - a.updatedAt
      )
      .slice(0, TESTED_LIMIT)
      .map(({ id, title }) => ({ id, title }))
      // Its order would change with every message.
      .sort((a, b) => a.title.localeCompare(b.title))
    return JSON.stringify(shown)
  })
  const base = {
    category: 'Build',
    menuGroup: 'Build',
    menuSection: 'Test',
    when: (ctx: { hasProject: boolean }) => ctx.hasProject
  } as const
  return createMemo((): AppAction[] => [
    ...(JSON.parse(drafts()) as { id: string; title: string }[]).map(
      ({ id, title }): AppAction => ({
        ...base,
        id: `work.test.${id}`,
        title: `Test “${title}”`,
        description: 'Build this agent thread’s changes',
        icon: 'i-lucide-git-compare-arrows',
        control: 'toggle',
        pressed: () => part()?.test.shown() === id,
        run: () => void part()?.test.start(id)
      })
    ),
    {
      ...base,
      id: 'work.test.stop',
      title: 'Back to the Project',
      description: 'Build without the thread’s changes',
      icon: 'i-lucide-undo-2',
      when: ctx => ctx.hasProject && (part()?.test.shown() ?? null) !== null,
      run: () => void part()?.test.stop()
    }
  ])
}
