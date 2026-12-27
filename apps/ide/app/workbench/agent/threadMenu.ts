import type { AgentController } from './useAgentSidebar'
import { formatDeadline } from './threadStatus'

export type ThreadMenuItem = {
  id: string
  label: string
  icon?: string
  disabled?: boolean
  danger?: boolean
  children?: ThreadMenuItem[][]
}

const HOUR = 3_600_000

/** When a snooze may end; `null` waits for the user. */
export function snoozeChoices(now = Date.now()): { label: string; until: number | null }[] {
  const at = (days: number, hour: number) => {
    const date = new Date(now)
    date.setDate(date.getDate() + days)
    date.setHours(hour, 0, 0, 0)
    return date.getTime()
  }
  const day = new Date(now).getDay()
  return [
    { label: 'For an hour', until: now + HOUR },
    ...(at(0, 18) > now + HOUR ? [{ label: 'Until this evening', until: at(0, 18) }] : []),
    { label: 'Until tomorrow', until: at(1, 9) },
    // On Sunday that is tomorrow as well.
    ...(day === 0 ? [] : [{ label: 'Until Monday', until: at(8 - day, 9) }]),
    { label: 'Until I wake it', until: null }
  ]
}

/** Everything a thread offers, for its row in the sidebar and its own header alike. */
export function threadMenu(agent: AgentController, id: string): ThreadMenuItem[][] {
  const state = agent.snapshot()
  const thread = state.threads.find(entry => entry.id === id)
  if (!thread) return []
  const running = !!state.runs[id]
  const blocked = agent.blocksRemoval(id, 'deleting')
  const status = state.statuses[id]
  const resetsAt = thread.messages.findLast(message => message.limit)?.limit?.resetsAt
  const now = Date.now()
  const aside = !!thread.snooze || !!thread.resumeAt || !!thread.waits
  return [
    [
      ...(running ? [{ id: 'stop', label: 'Stop', icon: 'square' }] : []),
      ...(!running && status?.kind === 'limited' && resetsAt && !thread.resumeAt
        ? [
            {
              id: 'resume',
              label: `Continue at ${formatDeadline(resetsAt)}`,
              icon: 'alarm-clock'
            }
          ]
        : []),
      ...(!running && state.sections[id] !== 'done'
        ? [{ id: 'settle', label: 'Mark as done', icon: 'check' }]
        : []),
      aside
        ? { id: 'wake', label: thread.waits ? 'Start now' : 'Wake up', icon: 'alarm-clock-off' }
        : {
            id: 'snooze',
            label: 'Snooze',
            icon: 'moon',
            children: [
              snoozeChoices(now).map(choice => ({
                id: `snooze:${choice.until ?? ''}`,
                label: choice.label
              }))
            ]
          },
      {
        id: 'pin',
        label: thread.pinnedAt ? 'Unpin' : 'Pin',
        icon: thread.pinnedAt ? 'pin-off' : 'pin'
      }
    ],
    thread.side
      ? []
      : [
          {
            id: 'fork',
            label: 'Fork',
            icon: 'git-fork',
            disabled: !thread.messages.length
          },
          { id: 'side', label: 'Side chat', icon: 'message-circle' }
        ],
    [
      { id: 'rename', label: 'Rename', icon: 'pencil' },
      thread.archivedAt
        ? { id: 'unarchive', label: 'Move out of archive', icon: 'archive-restore' }
        : {
            id: 'archive',
            label: 'Archive',
            icon: 'archive',
            disabled: !!agent.blocksRemoval(id, 'archiving')
          },
      ...(blocked?.kind === 'changes'
        ? [
            {
              id: 'review-pending',
              label: `Keep or reject changes in “${blocked.thread.title}” before deleting`,
              icon: 'files'
            }
          ]
        : []),
      { id: 'delete', label: 'Delete', icon: 'trash-2', danger: true, disabled: !!blocked }
    ]
  ].filter(group => group.length)
}

export function runThreadMenu(agent: AgentController, id: string, item: string) {
  if (item.startsWith('snooze:')) return agent.snooze(id, Number(item.slice(7)) || null)
  switch (item) {
    case 'stop':
      return agent.stop(id)
    case 'resume':
      return agent.resumeAtReset(id)
    case 'settle':
      return agent.settle(id)
    case 'wake':
      return agent.wake(id)
    case 'pin':
      return agent.togglePin(id)
    case 'fork':
      return agent.forkThread(id)
    case 'side':
      return agent.sideChat(id)
    case 'rename':
      return agent.beginRename(id)
    case 'archive':
      return agent.archiveThread(id)
    case 'unarchive':
      return agent.unarchiveThread(id)
    case 'review-pending': {
      const blocked = agent.blocksRemoval(id, 'deleting')
      if (blocked?.kind === 'changes') agent.openThread(blocked.thread.id)
      return
    }
    case 'delete':
      return agent.deleteThread(id)
  }
}
