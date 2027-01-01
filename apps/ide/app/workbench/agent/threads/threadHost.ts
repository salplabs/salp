import { AGENT_ACCESS } from '@salplabs/agent-host/protocol'
import { createEffect, createRoot } from '@solidjs/signals'
import {
  AGENT_DEPTH_LIMIT,
  AGENT_RELAY_LIMIT,
  AGENT_RUNNING_LIMIT,
  lastTurns,
  type AgentThreadHost,
  type StartedAgent
} from '../tools/agentThreadTools'
import { changeAction } from '../changes/changeset'
import type { Changes } from '../changes/changes'
import type { NextMessage } from './nextMessage'
import type { ProjectThreads } from './projectThreads'
import type { AgentProviders } from '../providers'
import type { Runs } from './runs'
import type { Teamwork } from './teamwork'
import { createAgentThread, type AgentThread } from './threads'
import { restLabel } from './threadStatus'
import { threadDepth } from './threadTree'
import { NO_CONTEXT, type Turns } from './turns'

/** The project's threads as the agent of one of them works with them, while its turn runs. */
export function createThreadHost(options: {
  threadId: string
  /** Its turn still runs. */
  current(): boolean
  providers: AgentProviders
  threads: ProjectThreads
  next: NextMessage
  runs: Runs
  changes: Changes
  team: Teamwork
  turns: Pick<Turns, 'submit' | 'submitAndSteer'>
}): AgentThreadHost {
  const { threadId, current, providers, threads, next, runs, changes, team, turns } = options
  const desk = !!threads.findNow(threadId)?.desk
  const others = () =>
    threads.list.now.filter(thread => !thread.desk && !thread.side && thread.id !== threadId)
  /** Those it started, and those below them. The Desk has all. */
  const below = () =>
    desk
      ? others()
      : threads.familyNow(threadId).filter(thread => thread.id !== threadId && !thread.side)
  const isOwn = (id: string) => below().some(thread => thread.id === id)
  const self = () => {
    const thread = threads.findNow(threadId)
    if (!thread || !current()) throw new Error('The turn was stopped.')
    return thread
  }
  const known = (named: string) => {
    const id = named === 'parent' ? self().parentId : named
    if (!id) throw new Error('This thread has no parent. ReadAgents without ids lists the others.')
    if (id === threadId) throw new Error('That is this thread itself.')
    const thread = others().find(entry => entry.id === id)
    if (!thread)
      throw new Error(`There is no thread ${id}. ReadAgents without ids lists all of them.`)
    return thread
  }
  /** A job is where its threads' work comes together; the user talks to the threads. */
  const recipient = (named: string) => {
    const thread = known(named)
    if (!thread.job || thread.id === self().parentId) return thread
    const parts = others().filter(entry => entry.draftOver === thread.id && !entry.archivedAt)
    if (parts.length > 1)
      throw new Error(
        `"${thread.title}" is a job with several threads. Message the one concerned:\n${parts.map(part => `- ${part.id} "${part.title}"`).join('\n')}`
      )
    return parts[0] ?? thread
  }
  /** One step further from what the user asked; without an end, agents could go on forever. */
  const nextRelay = () => {
    const relay = team.relayOf(threadId) + 1
    if (relay > AGENT_RELAY_LIMIT)
      throw new Error(
        'Agents have handed work to each other many times since the user last wrote. End your turn and tell the user what should happen next.'
      )
    return relay
  }
  const view = (thread: AgentThread, turns = 1): StartedAgent => {
    const { id, title, messages } = thread
    const changeset = changes.findNow(id)
    return {
      id,
      title,
      state: (thread.waits && restLabel(thread, threads.titleNow)) || team.workOf(thread),
      working: team.unfinished(id) || changeset?.verification.state === 'running',
      waiting: runs.findNow(id)?.state.is === 'asking',
      own: isOwn(id),
      answer: lastTurns(messages, turns),
      // Once its changes have moved on, what its last turn changed says what it made.
      files:
        changeset?.entries.map(entry => ({
          path: entry.path,
          action: changeAction(entry),
          added: entry.added,
          removed: entry.removed
        })) ??
        messages.findLast(message => message.changes)?.changes ??
        []
    }
  }
  return {
    desk,
    overview(query) {
      threads.settle()
      if (desk && !query) return team.deskReport()
      const all = threads.list.now
      return team.overview(
        desk ? null : self(),
        query ? all : all.filter(thread => !isOwn(thread.id)),
        query
      )
    },
    stop(named) {
      const { id, title, waits, resumeAt } = known(named)
      if (!isOwn(id)) throw new Error(`You did not start "${title}", so only the user can stop it.`)
      if (!runs.hasNow(id) && !waits && !resumeAt) throw new Error(`"${title}" is not working.`)
      // Whoever stops it knows.
      team.forget(threadId, [id])
      if (runs.hasNow(id) || waits) return runs.stop(id)
      threads.mark([id], { resumeAt: undefined })
    },
    start(request) {
      const parent = self()
      if (desk)
        return team.startFromDesk(request, nextRelay()).map(thread => view(known(thread.id)))
      if (parent.side) throw new Error('A side chat cannot start agents.')
      if (threadDepth(threads.list.now, parent.id) >= AGENT_DEPTH_LIMIT)
        throw new Error('This thread is too deep to start more agents. Do the work yourself.')
      if (below().filter(thread => runs.hasNow(thread.id)).length >= AGENT_RUNNING_LIMIT)
        throw new Error(
          `${AGENT_RUNNING_LIMIT} agents run already. Wait for one with ReadAgents first.`
        )
      const relay = nextRelay()
      const thread: AgentThread = {
        ...createAgentThread(providers.settingsFor(request, parent)),
        title: request.title,
        parentId: parent.id,
        draftOver: parent.id,
        mode: threads.modeOf(parent),
        reports: [parent.id]
      }
      threads.add(thread)
      void threads.save()
      void turns.submit(thread.id, request.prompt, { context: NO_CONTEXT, background: true, relay })
      return [view(thread)]
    },
    list(ids, turns) {
      threads.settle()
      return (ids ? ids.map(known) : below()).map(thread => view(thread, turns))
    },
    seen: ids => team.seen(threadId, ids),
    async message(named, text) {
      const sender = self()
      if (sender.side)
        throw new Error('A side chat does not message threads. Put the message in your answer.')
      const { id, title, waits, archivedAt } = recipient(named)
      const own = isOwn(id)
      const to = { id, title, own }
      if (!desk) {
        if (archivedAt)
          throw new Error(`The user archived "${title}". Tell them what you wanted to send.`)
        const access = (thread: AgentThread | undefined) =>
          AGENT_ACCESS.indexOf(threads.modeOf(thread))
        if (access(threads.findNow(id)) > access(sender))
          throw new Error(
            `The user lets "${title}" do more without asking than this thread, so it takes no messages from here. Put the message in your answer; the user can pass it on.`
          )
      }
      const relay = nextRelay()
      // The Desk speaks for the user.
      const message = desk
        ? text
        : `Message from the thread "${sender.title}" (${sender.id}):\n\n${text}`
      if (waits) {
        threads.patch(id, thread => ({
          ...thread,
          waits: {
            ...waits,
            prompt: `${waits.prompt}\n\n${message}`,
            relay: Math.max(waits.relay ?? 0, relay)
          }
        }))
        void threads.save()
        return to
      }
      // Whoever already waits for it still does.
      if (own)
        threads.patch(id, thread => ({
          ...thread,
          reports: [...new Set([...(thread.reports ?? []), threadId])]
        }))
      const intent = { context: NO_CONTEXT, background: true, relay }
      // An idle agent starts a turn, which outlives this call; ReadAgents waits for its result.
      if (runs.hasNow(id)) await turns.submitAndSteer(id, message, intent)
      else void turns.submit(id, message, intent)
      return to
    },
    wait: (ready, ms) =>
      new Promise(resolve =>
        createRoot(dispose => {
          const end = () => {
            clearTimeout(timer)
            dispose()
            resolve()
          }
          const timer = setTimeout(end, ms)
          const changing = [
            threads.list,
            runs.all,
            runs.starting,
            runs.settling,
            next.queued,
            changes.list
          ]
          createEffect(
            () => changing.map(cell => cell.value),
            () => {
              if (!current() || ready()) end()
            }
          )
        })
      )
  }
}
