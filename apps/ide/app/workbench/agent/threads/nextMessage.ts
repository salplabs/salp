import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import { Cell } from '~/shared/cell'
import type { OpenedFile } from '~/files/openedFiles'
import { createAgentAttachments } from './attachments'
import type { AgentMessageContext } from './threads'

/** Draft and mention key for the composer before a thread exists (the ⌘I bar on a fresh project). */
export const NEW_THREAD_KEY = '__new__'

type QueuedAgentPrompt = {
  id: string
  text: string
  context: AgentMessageContext
  /** Sent by an agent: how often agents handed work on since the user wrote. */
  relay?: number
}

type ByThread<T> = Readonly<Record<string, T>>

function without<T>(record: ByThread<T>, id: string): ByThread<T> {
  const { [id]: _, ...rest } = record
  return rest
}

export type NextMessage = ReturnType<typeof createNextMessage>

/** What goes to each thread next: its draft, what is attached to it, and the messages that wait. */
export function createNextMessage(options: {
  host: SidebarHost
  includeActiveFile(): boolean
  /** Whether the thread is part of the project the app has open. */
  accepts(threadId: string): boolean
  /** The queued message that is on its way into the running turn. */
  sending(threadId: string): string | undefined
  /** The user writes a message to this thread. */
  typing(threadId: string): void
}) {
  const { host } = options
  const attachments = createAgentAttachments()
  const drafts = new Cell<ByThread<string>>({})
  const mentions = new Cell<ByThread<readonly string[]>>({})
  const queued = new Cell<ByThread<readonly QueuedAgentPrompt[]>>({})
  /** What the user may say next, as the thread's provider sees it. */
  const suggestions = new Cell<ByThread<{ turnId: string; text?: string }>>({})
  /** Text selected in an editor, and its file, which need not be the open one any more. */
  const selection = new Cell<AgentMessageContext['selection']>(null)
  let lastCaptured: string | null = null

  const draftNow = (id: string) => drafts.now[id] ?? ''
  const mentionsNow = (id: string) => mentions.now[id] ?? []
  const queuedNow = (id: string) => queued.now[id] ?? []

  function setDraft(id: string, text: string) {
    drafts.set({ ...drafts.now, [id]: text })
    if (text.trim()) options.typing(id)
  }
  function setMentions(id: string, paths: readonly string[]) {
    mentions.set({ ...mentions.now, [id]: paths })
  }
  function setQueued(id: string, entries: readonly QueuedAgentPrompt[]) {
    queued.set({ ...queued.now, [id]: entries })
  }

  /** Take a message out of the queue. One on its way into the turn stays. */
  function unqueue(id: string, index: number): QueuedAgentPrompt | null {
    const entry = queuedNow(id)[index]
    if (!entry || options.sending(id) === entry.id) return null
    setQueued(
      id,
      queuedNow(id).filter(other => other !== entry)
    )
    return entry
  }

  return {
    drafts,
    mentions,
    queued,
    suggestions,
    selection,
    draftNow,
    setDraft,
    mentionsNow,
    setMentions,
    queuedNow,
    setQueued,
    unqueue,
    wrapWorkspace: attachments.wrap,
    readAttachment: attachments.read,

    attach(id: string, files: readonly OpenedFile[]) {
      if (!options.accepts(id)) return
      const root = host.projectPath?.replace(/\\/g, '/').replace(/\/+$/, '')
      const paths = files.map(file => {
        const nativePath = file.path?.replace(/\\/g, '/')
        return root && nativePath?.startsWith(`${root}/`)
          ? nativePath.slice(root.length + 1)
          : attachments.add(file)
      })
      setMentions(id, [...new Set([...mentionsNow(id), ...paths])])
    },

    captureSelection() {
      const text = host.editorSelection()
      if (text !== lastCaptured) selection.set(text ? { text, path: host.activePath } : null)
      lastCaptured = text
    },
    clearSelection: () => selection.set(null),

    /** What travels with a message written now. */
    contextOf(id: string, attached = mentionsNow(id)): AgentMessageContext {
      const activePath = options.includeActiveFile() ? host.activePath : null
      return {
        activePath,
        files: [...new Set([...(activePath ? [activePath] : []), ...attached])],
        selection: selection.now
      }
    },

    /**
     * A message was sent or queued. What was written or attached since then, while its thread
     * loaded, stays.
     */
    consume(id: string, text: string | null, context: AgentMessageContext) {
      if (text !== null && draftNow(id).trim() === text) setDraft(id, '')
      if (mentionsNow(id).every(path => context.files.includes(path))) setMentions(id, [])
      if (selection.now?.text === context.selection?.text) selection.set(null)
    },

    /** Take a queued message back into the composer, with everything that went along. */
    editQueued(id: string, index: number) {
      const entry = unqueue(id, index)
      if (!entry) return
      // The open file goes along by itself.
      const own = entry.context.files.filter(
        path => !options.includeActiveFile() || path !== host.activePath
      )
      setMentions(id, [...new Set([...mentionsNow(id), ...own])])
      if (!selection.now) selection.set(entry.context.selection)
      const draft = draftNow(id).trim()
      setDraft(id, draft ? `${entry.text}\n\n${draft}` : entry.text)
    },

    /** Put a message that was sent before into the composer, in place of everything that waits. */
    writeAgain(id: string, text: string, context: AgentMessageContext | undefined) {
      setQueued(id, [])
      drafts.set({ ...drafts.now, [id]: text })
      setMentions(id, context?.files ?? [])
    },

    /** Hand what was written before the thread existed to it. */
    moveTo(id: string) {
      setDraft(id, draftNow(NEW_THREAD_KEY))
      setMentions(id, mentionsNow(NEW_THREAD_KEY))
      drafts.set(without(drafts.now, NEW_THREAD_KEY))
      mentions.set(without(mentions.now, NEW_THREAD_KEY))
    },

    /** The stream can deliver its suggestion after a later turn has finished. */
    expectSuggestion(id: string, turnId: string) {
      suggestions.set({ ...suggestions.now, [id]: { turnId } })
    },
    suggest(id: string, turnId: string, text: string) {
      if (suggestions.now[id]?.turnId === turnId)
        suggestions.set({ ...suggestions.now, [id]: { turnId, text } })
    },
    endSuggestion(id: string, turnId: string) {
      const current = suggestions.now[id]
      if (current?.turnId === turnId && !current.text) suggestions.set(without(suggestions.now, id))
    },
    dropSuggestion(id: string) {
      if (id in suggestions.now) suggestions.set(without(suggestions.now, id))
    },
    useSuggestion(id: string) {
      const text = suggestions.now[id]?.text
      if (text) setDraft(id, text)
    },

    /** Another project opens. */
    clear() {
      attachments.clear()
      for (const cell of [drafts, mentions, queued, suggestions]) cell.set({})
      selection.set(null)
      lastCaptured = null
    }
  }
}
