import type { AgentStartRequest } from '../tools/agentThreadTools'
import type { Changes } from '../changes/changes'
import { RESUME_MARGIN_MS } from './deadlines'
import {
  DESK_RUNNING_LIMIT,
  deskPrompt,
  deskReport,
  newsOf,
  startTime,
  threadReport
} from '../desk'
import type { DraftTest } from '../tools/draftTest'
import type { ProjectThreads } from './projectThreads'
import type { AgentProviders } from '../providers'
import { runView } from './run'
import type { Runs } from './runs'
import { createAgentThread, type AgentThread } from './threads'
import { restLabel, threadStatus } from './threadStatus'
import { NO_CONTEXT, type Turns } from './turns'

/** Threads often end together; the Desk hears of them at once. */
const NEWS_DELAY_MS = 1_500
const AWAITS_AGENTS = 'Waiting for its agents'

/** What came of a thread, for one that waits for it. */
type News = { id: string; title: string; text: string; relay: number }

export type Teamwork = ReturnType<typeof createTeamwork>

/** How threads hand work to each other: when one begins, and who hears that it has ended. */
export function createTeamwork(options: {
  threads: ProjectThreads
  runs: Runs
  changes: Changes
  test: DraftTest
  providers: AgentProviders
  submit: Turns['submit']
  checkAndRepair: Turns['checkAndRepair']
}) {
  const { threads, runs, changes, test, providers, submit } = options
  /** Results of threads that have ended, by the thread to wake with them. */
  const news = new Map<string, readonly News[]>()
  /** How often agents handed work on since the user wrote, by the thread it reached. */
  const relays = new Map<string, number>()
  let timer: ReturnType<typeof setTimeout> | undefined

  /** Agents it started still work, or have ended without it knowing: it will be woken. */
  function awaitsAgents(id: string): boolean {
    const thread = threads.findNow(id)
    if (thread?.outcome !== 'done' || thread.archivedAt) return false
    return (
      news.has(id) ||
      threads.list.now.some(entry => entry.reports?.includes(id) && unfinished(entry.id))
    )
  }
  const unfinished = (id: string): boolean => runs.busyNow(id) || awaitsAgents(id)

  const pendingFiles = (id: string) => changes.findNow(id)?.entries.length ?? 0

  /** What an agent is told about a thread's work. */
  function workOf(thread: AgentThread): string {
    const run = runs.findNow(thread.id)
    return (
      (!run && awaitsAgents(thread.id) ? AWAITS_AGENTS : undefined) ??
      threadStatus(thread, run ? runView(run) : null)?.label ??
      (runs.busyNow(thread.id) ? 'Working' : 'Done')
    )
  }
  const states = {
    stateOf: (thread: AgentThread) =>
      thread.job
        ? `${threads.list.now.filter(entry => entry.draftOver === thread.id).length} parts`
        : (restLabel(thread, threads.titleNow) ?? workOf(thread)),
    pending: pendingFiles
  }

  /** What a thread waits for has come about. A failed or stopped one gave no result to build on. */
  function resultReady(id: string): boolean {
    const thread = threads.findNow(id)
    // Nothing will come of one that is gone, or was put away before it began.
    if (!thread || (thread.waits && thread.archivedAt)) return true
    if (thread.job)
      return (
        threads.list.now.every(entry => entry.draftOver !== id || resultReady(entry.id)) &&
        !runs.busyNow(id)
      )
    return (
      !unfinished(id) &&
      !thread.waits &&
      !!thread.finishedAt &&
      thread.outcome !== 'failed' &&
      thread.outcome !== 'stopped'
    )
  }

  /** Begin the threads that need nothing any more, oldest first, while there is room. */
  function startDue() {
    const now = Date.now()
    const due = threads.list.now
      .filter(
        ({ id, waits, archivedAt }) =>
          waits &&
          !archivedAt &&
          waits.at !== null &&
          (waits.at ?? 0) <= now &&
          !threads.conflicted(id) &&
          !runs.busyNow(id) &&
          waits.after.every(resultReady)
      )
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const thread of due) {
      const working = new Set([...runs.all.now.keys(), ...runs.starting.now])
      working.delete(threads.deskNow()?.id ?? '')
      if (working.size >= DESK_RUNNING_LIMIT) return
      const beside = threads.list.now.filter(
        entry => entry.draftOver && entry.draftOver === thread.draftOver && entry !== thread
      )
      const prompt = deskPrompt(thread.waits!.prompt, {
        job: (thread.draftOver && threads.titleNow(thread.draftOver)) || null,
        beside: beside.map(entry => entry.title),
        take: thread.take,
        takes: beside.filter(entry => entry.take && entry.createdAt === thread.createdAt).length + 1
      })
      runs.starting.add(thread.id)
      void submit(thread.id, prompt, {
        context: NO_CONTEXT,
        background: true,
        begins: true,
        relay: thread.waits!.relay ?? 0
      }).finally(() => runs.starting.delete(thread.id))
    }
  }

  /** The job with this id or title, made when there is none. */
  function jobFor(name: string, settings: Parameters<typeof createAgentThread>[0]): AgentThread {
    const wanted = name.toLowerCase()
    const known = threads.list.now.find(
      thread =>
        thread.job &&
        !thread.archivedAt &&
        (thread.id === name || thread.title.toLowerCase() === wanted)
    )
    if (known) return known
    const job: AgentThread = { ...createAgentThread(settings), title: name, job: true }
    threads.add(job)
    return job
  }

  /** These threads need not wake `hearer` any more. */
  function forget(hearer: string, ids: readonly string[]) {
    const told = (thread: AgentThread) =>
      !!thread.reports?.includes(hearer) && ids.includes(thread.id)
    if (!threads.list.now.some(told)) return
    threads.update(thread => {
      if (!told(thread)) return thread
      const reports = thread.reports!.filter(id => id !== hearer)
      return { ...thread, reports: reports.length ? reports : undefined }
    })
    void threads.save()
  }

  /** Tell a thread that work it handed out has ended. */
  function report(threadId: string, to: string) {
    const thread = threads.findNow(threadId)
    if (!thread) return
    const parts = thread.job ? threads.list.now.filter(entry => entry.draftOver === threadId) : []
    const told = [thread, ...parts]
    news.set(to, [
      ...(news.get(to) ?? []),
      {
        id: threadId,
        title: thread.title,
        text: told.map(entry => newsOf(entry, pendingFiles(entry.id))).join('\n'),
        relay: Math.max(...told.map(entry => relays.get(entry.id) ?? 0)) + 1
      }
    ])
    forget(to, [threadId])
    clearTimeout(timer)
    timer = setTimeout(tellAllNews, NEWS_DELAY_MS)
  }

  function tellAllNews() {
    for (const id of [...news.keys()]) tellNews(id)
  }

  /** Wake a thread with the results that came in for it. False when it has none or cannot go on. */
  function tellNews(id: string): boolean {
    const told = news.get(id)
    if (!told || runs.busyNow(id)) return false
    const thread = threads.findNow(id)
    // It stays until the provider is back; this is called again by then.
    if (thread && !providers.unknownNow() && !providers.availableNow(thread.provider)) return false
    news.delete(id)
    // One that the user stopped, or that failed, does not go on by itself.
    if (!thread || (!thread.desk && (thread.outcome !== 'done' || thread.archivedAt))) return false
    const label =
      told.length > 1 ? `${told.length} threads have news` : `News from ${told[0]!.title}`
    const sameProject = threads.during()
    const known = new Set(thread.messages.map(message => message.id))
    void submit(id, `News from your threads:\n${told.map(entry => entry.text).join('\n')}`, {
      hidden: label,
      background: true,
      relay: Math.max(...told.map(entry => entry.relay))
    }).then(() => {
      if (!sameProject()) return
      const messages = threads.findNow(id)?.messages
      // Its provider was not available: tell it with the next news or after its next turn.
      if (messages && !messages.some(({ id, text }) => text === label && !known.has(id)))
        news.set(id, [...told, ...(news.get(id) ?? [])])
    })
    return true
  }

  /** Once every part of a job is in, check the whole; its own thread repairs what does not fit. */
  async function jobEnded(jobId: string) {
    const sameProject = threads.during()
    const parts = () =>
      threads.list.now.filter(thread => thread.draftOver === jobId && !thread.side)
    const open = (part: AgentThread) => unfinished(part.id) || (part.waits && !part.archivedAt)
    if (runs.busyNow(jobId) || parts().some(open)) return
    const desk = threads.deskNow()?.id
    const reports = !!desk && parts().some(part => part.reports?.includes(desk))
    if (reports) {
      forget(
        desk,
        parts().map(part => part.id)
      )
      threads.patch(jobId, job => ({
        ...job,
        reports: [...new Set([...(job.reports ?? []), desk])],
        updatedAt: Date.now()
      }))
      void threads.save()
    }
    const current = () => sameProject() && !runs.busyNow(jobId)
    if (await options.checkAndRepair(jobId, 0, current)) return
    if (current() && reports) report(jobId, desk)
  }

  return {
    unfinished,
    workOf,
    startDue,
    forget,
    tellNews: tellAllNews,

    /** Hand work to new threads. They begin at once, or when what they wait for has happened. */
    startFromDesk(request: AgentStartRequest, relay: number): AgentThread[] {
      const settings = providers.settingsFor(request, providers.newThreadSettings())
      if (request.takes && !request.job) throw new Error('takes needs a job.')
      const missing = request.after?.find(id => !threads.findNow(id))
      if (missing) throw new Error(`There is no thread ${missing}. Call ReadAgents.`)
      const at = request.start
        ? startTime(request.start, providers.limits.now[settings.provider])
        : undefined
      const job = request.job ? jobFor(request.job, settings) : null
      // The job is only done once this part is.
      if (job && request.after?.includes(job.id))
        throw new Error('after names the job this is a part of. Name the parts it needs.')
      const takes = request.takes ? [...'ABCD'].slice(0, request.takes) : [undefined]
      // Takes of one round share it, which tells them from other takes in the same job.
      const createdAt = Date.now()
      const made = takes.map((take): AgentThread => ({
        ...createAgentThread(settings),
        createdAt,
        title: take ? `${request.title} ${take}` : request.title,
        ...(job ? { parentId: job.id, draftOver: job.id } : {}),
        ...(take ? { take } : {}),
        ...(at ? { unattended: true } : {}),
        reports: [threads.deskNow()!.id],
        waits: {
          prompt: request.prompt,
          after: request.after ?? [],
          relay,
          ...(at ? { at: request.start === 'reset' ? at + RESUME_MARGIN_MS : at } : {})
        }
      }))
      threads.add(...made)
      void threads.save()
      startDue()
      return made
    },

    /** How often agents handed work on since the user last wrote, until it reached this thread. */
    relayOf: (id: string) => relays.get(id) ?? 0,
    /** A message starts a turn: from the user, or from an agent that handed work on `relay` times. */
    messaged(id: string, relay: number | undefined) {
      if (relay === undefined) relays.delete(id)
      else relays.set(id, relay)
    },
    /** A message joined a running turn, which goes on with what it had. */
    steered(id: string, relay: number | undefined) {
      relays.set(id, relay === undefined ? 0 : Math.max(relay, relays.get(id) ?? 0))
    },

    /** `reader` has read these threads, so it need not be woken with their results. */
    seen(reader: string, ids: readonly string[]) {
      const read = ids.filter(id => !unfinished(id))
      forget(reader, read)
      const left = news.get(reader)?.filter(entry => !read.includes(entry.id))
      if (left?.length) news.set(reader, left)
      else news.delete(reader)
    },

    /** A thread's work is over: look after its job and tell whoever started it. */
    async ended(threadId: string, stopped: boolean) {
      const thread = threads.findNow(threadId)
      if (!thread || thread.side) return
      if (tellNews(threadId) || thread.desk || awaitsAgents(threadId)) return
      const over = threads.findNow(thread.draftOver)
      const desk = threads.deskNow()?.id
      for (const hearer of thread.reports ?? []) {
        // It was stopped on purpose, which only an agent that counts on it has to know.
        if (stopped && hearer === desk) forget(hearer, [threadId])
        // The Desk hears of a job as a whole.
        else if (hearer !== desk || !over?.job || thread.outcome === 'failed')
          report(threadId, hearer)
      }
      if (over?.job) await jobEnded(over.id)
      // Its last check knew nothing of the files that have just joined it.
      else if (over && !runs.busyNow(over.id)) await changes.recheck(over.id)
    },

    /** Threads left the list: what waited for them, or for the last part of a job, goes on. */
    dropped(family: readonly AgentThread[]) {
      startDue()
      for (const { waits, draftOver } of family)
        if (waits && threads.findNow(draftOver)?.job) void jobEnded(draftOver!)
    },

    /** The project's threads for an agent: those that mention `query`, or all but its own. */
    overview(viewer: AgentThread | null, listed: readonly AgentThread[], query?: string): string {
      return threadReport({
        ...states,
        threads: listed,
        ...(viewer ? { viewer } : {}),
        ...(query ? { query } : {})
      })
    },
    /** What the Desk is told about all threads. */
    deskReport(): string {
      threads.settle()
      const tested = test.last()
      return deskReport({
        ...states,
        threads: threads.list.now,
        tested: threads.findNow(tested) ?? null,
        testing: !!tested && test.current() === tested
      })
    },

    /** Another project opens. */
    clear() {
      news.clear()
      relays.clear()
      clearTimeout(timer)
    }
  }
}
