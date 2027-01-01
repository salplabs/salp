import type { AgentEvent, AgentTurnRequest } from '@salplabs/agent-host/protocol'
import { errorMessage } from '@salplabs/agent-host/protocol'
import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import { usePreferenceValues } from '~/settings/idePreferences'
import type { AgentThreadHost } from '../tools/agentThreadTools'
import { threadPlace } from '../tools/agentThreadTools'
import { changeAction, type ChangeEntry } from '../changes/changeset'
import type { Changes } from '../changes/changes'
import { streamAgentTurn, warmAgent } from '../client'
import { projectMap, turnContext } from './context'
import { RESUME_MARGIN_MS } from './deadlines'
import { STOPPED_NOTE } from '../desk'
import type { DraftTest } from '../tools/draftTest'
import { defaultModel, PROGRAMS } from '../models'
import { NEW_THREAD_KEY, type NextMessage } from './nextMessage'
import { isCommandTool } from './outcomes'
import { projectGuides } from '../tools/projectGuides'
import type { ProjectThreads } from './projectThreads'
import { LIMITS_AGE_MS, type AgentProviders } from '../providers'
import { referencedThread } from './references'
import type { Review } from '../changes/review'
import { afterEvent, type AgentRun } from './run'
import type { Runs } from './runs'
import { createAgentThread, titleFromPrompt } from './threads'
import type { AgentMessageContext, AgentThread } from './threads'
import { createToolRunner, loadTools } from '../tools/toolRunner'
import { scopeAgentWorkspace, type AgentProject, type AgentWorkspace } from '../changes/workspace'

/** Verification errors trigger at most this many silent fix-up turns per request. */
const AUTO_FIX_LIMIT = 1
/** A little less than a waiting provider lives. */
const WARM_AGE_MS = 9 * 60_000

export const NO_CONTEXT: AgentMessageContext = { activePath: null, files: [], selection: null }

type SubmitIntent = {
  /** An explicit prompt submitted by a composer; consume its matching draft after admission. */
  fromDraft?: boolean
  /** Shown as a status row instead of a user bubble (verification follow-ups). */
  hidden?: string
  /** Continue an auto-fix chain instead of starting a fresh request. */
  autoFixAttempt?: number
  context?: AgentMessageContext
  /** Written by an agent or the IDE; the user keeps looking at the thread they are in. */
  background?: boolean
  /** The turn a waiting thread was made for. */
  begins?: boolean
  /** Sent by an agent: how often agents handed work on since the user wrote. */
  relay?: number
}

export type Turns = ReturnType<typeof createTurns>

/** A turn from the message that starts it until its changes are checked and handed on. */
export function createTurns(options: {
  host: SidebarHost
  workspace: AgentProject
  providers: AgentProviders
  threads: ProjectThreads
  next: NextMessage
  changes: Changes
  review: Review
  test: DraftTest
  runs: Runs
  /** What the thread's agent can do with other threads. */
  agentsFor(threadId: string, current: () => boolean): AgentThreadHost
  team: {
    /** What the Desk is told about all threads. */
    deskReport(): string
    /** A message starts a turn: from the user, or from an agent that handed work on `relay` times. */
    messaged(threadId: string, relay: number | undefined): void
    /** Tell waiting threads what has ended meanwhile. */
    tellNews(): void
    ended(threadId: string, stopped: boolean): Promise<void>
    startDue(): void
  }
  /** Open the project the app has open, if it is another one by now. */
  sync(): void
  renamed(threadId: string, title: string): void
}) {
  const { host, workspace, providers, threads, next, changes, review, test, runs, team } = options
  const preferences = usePreferenceValues()

  /** What a provider process is started with. */
  function providerSettings(thread: AgentThread) {
    const efforts = providers.modelEffortsNow(thread.provider, thread.model)
    return {
      provider: thread.provider,
      model: thread.model || defaultModel(thread.provider),
      effort: efforts.includes(thread.effort) ? thread.effort : efforts[0]!,
      cwd: host.projectPath,
      // A copied session knows the project as well as its own conversation.
      resumeSessionId: thread.session?.id ?? null,
      access: threads.modeOf(thread),
      webSearch: providers.defaults.now.webSearch,
      ...(thread.desk ? { desk: true } : {}),
      ...(PROGRAMS[thread.provider].suggestions && !thread.desk && preferences.agentSuggestions()
        ? { suggestions: true }
        : {})
    }
  }

  let warmed = { key: '', at: 0 }
  /** A message is being written: start its provider now, so that sending it does not wait for one. */
  async function warm(id: string) {
    const thread =
      id === NEW_THREAD_KEY ? createAgentThread(providers.newThreadSettings()) : threads.findNow(id)
    if (!thread || runs.hasNow(id) || !host.projectKey) return
    if (host.projectKey !== threads.project.now.key || !providers.availableNow(thread.provider))
      return
    // A copied session begins with its first message.
    if (thread.session?.kind === 'fork') return
    const settings = providerSettings(thread)
    const key = JSON.stringify([host.projectKey, settings])
    if (warmed.key === key && Date.now() - warmed.at < WARM_AGE_MS) return
    warmed = { key, at: Date.now() }
    const capabilities = await workspace.capabilities?.()
    if (warmed.key !== key || runs.hasNow(id)) return
    await warmAgent({
      ...settings,
      ...(capabilities ? { capabilities } : {}),
      // Requests need one; a warm-up does not send it.
      prompt: 'warm',
      context: null,
      clientSessionId: null
    })
  }

  /** What the provider is asked; null when the turn was stopped meanwhile. */
  async function requestFor(
    thread: AgentThread,
    run: AgentRun,
    tools: AgentWorkspace,
    current: () => boolean
  ): Promise<AgentTurnRequest | null> {
    const cwd = host.projectPath
    const capabilities = tools.capabilities ? await tools.capabilities() : undefined
    if (!current()) return null
    const settings = providerSettings(thread)
    const session = settings.resumeSessionId
    const [map, guides] = session
      ? []
      : await Promise.all([
          tools.listFiles().then(projectMap, () => null),
          projectGuides(tools, cwd ? thread.provider : null).catch(() => null)
        ])
    if (!current()) return null
    const parent = thread.side && !session ? thread.parentId : null
    const references = [parent, ...run.context.files.map(referencedThread)]
    const unsaved = (host.openEditors ?? []).filter(editor => editor.dirty)
    return {
      ...settings,
      ...(capabilities ? { capabilities } : {}),
      // The message goes as typed; what is open, selected or attached travels beside it.
      prompt: run.prompt,
      context: turnContext({
        nativeProject: !!cwd,
        ...run.context,
        map,
        guides,
        side: thread.side,
        // The provider's session remembers it, unless that session is another thread's.
        place: thread.session?.kind === 'resume' ? null : threadPlace(threads.list.now, thread.id),
        desk: thread.desk ? team.deskReport() : null,
        threads: threads.list.now.filter(entry => references.includes(entry.id)),
        unsaved: unsaved.flatMap(editor => (editor.path ? [editor.path] : [])),
        // A thread without a live provider session (new provider, or a session that could not start)
        // hands its recent transcript to the new session so the conversation continues.
        history: session ? [] : thread.messages
      }),
      ...(thread.session?.kind === 'fork' ? { fork: true } : {}),
      clientSessionId: thread.id,
      clientTurnId: run.turnId
    }
  }

  function apply(run: AgentRun, event: Exclude<AgentEvent, { type: 'toolRequest' }>) {
    const { threadId } = run
    const known = runs.findNow(threadId)
    if (known?.turnId === run.turnId) {
      const state = afterEvent(known.state, event)
      if (state !== known.state) runs.change(run, () => ({ state }))
    }
    switch (event.type) {
      case 'capabilities':
        runs.change(run, () => ({ steerable: event.steering }))
        break
      case 'session':
        threads.patch(threadId, thread => ({
          ...thread,
          session: { kind: 'resume', id: event.providerSessionId }
        }))
        break
      case 'context':
        threads.patch(threadId, thread => ({
          ...thread,
          context: {
            tokens: event.tokens ?? thread.context?.tokens ?? 0,
            window: event.window ?? thread.context?.window ?? null
          }
        }))
        break
      case 'limits': {
        const provider = threads.findNow(threadId)?.provider
        if (provider) providers.addLimits(provider, event.windows)
        break
      }
      case 'permission':
        if (threads.modeOf(threads.findNow(threadId)) === 'full')
          void runs.decidePermission(threadId, true)
        break
      case 'suggestion':
        return next.suggest(threadId, run.turnId, event.text)
      case 'input':
      case 'inputResolved':
      case 'done':
        break
      case 'signIn':
        return
      default:
        threads.receive(threadId, event)
        // A command may have changed the draft's folder.
        if (
          event.type === 'tool' &&
          event.status !== 'running' &&
          isCommandTool(event.name) &&
          threads.draftOwner(threadId) === threadId
        )
          void changes
            .draftFor(threadId)
            .takeFolder()
            .then(taken => (taken ? changes.refresh(threadId) : undefined))
            .catch(() => {})
        return
    }
    void threads.save()
  }

  /** Typing while the agent works queues the message as the next step instead of being dropped. */
  function queue(
    run: AgentRun,
    text: string,
    context: AgentMessageContext,
    draft: string | null,
    relay: number | undefined
  ) {
    const { threadId } = run
    const waiting = next.queuedNow(threadId)
    const sent = JSON.stringify([text, context])
    const known = [{ text: run.prompt, context: run.context }, ...waiting.slice(-1)]
    if (known.some(entry => JSON.stringify([entry.text, entry.context]) === sent)) return
    next.setQueued(threadId, [
      ...waiting,
      { id: crypto.randomUUID(), text, context, ...(relay === undefined ? {} : { relay }) }
    ])
    next.consume(threadId, draft, context)
  }

  async function submit(threadId: string, text?: string, intent: SubmitIntent = {}) {
    const typed = (text ?? next.draftNow(threadId)).trim()
    const waits = threads.findNow(threadId)?.waits
    // Writing to a thread that waits begins its work, with the message on top.
    const prompt =
      waits && typed && !intent.begins && !intent.hidden ? `${waits.prompt}\n\n${typed}` : typed
    const draft = text === undefined || intent.fromDraft ? typed : null
    const projectKey = host.projectKey
    if (!prompt || !projectKey) return
    options.sync()
    const context = intent.context ?? (intent.hidden ? NO_CONTEXT : next.contextOf(threadId))
    const queued = () => {
      const run = runs.findNow(threadId)
      if (run && !intent.hidden) queue(run, prompt, context, draft, intent.relay)
      return !!run
    }
    if (queued()) return
    const sameProject = threads.during()
    if (!threads.findNow(threadId)) return
    if (changes.loading.now) await changes.whenLoaded()
    if (!sameProject()) return
    if (providers.unknownNow()) await providers.refresh()
    const thread = threads.findNow(threadId)
    if (!sameProject() || !thread || threads.conflicted(threadId)) return
    // Stopped before it began.
    if (intent.begins && !runs.starting.hasNow(threadId)) return
    if (queued()) return
    if (!providers.availableNow(thread.provider) || projectKey !== host.projectKey) return
    // Fetch the tool dispatcher while the provider starts, so the first tool call does not wait.
    void loadTools().catch(() => {})
    const control = new AbortController()
    const current = () => sameProject() && host.projectKey === projectKey && !control.signal.aborted
    const run: AgentRun = {
      threadId,
      turnId: crypto.randomUUID(),
      startedAt: Date.now(),
      prompt,
      context,
      abort: control,
      state: { is: 'working' },
      steerable: false,
      sending: null
    }
    // Reserve the turn first; a double submit must not start two providers.
    runs.start(run)
    // A turn the IDE starts goes on with what came before; only the user begins anew.
    if (intent.relay !== undefined || !intent.hidden) team.messaged(threadId, intent.relay)
    review.kept.delete(threadId)
    changes.dropCheck(threadId)
    next.dropSuggestion(threadId)
    // The provider's session moves on, so copies that have not started get a recap instead.
    if (thread.session?.kind === 'resume')
      threads.update(entry =>
        entry.provider === thread.provider &&
        entry.session?.kind === 'fork' &&
        entry.session.id === thread.session?.id
          ? { ...entry, session: null, context: undefined }
          : entry
      )
    // A thread the user is not looking at keeps running beside the one they are.
    if (!intent.hidden && !intent.context && !intent.background && !thread.desk)
      threads.activeId.set(threadId)
    const messageId = crypto.randomUUID()
    let failure: unknown
    let tools: ReturnType<typeof createToolRunner> | undefined
    try {
      const draftFiles = changes.draftFor(threadId)
      // A fix-up belongs to the turn it fixes.
      if (!intent.hidden && !thread.side && !thread.desk) draftFiles.beginTurn(messageId)
      changes.setVerification(threadId, { state: 'idle' })
      const files = scopeAgentWorkspace(
        next.wrapWorkspace(draftFiles.workspace),
        current,
        control.signal
      )
      const withPrompt: AgentThread = {
        ...thread,
        title: thread.title === 'New thread' ? titleFromPrompt(prompt) : thread.title,
        messages: [
          ...thread.messages,
          intent.hidden
            ? { id: messageId, role: 'status', text: intent.hidden, createdAt: run.startedAt }
            : { id: messageId, role: 'user', text: prompt, context, createdAt: run.startedAt }
        ],
        updatedAt: run.startedAt,
        // Going on with a thread takes it back from wherever it was put.
        snooze: intent.hidden ? thread.snooze : undefined,
        resumeAt: undefined,
        waits: undefined,
        wokenAt: undefined,
        archivedAt: undefined,
        // Until it ends otherwise: closing the project cuts it off.
        outcome: 'stopped'
      }
      threads.patch(threadId, () => withPrompt)
      if (threads.activeId.now === threadId) providers.remember(withPrompt)
      if (withPrompt.title !== thread.title) options.renamed(threadId, withPrompt.title)
      if (!intent.hidden && !intent.context) next.consume(threadId, draft, context)
      await threads.save()
      if (!current()) return
      const request = await requestFor(thread, run, files, current)
      if (!request) return
      if (thread.desk) test.told()
      tools = createToolRunner({
        thread,
        tools: files,
        agents: options.agentsFor(threadId, current),
        changes,
        current,
        failed: error => threads.note(threadId, errorMessage(error), 'error')
      })
      const { answer } = tools
      const ended = Promise.withResolvers<void>()
      if (request.suggestions) next.expectSuggestion(threadId, run.turnId)
      const stream = streamAgentTurn(
        request,
        event => {
          if (!current()) return
          if (event.type === 'done') ended.resolve()
          if (event.type === 'toolRequest') return answer(event)
          apply(run, event)
        },
        control.signal
      )
      // Only a suggestion can follow the end of the turn, so nothing waits for the connection.
      if (request.suggestions)
        void stream.finally(() => next.endSuggestion(threadId, run.turnId)).catch(() => {})
      await Promise.race([stream, ended.promise])
    } catch (error) {
      failure = error
    } finally {
      // What tools still change belongs to this turn.
      if (current()) await tools?.idle()
      if (failure !== undefined && current()) fail(run, errorMessage(failure))
      // An old turn cannot clear a new project's running state or save its transcript there.
      if (sameProject() && runs.findNow(threadId)?.turnId === run.turnId)
        await finish(run, intent.autoFixAttempt ?? 0)
    }
  }

  function fail(run: AgentRun, message: string) {
    const failed: AgentEvent = { type: 'error', message }
    runs.change(run, ({ state }) => ({ state: afterEvent(state, failed) }))
    threads.note(run.threadId, message, 'error')
  }

  /** Close a turn: settle its rows, summarise its files, then check them or continue the queue. */
  async function finish(run: AgentRun, attempt: number) {
    const { threadId } = run
    const sameProject = threads.during()
    // An acknowledgement still on its way decides whether its message stays queued.
    await runs.findNow(threadId)?.sending?.task
    if (!sameProject()) return
    const stopped = run.abort.signal.aborted
    if (stopped)
      threads.note(
        threadId,
        threads.conflicted(threadId)
          ? 'This conversation changed in another window. The turn stopped and its draft was kept.'
          : STOPPED_NOTE
      )
    let changed: ChangeEntry[] = []
    const thread = threads.findNow(threadId)
    const ownDraft = threads.draftOwner(threadId) === threadId && !thread?.desk
    try {
      if (ownDraft) {
        changed = await changes.draftFor(threadId).turnChanges()
        await changes.refresh(threadId)
      }
    } catch (error) {
      if (sameProject()) fail(run, `Changes could not be read: ${errorMessage(error)}`)
    }
    if (!sameProject()) return
    const failed = runs.findNow(threadId)?.state.is === 'failed'
    threads.patch(threadId, value => ({
      ...endTurn(value, changed),
      outcome: stopped ? 'stopped' : failed ? 'failed' : 'done',
      ...(threads.visible.now[threadId] ? { visitedAt: Date.now() } : {})
    }))
    runs.settling.add(threadId)
    runs.starting.delete(threadId)
    runs.end(threadId)
    void threads.save()
    void providers.refreshLimits(LIMITS_AGE_MS)
    const ended = await settle(threadId, attempt, stopped)
    if (!sameProject()) return
    runs.settling.delete(threadId)
    // A turn that goes on, such as a repair, builds once it is over.
    if (ownDraft && !runs.busyNow(threadId)) test.follow(false, threadId)
    // Its result is on its way to the threads that wait for it before others build on theirs.
    const handedOn = ended ? team.ended(threadId, stopped) : null
    // Whatever ended, a side chat included, there is room for another thread.
    team.startDue()
    await handedOn
  }

  /** Check what a turn left and hand it on. False when the thread goes on by itself. */
  async function settle(threadId: string, attempt: number, stopped: boolean) {
    if (stopped) {
      changes.setVerification(threadId, {
        state: 'unchecked',
        reason: 'Turn stopped before the check ran.'
      })
      return true
    }
    const sameProject = threads.during()
    const current = () => sameProject() && !runs.hasNow(threadId)
    if (!current() || runNextQueued(threadId)) return false
    const thread = threads.findNow(threadId)
    // Part of a larger result: what it misses may still come from another thread, so only the
    // whole is repaired.
    const part = !!thread?.draftOver && !thread.take
    if (await checkAndRepair(threadId, part ? AUTO_FIX_LIMIT : attempt, current)) return false
    if (!current() || runNextQueued(threadId)) return false
    if (!thread || thread.outcome === 'failed') {
      // Only what ended this turn counts: going on after any other error would fail again at once.
      const resetsAt = thread?.messages.findLast(message => message.role === 'error')?.limit
        ?.resetsAt
      if (!thread?.unattended || !resetsAt || resetsAt <= Date.now()) return true
      threads.mark([threadId], { resumeAt: resetsAt + RESUME_MARGIN_MS })
      return false
    }
    // What the user is keeping or rejecting right now is settled first.
    if (part) await review.inProgress.now.get(threadId)?.catch(() => {})
    if (part && current() && changes.findNow(threadId))
      try {
        await review.merge(threadId)
        test.follow(true, thread.draftOver)
      } catch (error) {
        if (current()) threads.note(threadId, errorMessage(error), 'error')
      }
    return current()
  }

  /** Check the thread's changes. True when errors they add start a bounded fix-up turn. */
  async function checkAndRepair(
    threadId: string,
    attempt: number,
    current: () => boolean
  ): Promise<boolean> {
    const errors = await changes.check(threadId, current)
    if (!errors.length || attempt >= AUTO_FIX_LIMIT) return false
    const count = `${errors.length} error${errors.length === 1 ? '' : 's'}`
    void submit(
      threadId,
      `Salp checked your changes. They add ${count} to the project, files you did not touch included:\n${errors.slice(0, 20).join('\n')}\nFix them and leave problems that were there before.`,
      { hidden: `Found ${count} while verifying. Fixing…`, autoFixAttempt: attempt + 1 }
    )
    return true
  }

  /** Continue a thread with its oldest queued message. */
  function runNextQueued(id: string): boolean {
    if (runs.hasNow(id) || changes.isPendingNow(id) || threads.conflicted(id)) return false
    const thread = threads.findNow(id)
    if (!thread || !providers.availableNow(thread.provider)) return false
    const entry = next.unqueue(id, 0)
    if (!entry) return false
    void submit(id, entry.text, { context: entry.context, relay: entry.relay })
    return true
  }

  return {
    submit,
    checkAndRepair,
    warm: (id: string) => void warm(id).catch(() => {}),
    runQueued() {
      for (const id of Object.keys(next.queued.now)) runNextQueued(id)
      team.tellNews()
    },
    /** Send a message into the running turn; it waits its turn when the provider cannot take it. */
    async submitAndSteer(
      threadId: string,
      text: string,
      intent: SubmitIntent = { fromDraft: true }
    ) {
      const known = new Set(next.queuedNow(threadId))
      await submit(threadId, text, intent)
      const added = next.queuedNow(threadId).find(entry => !known.has(entry))
      if (added) await runs.steer(threadId, added.id)
    },
    /** Send the thread's last message again. */
    async retry(threadId: string) {
      const last = threads.findNow(threadId)?.messages.findLast(message => message.role === 'user')
      if (last) await submit(threadId, last.text, { context: last.context })
    }
  }
}

/** A thread whose turn is over, with a summary of the files it changed. */
function endTurn(thread: AgentThread, changed: readonly ChangeEntry[]): AgentThread {
  const now = Date.now()
  // The summary of a fix-up replaces the one of the turn it belongs to.
  const start = thread.messages.findLastIndex(message => message.role === 'user')
  const messages = thread.messages
    .filter((message, index) => index < start || message.role !== 'files')
    .map((message, index) => {
      if (index === start) return { ...message, finishedAt: now }
      // What was cut off does not look unfinished.
      return message.status === 'running' ? { ...message, status: 'error' as const } : message
    })
  if (changed.length)
    messages.push({
      id: crypto.randomUUID(),
      role: 'files',
      text: '',
      changes: changed.map(entry => ({
        path: entry.path,
        action: changeAction(entry),
        added: entry.added,
        removed: entry.removed
      })),
      createdAt: now
    })
  return { ...thread, messages, finishedAt: now }
}
