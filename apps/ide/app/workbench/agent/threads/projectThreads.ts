import { errorMessage } from '@salplabs/agent-host/protocol'
import { Cell } from '~/shared/cell'
import { usePreferenceValues } from '~/settings/idePreferences'
import { expireDeadlines } from './deadlines'
import { createThreadPersistence, type ThreadStore } from './threadStore'
import { threadFamily } from './threadTree'
import type { ToolImageStore } from '../tools/toolImageStore'
import type { AgentThread, AgentThreadMode, AgentTranscriptMessage } from './threads'
import {
  applyAgentEvent,
  growRows,
  isStreamed,
  withGrowing,
  type TranscriptEvent
} from './transcript'

const UNDO_MS = 8_000

/** What the user can take back about a thread. */
const THREAD_MARKS = [
  'visitedAt',
  'settledAt',
  'pinnedAt',
  'archivedAt',
  'snooze',
  'wokenAt',
  'resumeAt',
  'waits'
] as const
type ThreadMarks = Partial<Pick<AgentThread, (typeof THREAD_MARKS)[number]>>

/** Rows that agents are writing, by thread. */
type Growing = Readonly<Record<string, readonly AgentTranscriptMessage[]>>
const NONE: Growing = {}

export type ProjectThreads = ReturnType<typeof createProjectThreads>

/**
 * The threads of the open project: their list, which one is open, and their storage. Threads are
 * replaced, never mutated, so storage knows which ones changed.
 */
export function createProjectThreads(options: {
  store: ThreadStore
  images: ToolImageStore
  /** Another window went on with some of the threads. */
  conflictFound(): void
  /** The user took a step back, so threads can be due again. */
  undone(): void
}) {
  const { images } = options
  const preferences = usePreferenceValues()
  /** The open project, another object each time one opens. */
  const project = new Cell<{ readonly key: string | undefined }>({ key: undefined })
  const list = new Cell<readonly AgentThread[]>([])
  const activeId = new Cell<string | null>(null)
  /**
   * The rows being written, as they show: at most one frame behind `written`. They join their thread
   * with its next step, and before anything changes, reads or saves the whole thread.
   */
  const growing = new Cell(NONE)
  let written = NONE
  let frame: number | null = null
  /** Whether the list has the stored threads; until then it has only new ones. */
  let loaded = false
  const saveError = new Cell<string | null>(null)
  /** Which threads another window went on with, and what to do about it. */
  const conflict = new Cell<string | null>(null)
  /** Threads on screen, with the number of their tabs there: tabs unmount when they are hidden. */
  const visible = new Cell<Readonly<Record<string, number>>>({})
  const undoable = new Cell<{ text: string; run: () => void } | null>(null)
  let undoTimer: ReturnType<typeof setTimeout> | undefined
  /** Threads whose stored tool images were already requested. */
  let hydrated = new Set<string>()
  const persistence = createThreadPersistence(options.store, (key, error) => {
    if (!key || key !== project.now.key) return
    noteConflict(key)
    saveError.set(error ? `Threads could not be saved: ${errorMessage(error)}.` : null)
  })

  function noteConflict(key: string) {
    conflict.set(persistence.warning(key))
    if (conflict.now) options.conflictFound()
  }

  const findNow = (id: string | null | undefined) =>
    id ? list.now.find(thread => thread.id === id) : undefined

  /** Whether the project that is open now still is, for work that had to wait. */
  function during(): () => boolean {
    const before = project.now
    return () => project.now === before
  }

  function show() {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    growing.set(written)
  }
  /** Streamed text shows once per frame, however many pieces arrive between two. */
  function showSoon() {
    if (typeof requestAnimationFrame !== 'function') return show()
    // Frames pause in a hidden window; the next step shows there as well.
    frame ??= requestAnimationFrame(show)
  }

  /** Change threads, with everything written so far. */
  function update(recipe: (thread: AgentThread) => AgentThread) {
    const now = Date.now()
    list.set(
      list.now.map(thread => {
        const rows = written[thread.id]
        return recipe(
          rows
            ? { ...thread, messages: withGrowing(thread.messages, rows), updatedAt: now }
            : thread
        )
      })
    )
    written = NONE
    show()
  }
  /** Add what agents have written so far to their threads. */
  function settle() {
    if (written !== NONE) update(thread => thread)
  }
  function patch(id: string, recipe: (thread: AgentThread) => AgentThread) {
    update(thread => (thread.id === id ? recipe(thread) : thread))
  }

  /** Save soon. Resolves once it is done. */
  async function save() {
    settle()
    const { key } = project.now
    if (key) await persistence.save(key, list.now, loaded)
  }

  /** The thread whose draft this one works in; a side chat reads its parent's. */
  function draftOwner(id: string): string {
    const thread = findNow(id)
    return thread?.side && findNow(thread.parentId) ? thread.parentId! : id
  }

  /** Whether another window went on with the thread, or with one whose files it changes. */
  function conflicted(id: string) {
    const { key } = project.now
    if (!key || !persistence.warning(key)) return false
    // A side chat writes its parent's draft. A take can replace files in its job.
    const owner = draftOwner(id)
    const over = findNow(owner)?.draftOver
    return [id, owner, ...(over ? [over] : [])].some(entry => persistence.conflicted(key, entry))
  }

  async function read(...args: Parameters<typeof persistence.load>) {
    try {
      return await persistence.load(...args)
    } finally {
      if (args[0] === project.now.key) noteConflict(args[0])
    }
  }

  function offerUndo(text: string, run: () => void) {
    clearTimeout(undoTimer)
    undoable.set({ text, run })
    undoTimer = setTimeout(() => undoable.set(null), UNDO_MS)
  }

  /** Keep what a tool showed the model, so the thread still shows it after a reload. */
  function storeImages(threadId: string, messageId: string) {
    const { key } = project.now
    const shown = findNow(threadId)?.messages.findLast(message => message.id === messageId)?.images
    if (key && shown?.length) void images.save(key, threadId, messageId, shown).catch(() => {})
  }

  /** The thread is on screen, so its result counts as seen. */
  function visit(id: string) {
    const thread = findNow(id)
    if (!thread) return
    if (Math.max(thread.finishedAt ?? 0, thread.wokenAt ?? 0) <= (thread.visitedAt ?? 0)) return
    patch(id, current => ({ ...current, visitedAt: Date.now() }))
    void save()
  }

  return {
    project,
    list,
    activeId,
    growing,
    saveError,
    conflict,
    undoable,
    visible,
    findNow,
    during,
    settle,
    update,
    patch,
    save,
    draftOwner,
    conflicted,
    offerUndo,
    visit,
    activeNow: () => findNow(activeId.now),
    deskNow: () => list.now.find(thread => thread.desk),
    titleNow: (id: string) => findNow(id)?.title,
    /** A thread with those below it. */
    familyNow: (id: string) => threadFamily(list.now, id),
    isLoaded: () => loaded,

    /** Threads without a choice of their own follow the preference. */
    modeOf: (thread: AgentThread | undefined): AgentThreadMode =>
      // A side chat changes nothing by itself.
      thread?.side || thread?.desk ? 'ask' : (thread?.mode ?? preferences.agentAccess()),

    add(...threads: readonly AgentThread[]) {
      list.set([...threads, ...list.now])
    },
    /** Take threads off the list and out of storage. */
    remove(ids: ReadonlySet<string>) {
      settle()
      list.set(list.now.filter(thread => !ids.has(thread.id)))
      if (activeId.now && ids.has(activeId.now)) activeId.set(null)
      if (project.now.key) persistence.remove(project.now.key, ids)
      void save()
    },

    note(id: string, text: string, role: 'status' | 'error' = 'status') {
      const createdAt = Date.now()
      patch(id, thread => ({
        ...thread,
        messages: [...thread.messages, { id: crypto.randomUUID(), role, text, createdAt }],
        updatedAt: createdAt
      }))
    },

    /** Apply what a running agent did or wrote to its thread. Steps are saved. */
    receive(id: string, event: TranscriptEvent) {
      const thread = findNow(id)
      if (!thread) return
      if (isStreamed(event)) {
        written = { ...written, [id]: growRows(thread.messages, written[id] ?? [], event) }
        return showSoon()
      }
      patch(id, current => ({
        ...current,
        messages: applyAgentEvent(current.messages, event),
        updatedAt: Date.now()
      }))
      if (event.type === 'tool' && event.status !== 'running') storeImages(id, event.id)
      void save()
    },

    /** Set marks on some threads; with `text`, the user can take it back. */
    mark(ids: readonly string[], marks: ThreadMarks, text?: string) {
      const before = new Map(list.now.map(thread => [thread.id, thread]))
      update(thread => (ids.includes(thread.id) ? { ...thread, ...marks } : thread))
      void save()
      if (!text) return
      offerUndo(text, () => {
        update(thread => {
          const known = ids.includes(thread.id) && before.get(thread.id)
          return known
            ? { ...thread, ...Object.fromEntries(THREAD_MARKS.map(key => [key, known[key]])) }
            : thread
        })
        void save()
      })
    },
    undo() {
      const step = undoable.now
      if (!step) return
      clearTimeout(undoTimer)
      undoable.set(null)
      step.run()
      options.undone()
    },

    /** A tab with the thread is on screen, until the returned function is called. */
    show(id: string): () => void {
      visit(id)
      const count = (by: number) => {
        const { [id]: tabs = 0, ...others } = visible.now
        visible.set(tabs + by > 0 ? { ...others, [id]: tabs + by } : others)
      }
      count(1)
      return () => count(-1)
    },

    /** Leave the open project, whose threads are saved, for this one. Its threads are not loaded yet. */
    open(key: string | undefined) {
      void save()
      clearTimeout(undoTimer)
      project.set({ key })
      hydrated = new Set()
      loaded = false
      written = NONE
      show()
      for (const cell of [saveError, conflict, undoable, activeId]) cell.set(null)
      list.set([])
    },

    /** Add the project's stored threads to the ones started while they loaded. */
    async restore(retry: boolean) {
      const { key } = project.now
      if (!key || loaded) return
      const current = during()
      const stored = await read(key, retry ? list.now : undefined)
      if (!current()) return
      loaded = true
      settle()
      const now = Date.now()
      const all = [
        ...list.now,
        ...stored.filter(thread => !findNow(thread.id)).map(thread => expireDeadlines(thread, now))
      ]
      // One Desk per project: a conversation begun meanwhile goes on, an unused one gives way, and
      // any other conversation stays as a thread of its own.
      const desks = all.filter(thread => thread.desk)
      const desk = desks.find(thread => thread.messages.length) ?? desks.at(-1)
      list.set(
        all.flatMap(thread => {
          if (!thread.desk || thread === desk) return [thread]
          if (!thread.messages.length) return []
          // Its session was started as a Desk; the next turn starts a new one with a recap.
          return [{ ...thread, desk: undefined, session: null }]
        })
      )
      // Only a complete list may decide which images have lost their thread.
      void images.prune(key, new Set(list.now.map(thread => thread.id))).catch(() => {})
    },
    /** Throws when another window has changed a thread since it was loaded here. */
    async verify() {
      settle()
      if (project.now.key) await read(project.now.key, list.now, 'verify')
    },

    /** Load a reopened thread's tool images once, when it is shown. */
    showImages(id: string) {
      const { key } = project.now
      const thread = findNow(id)
      // A restored tab can be on screen before its thread has loaded.
      if (!key || !thread || hydrated.has(id)) return
      hydrated.add(id)
      if (!thread.messages.some(message => message.imageCount && !message.images?.length)) return
      const current = during()
      void images
        .load(key, id)
        .then(found => {
          if (!current() || !found.size) return
          patch(id, thread => ({
            ...thread,
            messages: thread.messages.map(message =>
              message.images?.length || !found.has(message.id)
                ? message
                : { ...message, images: found.get(message.id) }
            )
          }))
        })
        .catch(() => {})
    }
  }
}
