import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import { Cell } from '~/shared/cell'
import type { Changes } from './changes/changes'
import { DESK_TITLE } from './desk'
import { deskModel, modelsFor } from './models'
import type { NextMessage } from './threads/nextMessage'
import type { ProjectThreads } from './threads/projectThreads'
import type { AgentProviders } from './providers'
import { referencedThread } from './threads/references'
import type { Runs } from './threads/runs'
import { createAgentThread, type AgentThread } from './threads/threads'
import type { Turns } from './threads/turns'

/** The panel behind ⌘I. It talks to the Desk, or to another thread it was asked to show. */
export function createDeskPanel(options: {
  host: SidebarHost
  providers: AgentProviders
  threads: ProjectThreads
  next: NextMessage
  changes: Changes
  runs: Runs
  turns: Pick<Turns, 'submit' | 'submitAndSteer'>
  /** Open the project the app has open, if it is another one by now. */
  sync(): void
}) {
  const { host, providers, threads, next, changes, runs, turns } = options
  /** The thread it shows instead of the Desk. */
  const shownId = new Cell<string | null>(null)
  /** Another number each time something asks the panel to open. */
  const summons = new Cell(0)

  /** The project's Desk, made when it is first needed. */
  async function openDesk(): Promise<AgentThread | null> {
    if (!host.projectKey) return null
    options.sync()
    const sameProject = threads.during()
    if (changes.loading.now) await changes.whenLoaded()
    if (!sameProject()) return null
    const known = threads.deskNow()
    const id = known?.provider ?? providers.defaults.now.provider
    const choices = providers.modelChoicesNow(id)
    // Only the model picked here is picked again; the user's own may be one the list lacks.
    const automatic = known?.model === deskModel(id, modelsFor(id))
    if (known && (!automatic || choices.some(choice => choice.id === known.model))) return known
    const model = deskModel(id, choices)
    const settings = { provider: id, model, effort: providers.modelEffortsNow(id, model)[0]! }
    if (known) threads.patch(known.id, thread => ({ ...thread, ...settings }))
    else {
      const desk = { ...createAgentThread(settings), title: DESK_TITLE, desk: true }
      threads.list.set([...threads.list.now, desk])
      next.moveTo(desk.id)
    }
    void threads.save()
    return threads.deskNow() ?? null
  }

  return {
    /** The thread it shows: the Desk, unless it was asked for another one. */
    threadId: () => {
      const list = threads.list.value
      return (
        (list.find(({ id }) => id === shownId.value) ?? list.find(({ desk }) => desk))?.id ?? null
      )
    },
    shownId,
    summons,
    openDesk,
    summon: () => summons.set(summons.now + 1),

    /** Show a thread, or the Desk again. */
    show(id: string | null) {
      const thread = threads.findNow(id)
      shownId.set(thread && !thread.desk ? thread.id : null)
      if (shownId.now) changes.checkShown(shownId.now)
    },

    /** Forget the Desk's conversation. Its threads stay. */
    clearDesk() {
      const desk = threads.deskNow()
      if (!desk || runs.busyNow(desk.id)) return
      threads.patch(desk.id, thread => ({
        ...thread,
        messages: [],
        providerSessionId: null,
        sessionReady: false,
        context: undefined
      }))
      void threads.save()
    },

    /**
     * What the panel sends goes to the Desk, with two exceptions: a selection asks about just that,
     * so it gets a thread of its own, and a single mentioned thread is written to directly.
     */
    async send(text: string): Promise<string | null> {
      const prompt = text.trim()
      const desk = prompt ? await openDesk() : null
      if (!desk) return null
      const mentions = next.mentionsNow(desk.id)
      const named = mentions.flatMap(entry => referencedThread(entry) ?? [])
      const target = named.length === 1 ? threads.findNow(named[0]) : undefined
      if (!next.selection.now && !target) {
        await turns.submit(desk.id, prompt, { fromDraft: true })
        return desk.id
      }
      const files = mentions.filter(entry => !target || referencedThread(entry) !== target.id)
      const context = next.contextOf(desk.id, files)
      const thread = target ?? createAgentThread(providers.newThreadSettings())
      const { id } = thread
      if (!target) {
        threads.add(thread)
        threads.activeId.set(id)
      }
      if (next.draftNow(desk.id).trim() === prompt) next.setDraft(desk.id, '')
      next.setMentions(desk.id, [])
      next.clearSelection()
      shownId.set(id)
      void threads.save()
      const sameProject = threads.during()
      const known = new Set(thread.messages.map(message => message.id))
      await turns.submitAndSteer(id, prompt, { context })
      if (!sameProject()) return id
      // Without its provider the thread could not take the message, so it waits in the composer.
      const taken =
        next.queuedNow(id).some(entry => entry.text.endsWith(prompt)) ||
        threads
          .findNow(id)
          ?.messages.some(message => message.role === 'user' && !known.has(message.id))
      if (!taken && !next.draftNow(id)) {
        next.setDraft(id, prompt)
        next.setMentions(id, files)
      }
      return id
    }
  }
}
