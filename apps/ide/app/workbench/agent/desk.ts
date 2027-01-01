import type { AgentLimits } from '@salplabs/agent-host/protocol'
import type { AgentThread } from './threads/threads'

/*
 * The Desk is the conversation behind ⌘I. It sees every thread of the project, hands work to them
 * and is woken when that work ends. This module holds what it is told; `teamwork.ts` runs it.
 */

export const DESK_TITLE = 'Desk'
/** How many threads work at once; the Desk's others start when one is done. */
export const DESK_RUNNING_LIMIT = 6

const REPORTED_THREADS = 30
const REPORTED_FILES = 8
const REPORTED_ANSWER = 200
const NEWS_ANSWER = 1_200

/** Every file a thread changed, wherever those changes are now. */
export function filesMadeBy(thread: Pick<AgentThread, 'messages'>): string[] {
  const paths = new Set<string>()
  for (const message of thread.messages)
    for (const change of message.changes ?? []) paths.add(change.path)
  return [...paths]
}

const clip = (text: string, max: number) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max)}…` : line
}

const lastAnswer = (thread: Pick<AgentThread, 'messages'>): string =>
  thread.messages.findLast(message => message.role === 'assistant' && message.text.trim())?.text ??
  ''

export const STOPPED_NOTE = 'Stopped. You can continue this thread.'

type ThreadReport = {
  threads: readonly AgentThread[]
  stateOf(thread: AgentThread): string
  /** Files waiting for the user, by thread. */
  pending(id: string): number
}

/** The state of all threads, sent beside every message to the Desk so it need not ask. */
export function deskReport(
  input: ThreadReport & {
    /** The thread whose changes the user tries in the game, now or since their last message. */
    tested: AgentThread | null
    /** Builds still use its changes. */
    testing?: boolean
    now?: number
  }
): string {
  const lines = [`It is ${new Date(input.now ?? Date.now()).toString()}.`]
  if (input.tested)
    lines.push(
      `The user ${input.testing ? 'is testing' : 'was just testing'} ${input.tested.id} "${input.tested.title}" in Minecraft, so this message may be about it.`
    )
  return [...lines, threadReport(input)].join('\n')
}

/** Whether every word appears in the thread's title or conversation. */
function mentions(thread: AgentThread, query: string): boolean {
  const said = thread.messages
    .filter(message => message.role === 'user' || message.role === 'assistant')
    .map(message => message.text)
  const text = [thread.id, thread.title, ...said].join('\n').toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .every(word => text.includes(word))
}

/** The project's threads, one line each. `viewer` is the thread that asks, unless it is the Desk. */
export function threadReport(
  input: ThreadReport & { viewer?: AgentThread; query?: string }
): string {
  const { viewer, query } = input
  const open = input.threads.filter(thread => !thread.desk && !thread.side && !thread.archivedAt)
  const titles = new Map(open.map(thread => [thread.id, thread.title]))
  const shown = open
    .filter(thread => thread.id !== viewer?.id && (!query || mentions(thread, query)))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  if (!shown.length)
    return query
      ? `No thread mentions all of: ${query}.`
      : viewer
        ? 'There are no other threads.'
        : 'There are no threads yet.'
  const relation = (thread: AgentThread) => {
    if (!viewer) return undefined
    if (thread.id === viewer.parentId) return 'your parent'
    if (thread.parentId === viewer.id) return 'started by you'
    return viewer.parentId && thread.parentId === viewer.parentId && 'beside you'
  }
  const lines = [viewer ? 'Other threads of this project, latest first:' : 'Threads, latest first:']
  for (const thread of shown.slice(0, REPORTED_THREADS)) {
    const files = filesMadeBy(thread)
    const pending = input.pending(thread.id)
    const answer = clip(lastAnswer(thread), REPORTED_ANSWER)
    const over = thread.draftOver && titles.get(thread.draftOver)
    lines.push(
      [
        `- ${thread.id} "${thread.title}"`,
        relation(thread),
        thread.job && 'a job',
        over && `part of job ${thread.draftOver} "${over}"`,
        thread.take && `take ${thread.take}`,
        input.stateOf(thread),
        files.length &&
          `made ${files.slice(0, REPORTED_FILES).join(', ')}${files.length > REPORTED_FILES ? ` and ${files.length - REPORTED_FILES} more files` : ''}`,
        pending && `${pending} changed file${pending === 1 ? '' : 's'} for the user to keep`,
        answer && `last said: ${answer}`
      ]
        .filter(Boolean)
        .join('; ')
    )
  }
  const rest = shown.length - REPORTED_THREADS
  if (rest > 0) lines.push(`…and ${rest} older ones.`)
  return lines.join('\n')
}

/** What the Desk hears about one thread whose work ended. */
export function newsOf(thread: AgentThread, pending: number): string {
  const failed = thread.outcome === 'failed'
  const ending = failed ? 'failed' : thread.outcome === 'stopped' ? 'was stopped' : 'is finished'
  const text = failed
    ? (thread.messages.findLast(message => message.role === 'error')?.text ?? '')
    : lastAnswer(thread)
  return [
    `- ${thread.id} "${thread.title}" ${ending}${pending ? `, with ${pending} changed file${pending === 1 ? '' : 's'} for the user to look at` : ''}.`,
    text && `  ${clip(text, NEWS_ANSWER)}`,
    text.length > NEWS_ANSWER && '  (Cut off; ReadAgents with its id has the whole answer.)'
  ]
    .filter(Boolean)
    .join('\n')
}

/** When work asked for later begins. Throws what the Desk can act on. */
export function startTime(
  value: string,
  limits: AgentLimits | undefined,
  now = Date.now()
): number {
  const text = value.trim().toLowerCase()
  if (text === 'reset') {
    // The fullest window is the one that stops work.
    const window = (limits?.windows ?? [])
      .filter(entry => (entry.resetsAt ?? 0) > now)
      .sort((a, b) => b.usedPercent - a.usedPercent)[0]
    if (!window?.resetsAt)
      throw new Error('The plan reports no time at which its limit resets. Use a local time.')
    return window.resetsAt
  }
  const clock = /^(\d{1,2}):(\d{2})$/.exec(text)
  if (!clock || Number(clock[1]) > 23 || Number(clock[2]) > 59)
    throw new Error('start must be "reset" or a local time such as "02:30".')
  const date = new Date(now)
  date.setHours(Number(clock[1]), Number(clock[2]), 0, 0)
  if (date.getTime() <= now) date.setDate(date.getDate() + 1)
  return date.getTime()
}

/** The prompt of a thread the Desk starts, with what it must know about the threads beside it. */
export function deskPrompt(
  prompt: string,
  place: { job: string | null; beside: readonly string[]; take?: string; takes?: number }
): string {
  if (place.take)
    return `${prompt}\n\nThis is take ${place.take} of ${place.takes}: other agents make their own version of the same thing right now, and the user compares and combines them. Follow the names and paths above exactly and find your own look. When you are done, show the result once with ViewModel, ViewTexture or ViewStructure; that picture stands for your take.`
  if (!place.job) return prompt
  const beside = place.beside.length
    ? ` Other threads take care of: ${place.beside.map(title => `"${title}"`).join(', ')}. Their files appear in your project once they are done, so a reference to one of them that does not resolve yet is no problem of yours: do not create stand-ins.`
    : ''
  return `${prompt}\n\nThis is one part of "${place.job}".${beside}`
}
