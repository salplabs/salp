import { createMemo } from '@solidjs/signals'
import type { ActionKeybind, IdeAction } from '~/utils/actions'
import type { AgentController } from './useAgentSidebar'
import { snoozeChoices } from './threadMenu'

/** Shortcuts that also work while the user types to the agent. */
const AGENT_KEYBINDS = {
  next: { key: 'j', primary: true, shift: true },
  done: { key: 'k', primary: true, shift: true },
  snooze: { key: 'h', primary: true, shift: true }
} satisfies Record<string, ActionKeybind>

/** Commands for the thread the user looks at, and to get to the next one that needs them. */
export function agentActions(agent: AgentController): IdeAction[] {
  const shown = () => {
    const id = agent.activeId()
    return id && agent.paneVisible(id) ? id : null
  }
  const act = (run: (id: string) => void) => () => {
    const id = shown()
    if (id) run(id)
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
      run: () => void agent.openNextWaiting()
    },
    {
      ...base,
      id: 'agent.newThread',
      title: 'New Agent Thread',
      icon: 'i-lucide-plus',
      when: ctx => ctx.hasProject,
      run: agent.newThread
    },
    {
      ...onThread,
      id: 'agent.done',
      title: 'Mark Thread as Done and Go to Next',
      icon: 'i-lucide-check',
      defaultKeybind: AGENT_KEYBINDS.done,
      run: act(id => {
        agent.settle(id)
        agent.openNextWaiting()
      })
    },
    {
      ...onThread,
      id: 'agent.snooze',
      title: 'Snooze Thread for an Hour',
      icon: 'i-lucide-moon',
      defaultKeybind: AGENT_KEYBINDS.snooze,
      run: act(id => {
        agent.snooze(id, snoozeChoices()[0]!.until)
        agent.openNextWaiting()
      })
    },
    {
      ...onThread,
      id: 'agent.fork',
      title: 'Fork Thread',
      icon: 'i-lucide-git-fork',
      run: act(id => agent.forkThread(id))
    },
    {
      ...onThread,
      id: 'agent.sideChat',
      title: 'Start Side Chat',
      icon: 'i-lucide-message-circle',
      run: act(id => agent.sideChat(id))
    },
    {
      ...onThread,
      id: 'agent.archive',
      title: 'Archive Thread',
      icon: 'i-lucide-archive',
      run: act(agent.archiveThread)
    },
    {
      ...base,
      id: 'agent.undo',
      title: 'Undo Last Thread Change',
      icon: 'i-lucide-undo-2',
      when: () => !!agent.undoText(),
      run: agent.undo
    }
  ]
}

/** How many drafts the Build menu offers. */
const TESTED_LIMIT = 8

/**
 * What Build uses: a thread's draft, or the project again. Threads publish with every streamed
 * word, so the list changes only when what the menu shows does.
 */
export function draftTestActions(agent: AgentController): () => IdeAction[] {
  const drafts = createMemo(() => {
    if (!agent.nativeAgent) return '[]'
    const tested = agent.testing()
    const changed = new Set(agent.changesets().map(entry => entry.threadId))
    const shown = agent
      .threads()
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
  return createMemo((): IdeAction[] => [
    ...(JSON.parse(drafts()) as { id: string; title: string }[]).map(
      ({ id, title }): IdeAction => ({
        ...base,
        id: `work.test.${id}`,
        title: `Test “${title}”`,
        description: 'Build this agent thread’s changes',
        icon: 'i-lucide-git-compare-arrows',
        control: 'toggle',
        pressed: () => agent.testing() === id,
        run: () => void agent.testDraft(id)
      })
    ),
    {
      ...base,
      id: 'work.test.stop',
      title: 'Back to the Project',
      description: 'Build without the thread’s changes',
      icon: 'i-lucide-undo-2',
      when: ctx => ctx.hasProject && agent.testing() !== null,
      run: () => void agent.stopTesting()
    }
  ])
}
