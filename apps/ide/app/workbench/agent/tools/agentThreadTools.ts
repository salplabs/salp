import type { AgentEffort, AgentProviderId } from '@salplabs/agent-host/protocol'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import type { ThreadToolName } from '@salplabs/agent-host/tools'
import type { ChangeAction } from '../changes/changeset'
import type { AgentThread } from '../threads/threads'

/*
 * Tools with which agents work with the project's threads. An agent sees, reads and messages every
 * thread. Those it starts are its own: each has a draft that starts from its parent's and joins it
 * when the work is done, is listed below it, and wakes it with the result. The Desk has the same
 * tools, and every thread is its own.
 */

export type StartedAgent = {
  id: string
  title: string
  state: string
  working: boolean
  /** It cannot go on without the user. */
  waiting: boolean
  /** The caller started it, so the caller may wait for it. */
  own: boolean
  answer: string
  files: readonly { path: string; action: ChangeAction; added: number; removed: number }[]
}

export type AgentStartRequest = {
  title: string
  prompt: string
  provider?: AgentProviderId
  model?: string
  effort?: AgentEffort
  /** The rest is the Desk's: a job by id or title, how many takes, what to wait for and when. */
  job?: string
  takes?: number
  after?: string[]
  start?: string
}

/** The project's threads as one agent works with them. Methods throw an `Error` it can act on. */
export type AgentThreadHost = {
  desk: boolean
  start(request: AgentStartRequest): StartedAgent[]
  /** Only threads of its own. */
  stop(id: string): void
  /** One line for each thread that mentions `query`; without it, for all but the caller's own. */
  overview(query?: string): string
  /** These threads, or the caller's own, with their last `turns` prompts and answers. */
  list(ids?: readonly string[], turns?: number): StartedAgent[]
  /** The caller has read these, so nobody needs to wake it for their results. */
  seen(ids: readonly string[]): void
  /** Resolves with the thread that took it: a job's only thread takes what is sent to the job. */
  message(id: string, text: string): Promise<{ id: string; title: string; own: boolean }>
  /** Resolves when `ready` holds after a change, when `ms` have passed, or when the turn stops. */
  wait(ready: () => boolean, ms: number): Promise<void>
}

const ANSWER_CHARS = 8_000
const TURN_LIMIT = 20

/** Without an offset the end is shown, where an answer says what came of the work. */
function excerpt(text: string, offset?: number): string {
  const start = Math.min(offset ?? Math.max(0, text.length - ANSWER_CHARS), text.length)
  const end = Math.min(text.length, start + ANSWER_CHARS)
  return [
    offset === undefined &&
      start > 0 &&
      `[The first ${start} of ${text.length} characters are left out. Read them with offset=0.]`,
    text.slice(start, end),
    end < text.length && `[Continue with offset=${end}.]`
  ]
    .filter(Boolean)
    .join('\n')
}

function report(agent: StartedAgent, offset?: number): string {
  const files = agent.files
    .slice(0, 60)
    .map(file => `- ${file.action} ${file.path} (+${file.added} -${file.removed})`)
  return [
    `${agent.id} "${agent.title}": ${agent.state}`,
    agent.answer && `${agent.working ? 'So far' : 'Answer'}:\n${excerpt(agent.answer, offset)}`,
    files.length && `Changed files:\n${files.join('\n')}`
  ]
    .filter(Boolean)
    .join('\n')
}

/** What a thread said in its last turns; with more than one, who said it. */
export function lastTurns(messages: AgentThread['messages'], turns = 1): string {
  const prompts = messages.flatMap((message, index) => (message.role === 'user' ? [index] : []))
  const start = prompts.at(-turns) ?? prompts[0] ?? -1
  return messages
    .slice(turns > 1 ? Math.max(0, start) : start + 1)
    .filter(({ role }) => role === 'assistant' || role === 'error' || role === 'user')
    .map(({ role, text }) => (turns > 1 ? `${role === 'user' ? 'User' : 'Agent'}: ${text}` : text))
    .join('\n\n')
}

/** Where a thread stands among the others, for its agent. */
export function threadPlace(threads: readonly AgentThread[], id: string): string | null {
  const thread = threads.find(entry => entry.id === id)
  if (!thread || thread.side || thread.desk) return null
  const name = (entry: AgentThread) => `${entry.id} "${entry.title}"`
  const parent = threads.find(entry => entry.id === thread.parentId)
  const beside = parent
    ? threads.filter(
        entry =>
          entry.parentId === parent.id && entry !== thread && !entry.side && !entry.archivedAt
      )
    : []
  return [
    `You are the thread ${name(thread)}.`,
    parent && `Your parent is ${parent.job ? 'the job' : 'the thread'} ${name(parent)}.`,
    beside.length && `Beside you: ${beside.slice(0, 10).map(name).join(', ')}.`
  ]
    .filter(Boolean)
    .join(' ')
}

/** The user sees these below their parent, so a runaway chain would bury the list. */
export const AGENT_DEPTH_LIMIT = 3
export const AGENT_RUNNING_LIMIT = 6
/** How often agents may start, message and wake each other before the user has to write again. */
export const AGENT_RELAY_LIMIT = 8

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
const whole = (value: unknown) =>
  typeof value === 'number' && value >= 0 ? Math.floor(value) : undefined

export async function runThreadTool(
  host: AgentThreadHost,
  name: ThreadToolName,
  input: Record<string, unknown>
): Promise<ToolResult> {
  switch (name) {
    case 'StartAgent': {
      const title = text(input.title).slice(0, 80)
      const prompt = text(input.prompt)
      if (!title || !prompt) return { ok: false, output: 'StartAgent needs a title and a prompt.' }
      const provider = text(input.provider)
      if (provider && provider !== 'claude' && provider !== 'codex')
        return { ok: false, output: 'provider must be claude or codex.' }
      const takes = Number(input.takes) || 0
      const after = Array.isArray(input.after)
        ? input.after.filter((id): id is string => typeof id === 'string')
        : []
      const agents = host.start({
        title,
        prompt,
        ...(provider ? { provider: provider as AgentProviderId } : {}),
        ...(text(input.model) ? { model: text(input.model) } : {}),
        ...(text(input.effort) ? { effort: text(input.effort) as AgentEffort } : {}),
        ...(text(input.job) ? { job: text(input.job).slice(0, 80) } : {}),
        ...(takes > 1 ? { takes: Math.min(4, Math.floor(takes)) } : {}),
        ...(after.length ? { after } : {}),
        ...(text(input.start) ? { start: text(input.start) } : {})
      })
      return {
        ok: true,
        output: agents
          .map(
            agent => `${agent.id} "${agent.title}": ${agent.state}. The user sees it in the list.`
          )
          .join('\n')
      }
    }
    case 'MessageAgent': {
      const id = text(input.id)
      const message = text(input.message)
      if (!id || !message) return { ok: false, output: 'MessageAgent needs an id and a message.' }
      const { own, ...to } = await host.message(id, message)
      const next = own
        ? 'You are woken when it is done.'
        : 'Its answer does not come to you by itself; ReadAgents shows it.'
      return { ok: true, output: `Sent to ${to.id} "${to.title}". ${next}` }
    }
    case 'StopAgent': {
      const id = text(input.id)
      if (!id) return { ok: false, output: 'StopAgent needs an id.' }
      host.stop(id)
      return { ok: true, output: `Stopped ${id}.` }
    }
    case 'ReadAgents': {
      const named = Array.isArray(input.ids)
        ? input.ids.filter((id): id is string => typeof id === 'string' && !!id)
        : []
      const ids = named.length ? named : undefined
      const query = text(input.query)
      if (!ids && (host.desk || query))
        return { ok: true, output: host.overview(query || undefined) }
      const seconds = Math.min(840, Math.max(0, Number(input.wait_seconds) || 0))
      // Two threads that wait for each other would never end, so only a thread's own are waited for.
      if (seconds && !host.desk)
        await host.wait(() => {
          const agents = host.list(ids).filter(agent => agent.own)
          return agents.some(agent => agent.waiting) || !agents.some(agent => agent.working)
        }, seconds * 1000)
      const turns = Math.min(TURN_LIMIT, Math.max(1, whole(input.turns) ?? 1))
      const agents = host.list(ids, turns)
      host.seen(agents.map(agent => agent.id))
      const reports = agents.map(agent => report(agent, whole(input.offset)))
      return { ok: true, output: [...reports, ...(ids ? [] : [host.overview()])].join('\n\n') }
    }
  }
}
