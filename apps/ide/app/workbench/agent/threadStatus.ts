import type { AgentRunView } from './agentSession'
import type { AgentThread } from './threads'

export type ThreadStatus = {
  kind: 'approval' | 'question' | 'working' | 'limited' | 'failed' | 'woke' | 'done'
  label: string
}

/** One object each, so an unchanged status is the same value. */
const STATUS = {
  approval: { kind: 'approval', label: 'Needs approval' },
  question: { kind: 'question', label: 'Has a question' },
  working: { kind: 'working', label: 'Working' },
  limited: { kind: 'limited', label: 'Limit reached' },
  failed: { kind: 'failed', label: 'Failed' },
  woke: { kind: 'woke', label: 'Snooze over' },
  done: { kind: 'done', label: 'Done' }
} as const satisfies Record<ThreadStatus['kind'], ThreadStatus>

/** Most urgent first; a family of threads lists where its most urgent member belongs. */
export const THREAD_SECTIONS = ['needsYou', 'working', 'snoozed', 'done'] as const
export type ThreadSection = (typeof THREAD_SECTIONS)[number]

/** "15:40", or with the day when that is not today. */
export function formatDeadline(at: number, now = Date.now()): string {
  const date = new Date(at)
  const today = date.toDateString() === new Date(now).toDateString()
  return date.toLocaleString(undefined, {
    ...(today ? {} : { weekday: 'short', month: 'short', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit'
  })
}

/** The thread list is a to-do list: what waits for the user, what runs, what waits for later. */
export function threadSection(
  thread: Pick<AgentThread, 'finishedAt' | 'settledAt' | 'snooze' | 'resumeAt' | 'waits'>,
  status: ThreadStatus | null,
  hasChanges: boolean
): ThreadSection {
  if (status?.kind === 'approval' || status?.kind === 'question') return 'needsYou'
  if (isSnoozed(thread, status)) return 'snoozed'
  if (status?.kind === 'working') return 'working'
  if (hasChanges) return 'needsYou'
  const settled = (thread.settledAt ?? 0) >= (thread.finishedAt ?? 0) && !!thread.settledAt
  // A finished turn that changed nothing is only news.
  return status && status.kind !== 'done' && !settled ? 'needsYou' : 'done'
}

/** A snoozed thread keeps working; a failure or a question since then brings it back early. */
function isSnoozed(
  thread: Pick<AgentThread, 'finishedAt' | 'snooze' | 'resumeAt' | 'waits'>,
  status: ThreadStatus | null
): boolean {
  if (status?.kind === 'approval' || status?.kind === 'question') return false
  if (thread.resumeAt || thread.waits) return true
  if (!thread.snooze) return false
  const stopped = status?.kind === 'failed' || status?.kind === 'limited'
  return !(stopped && (thread.finishedAt ?? 0) > thread.snooze.at)
}

/** Why a thread rests and what ends that; null for one that does not. */
export function restLabel(
  thread: Pick<AgentThread, 'snooze' | 'resumeAt' | 'waits'>,
  titleOf: (id: string) => string | undefined
): string | null {
  const { waits, resumeAt, snooze } = thread
  if (waits) {
    if (waits.at === null) return 'Starts when you wake it'
    const after = waits.after.flatMap(id => titleOf(id) ?? [])
    if (after.length) return `Starts after ${after.join(' and ')}`
    return waits.at ? `Starts ${formatDeadline(waits.at)}` : 'Starts next'
  }
  if (resumeAt) return `Continues ${formatDeadline(resumeAt)}`
  if (!snooze) return null
  return snooze.until ? `Until ${formatDeadline(snooze.until)}` : 'Until you wake it'
}

/** The one thing to know about a thread, most urgent first; null when it needs no attention. */
export function threadStatus(
  thread: Pick<AgentThread, 'messages' | 'finishedAt' | 'visitedAt' | 'wokenAt'>,
  run: AgentRunView | null
): ThreadStatus | null {
  if (run?.approval) return STATUS.approval
  if (run?.question) return STATUS.question
  if (run) return STATUS.working
  const last = thread.messages.findLast(message => message.role !== 'files')
  if (last?.role === 'error') return last.limit ? STATUS.limited : STATUS.failed
  if ((thread.wokenAt ?? 0) > (thread.visitedAt ?? 0)) return STATUS.woke
  if ((thread.finishedAt ?? 0) > (thread.visitedAt ?? 0)) return STATUS.done
  return null
}
