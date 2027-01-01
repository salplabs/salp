import { errorMessage, type AgentInputSubmission } from '@salplabs/agent-host/protocol'
import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import { Cell } from '~/shared/cell'
import { answerAgentInput, decideAgentPermission, steerAgentTurn } from '../client'
import { turnContext } from './context'
import { IdSet } from './idSet'
import type { NextMessage } from './nextMessage'
import type { ProjectThreads } from './projectThreads'
import {
  answered,
  approvalsOf,
  isWaitingFor,
  questionOf,
  takesMessages,
  runView,
  type AgentRun,
  type AgentRunView
} from './run'

export type Runs = ReturnType<typeof createRuns>

/** The turns that run, each in its own thread and draft, and what the user says to them. */
export function createRuns(options: {
  host: SidebarHost
  threads: ProjectThreads
  next: NextMessage
  /** A queued message joined the running turn. */
  steered(threadId: string, relay: number | undefined): void
}) {
  const { host, threads, next } = options
  const all = new Cell<ReadonlyMap<string, AgentRun>>(new Map())
  /** Threads on their way to their first turn. */
  const starting = new IdSet()
  /** Threads whose turn is over while their changes are still checked and handed on. */
  const settling = new IdSet()
  /**
   * Answers typed into pending questions, by request: closing their view or switching tabs does not
   * lose them. They can be secret, so they go with the question.
   */
  const answers = new Cell<Readonly<Record<string, Readonly<Record<string, string>>>>>({})

  const findNow = (threadId: string) => all.now.get(threadId)
  const hasNow = (threadId: string) => all.now.has(threadId)
  const waitsForNow = (requestId: string) =>
    [...all.now.values()].some(run => isWaitingFor(run, requestId))

  function set(runs: Iterable<readonly [string, AgentRun]>) {
    all.set(new Map(runs))
    const typed = Object.entries(answers.now)
    const open = typed.filter(([requestId]) => waitsForNow(requestId))
    if (open.length < typed.length) answers.set(Object.fromEntries(open))
  }

  /** Change a turn, unless it is over. */
  function change({ threadId, turnId }: AgentRun, recipe: (run: AgentRun) => Partial<AgentRun>) {
    const run = findNow(threadId)
    if (run?.turnId === turnId) set([...all.now, [threadId, { ...run, ...recipe(run) }] as const])
  }

  /** Whether the thread's turn takes a message now. */
  function canSteerNow(threadId: string) {
    const run = findNow(threadId)
    return !!run && takesMessages(run) && host.projectKey === threads.project.now.key
  }

  function stop(threadId: string) {
    const run = findNow(threadId)
    if (run) {
      change(run, () => ({ state: { is: 'stopping' } }))
      return run.abort.abort()
    }
    const waits = threads.findNow(threadId)?.waits
    if (!waits) return
    // One on its way to its first turn finds that it may not begin.
    starting.delete(threadId)
    threads.mark([threadId], { waits: { ...waits, at: null } })
  }

  async function decidePermission(threadId: string, allow: boolean): Promise<void> {
    const run = findNow(threadId)
    const request = run && approvalsOf(run)[0]
    if (!request) return
    // A command can change files outside the editor.
    if (allow && host.openEditors?.some(editor => editor.dirty)) {
      const ready = await host.withDirtyGuard(
        async () => {},
        'Save files before running a command',
        'The agent command can change files outside the editor. Save or discard unsaved changes before allowing it.'
      )
      if (!ready) return
    }
    if (!waitsForNow(request.requestId)) return
    change(run, ({ state }) => ({ state: answered(state, request.requestId) }))
    try {
      await decideAgentPermission(request.requestId, allow)
    } catch (error) {
      if (findNow(threadId)?.turnId === run.turnId)
        threads.note(threadId, errorMessage(error), 'error')
    }
    // Full access answers everything that waits, not only the request it was given on.
    if (
      allow &&
      findNow(threadId)?.turnId === run.turnId &&
      threads.modeOf(threads.findNow(threadId)) === 'full'
    )
      await decidePermission(threadId, true)
  }

  return {
    all,
    starting,
    settling,
    answers,
    findNow,
    hasNow,
    change,
    stop,
    decidePermission,
    canSteerNow,
    /** What a thread's turn shows; null while none runs. */
    view(threadId: string): AgentRunView | null {
      const run = all.value.get(threadId)
      return run ? runView(run) : null
    },
    /** Its turn runs, is about to, or its result is still being handed on. */
    busyNow: (id: string) =>
      hasNow(id) || starting.hasNow(id) || settling.hasNow(id) || next.queuedNow(id).length > 0,
    start: (run: AgentRun) => set([...all.now, [run.threadId, run] as const]),
    end: (threadId: string) => set([...all.now].filter(([id]) => id !== threadId)),

    setAnswers(requestId: string, typed: Readonly<Record<string, string>>) {
      if (waitsForNow(requestId)) answers.set({ ...answers.now, [requestId]: typed })
    },
    async answerQuestion(threadId: string, submission: AgentInputSubmission) {
      const run = findNow(threadId)
      const question = run && questionOf(run)
      if (!question) return
      try {
        await answerAgentInput(question.requestId, submission)
        change(run, ({ state }) => ({ state: answered(state, question.requestId) }))
      } catch (error) {
        if (waitsForNow(question.requestId)) threads.note(threadId, errorMessage(error), 'error')
      }
    },

    /** Deliver exactly this queued message to the active turn; rejection leaves it queued. */
    steer(threadId: string, id: string): Promise<boolean> {
      const entry = next.queuedNow(threadId).find(entry => entry.id === id)
      const run = findNow(threadId)
      if (!entry || !run || run.sending || !canSteerNow(threadId)) return Promise.resolve(false)
      const current = () => findNow(threadId)?.turnId === run.turnId && !run.abort.signal.aborted
      const send = async () => {
        try {
          const accepted = await steerAgentTurn(
            {
              clientTurnId: run.turnId,
              messageId: entry.id,
              prompt: entry.text,
              context: turnContext({
                nativeProject: !!host.projectPath,
                ...entry.context,
                history: []
              })
            },
            run.abort.signal
          )
          if (!accepted || !current()) return false
          options.steered(threadId, entry.relay)
          // Identity protects a replaced queue and acknowledgements arriving after another command.
          if (!next.queuedNow(threadId).includes(entry)) return false
          next.setQueued(
            threadId,
            next.queuedNow(threadId).filter(item => item !== entry)
          )
          const createdAt = Date.now()
          threads.patch(threadId, thread => ({
            ...thread,
            messages: [
              ...thread.messages,
              { id: entry.id, role: 'user', text: entry.text, context: entry.context, createdAt }
            ],
            updatedAt: createdAt
          }))
          void threads.save()
          return true
        } catch (error) {
          if (current())
            threads.note(threadId, `Message remains queued: ${errorMessage(error)}`, 'error')
          return false
        } finally {
          change(run, () => ({ sending: null }))
        }
      }
      const task = send()
      change(run, () => ({ sending: { id, task } }))
      return task
    },

    /** Stop all turns. Their project closes, so what they did is not read any more. */
    clear() {
      for (const run of all.now.values()) run.abort.abort()
      set([])
      starting.clear()
      settling.clear()
    }
  }
}
