import { STORAGE_AREAS } from '@salplabs/ide-runtime/protocol'
import { SourceText, type SourceChange } from '~/workbench/editor/sourceText'
import type {
  CapturedDraft,
  DraftId,
  RecoveryDraft,
  WindowCopy,
  WorkspaceRecoveryStorage
} from './workspaceRecovery'

const DATABASE = STORAGE_AREAS.workspaceRecovery.path
/**
 * One store for everything. The keys are `[project, window, part, id]`, so a range of keys has the
 * copies of a project or one of them.
 */
const PARTS = 'parts'
type Part =
  /** When the window saved last. */
  | 'head'
  | 'layout'
  /** By the ID of the tab. */
  | 'view'
  /** By `DraftId`. Numbers come before paths. */
  | 'draft'
  /** What is large in a draft, by an ID that the draft has. */
  | 'content'
type PartKey = [projectKey: string, windowId: string, part: Part, id: DraftId]
type Row = { key: PartKey; value: unknown }
/** Shorter values stay in the draft. */
const SMALL = 1024
/**
 * Texts are stored in pieces of about this many characters. An edit only writes those that it
 * touches, and no single one holds up a frame.
 */
const PIECE = 1 << 17
const CONTENT_FIELDS = ['source', 'bytes', 'baseline', 'value'] as const

type ContentField = (typeof CONTENT_FIELDS)[number]
type DraftRow = Partial<Record<ContentField, unknown>> & {
  /** Where the fields are that this one lacks. A text has a list of pieces. */
  contents?: Partial<Record<ContentField, string | string[]>>
}

type StoredText = string | SourceText
interface Piece {
  readonly id: string
  readonly length: number
}
/** A content that this window has stored, and where. Only texts are compared with the next one. */
interface StoredContent {
  readonly text?: StoredText
  readonly pieces: readonly Piece[]
}
type StoredContents = Partial<Record<ContentField, StoredContent>>

export function uniqueId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
}

function isSmall(value: unknown): boolean {
  if (typeof value === 'string') return value.length <= SMALL
  if (value instanceof SourceText) return value.text.length <= SMALL
  if (value instanceof Uint8Array) return value.byteLength <= SMALL
  return value === null || typeof value !== 'object'
}

/** Gives a draft a string in place of a text, for a storage that takes it as a whole. */
export function joinText(draft: CapturedDraft): RecoveryDraft {
  return draft.kind === 'text' ? { ...draft, source: draft.source.toString() } : draft
}

/** What became of the text that was written, or undefined if all of it has to be written again. */
function changeOf(text: StoredText, written: StoredText): SourceChange | undefined {
  if (text instanceof SourceText) return text.changeSince(written)
  return text === written ? { from: 0, to: 0, end: 0 } : undefined
}

/**
 * Stores a text and says in which pieces. Those of `known` that the change since then did not touch
 * stay as they are. Every piece is a task of its own.
 */
async function storeText(
  text: StoredText,
  known: StoredContent | undefined,
  put: (id: string, value: string) => Promise<unknown>
): Promise<readonly Piece[]> {
  const length = text instanceof SourceText ? text.text.length : text.length
  const change = known?.text === undefined ? undefined : changeOf(text, known.text)
  if (known && change && change.from === change.to && change.from === change.end)
    return known.pieces
  const before: Piece[] = []
  const behind: Piece[] = []
  let start = 0
  let end = length
  if (known && change) {
    // A piece that ends where the change starts is written again, or typing on would add another
    // piece each time.
    for (const piece of known.pieces) {
      if (start + piece.length >= change.from) break
      before.push(piece)
      start += piece.length
    }
    const moved = change.end - change.to
    for (const piece of known.pieces.toReversed()) {
      if (end - piece.length < Math.max(start, change.to + moved)) break
      behind.unshift(piece)
      end -= piece.length
    }
  }
  const count = Math.ceil((end - start) / PIECE)
  const added: Piece[] = []
  for (let index = 0, from = start; index < count; index++) {
    const to = start + Math.round(((index + 1) * (end - start)) / count)
    const id = uniqueId()
    await put(id, text.slice(from, to))
    added.push({ id, length: to - from })
    from = to
  }
  return [...before, ...added, ...behind]
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** All rows of a project, or of one window in it. */
const rowsOf = (...start: string[]) => IDBKeyRange.bound(start, [...start, []])

const incomplete = () =>
  new Error('This workspace recovery snapshot is incomplete. It has been retained.')

/** Puts the contents back into a draft that was just read. */
function joinDraft({ contents, ...draft }: DraftRow, stored: ReadonlyMap<DraftId, unknown>) {
  const read = (id: string) => {
    if (!stored.has(id)) throw incomplete()
    return stored.get(id)
  }
  for (const [field, ids] of Object.entries(contents ?? {}) as [ContentField, string | string[]][])
    draft[field] = Array.isArray(ids) ? ids.map(read).join('') : read(ids)
  return draft as RecoveryDraft
}

function readCopies(rows: readonly Row[]): WindowCopy[] {
  const windows = Map.groupBy(rows, row => row.key[1])
  return Array.from(windows, ([windowId, ownRows]) => {
    const parts = Map.groupBy(ownRows, row => row.key[2])
    const byId = (part: Part) =>
      new Map((parts.get(part) ?? []).map(({ key, value }) => [key[3], value]))
    const contents = byId('content')
    const [head, layout] = [parts.get('head'), parts.get('layout')]
    if (!head || !layout) throw incomplete()
    return {
      windowId,
      updatedAt: head[0]!.value as number,
      layout: layout[0]!.value as WindowCopy['layout'],
      viewStates: Object.fromEntries(byId('view')) as WindowCopy['viewStates'],
      drafts: [...byId('draft').values()].map(draft => joinDraft(draft as DraftRow, contents))
    }
  })
}

/** A separate database keeps draft upgrades independent of project catalogs. */
export function createIndexedRecoveryStorage(): WorkspaceRecoveryStorage {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  /**
   * The contents of each draft that this window has stored for its project. The texts share their
   * characters with the editor.
   */
  let stored = new Map<DraftId, StoredContents>()
  let cachedDb: Promise<IDBDatabase> | null = null
  function open(): Promise<IDBDatabase> {
    if (typeof indexedDB === 'undefined')
      return Promise.reject(new Error('Draft recovery storage is unavailable.'))
    if (cachedDb) return cachedDb
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 5)
      let abandoned = false
      request.onupgradeneeded = () => {
        const db = request.result
        for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name)
        db.createObjectStore(PARTS, { keyPath: 'key' })
      }
      request.onerror = () =>
        reject(request.error ?? new Error('Could not open draft recovery storage.'))
      request.onblocked = () => {
        abandoned = true
        reject(new Error('Another Salp window is blocking draft recovery storage.'))
      }
      request.onsuccess = () => {
        if (abandoned) {
          request.result.close()
          return
        }
        const db = request.result
        const release = () => {
          if (cachedDb === pending) cachedDb = null
        }
        db.onclose = release
        db.onversionchange = () => {
          release()
          db.close()
        }
        resolve(db)
      }
    }).catch(error => {
      if (cachedDb === pending) cachedDb = null
      throw error
    })
    cachedDb = pending
    return pending
  }
  /** Runs `work` in one transaction, which keeps all of its writes or none. */
  async function transact<T>(
    mode: IDBTransactionMode,
    failed: string,
    work: (parts: IDBObjectStore) => Promise<T>
  ): Promise<T> {
    const database = await open()
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(PARTS, mode)
      let result: T
      let failure: unknown
      const fail = () => reject(failure ?? transaction.error ?? new Error(failed))
      transaction.oncomplete = () => (failure === undefined ? resolve(result) : fail())
      transaction.onerror = fail
      transaction.onabort = fail
      work(transaction.objectStore(PARTS)).then(
        value => {
          result = value
        },
        cause => {
          failure = cause
          try {
            transaction.abort()
          } catch {
            // It has ended by itself.
            fail()
          }
        }
      )
    })
  }
  /** Stores the contents of a draft apart from it, except for those that did not change. */
  async function splitDraft(
    draft: CapturedDraft,
    known: StoredContents,
    put: (id: string, value: unknown) => Promise<unknown>
  ): Promise<{ row: DraftRow; contents: StoredContents }> {
    const row: DraftRow = { ...draft }
    const contents: StoredContents = {}
    for (const field of CONTENT_FIELDS) {
      const value = row[field]
      if (isSmall(value)) {
        if (value instanceof SourceText) row[field] = value.toString()
        continue
      }
      delete row[field]
      if (typeof value === 'string' || value instanceof SourceText) {
        const pieces = await storeText(value, known[field], put)
        contents[field] = { text: value, pieces }
        row.contents = { ...row.contents, [field]: pieces.map(piece => piece.id) }
      } else {
        const id = uniqueId()
        await put(id, value)
        contents[field] = { pieces: [{ id, length: 1 }] }
        row.contents = { ...row.contents, [field]: id }
      }
    }
    return { row, contents }
  }
  const contentIds = (contents: StoredContents) =>
    Object.values(contents).flatMap(({ pieces }) => pieces.map(piece => piece.id))

  return {
    async read(projectKey) {
      const rows = await transact('readonly', 'Could not read workspace recovery.', parts =>
        settled(parts.getAll(rowsOf(projectKey)) as IDBRequest<Row[]>)
      )
      return readCopies(rows)
    },
    async save({ projectKey, windowId, updatedAt, change, replaces }) {
      const next = new Map(replaces ? [] : stored)
      const isStored = await transact(
        'readwrite',
        'Could not save workspace recovery.',
        async parts => {
          const key = (part: Part, id: DraftId = ''): PartKey => [projectKey, windowId, part, id]
          const put = (part: Part, id: DraftId, value: unknown) =>
            parts.put({ key: key(part, id), value } satisfies Row)
          if (replaces)
            for (const id of [windowId, ...replaces]) parts.delete(rowsOf(projectKey, id))
          else if ((await settled(parts.getKey(key('head')))) === undefined) return false
          put('head', '', updatedAt)
          if (change.layout) put('layout', '', change.layout)
          for (const [id, state] of change.viewStates)
            if (state) put('view', id, state)
            else parts.delete(key('view', id))
          for (const [id, draft] of change.drafts) {
            const known = next.get(id) ?? {}
            let kept: StoredContents = {}
            if (draft) {
              const { row, contents } = await splitDraft(draft, known, (content, value) =>
                settled(put('content', content, value))
              )
              put('draft', id, row)
              next.set(id, (kept = contents))
            } else {
              parts.delete(key('draft', id))
              next.delete(id)
            }
            const keptIds = new Set(contentIds(kept))
            for (const content of contentIds(known))
              if (!keptIds.has(content)) parts.delete(key('content', content))
          }
          return true
        }
      )
      if (isStored) stored = next
      return isStored
    },
    async lockWindow(windowId) {
      if (!locks) return () => {}
      return await new Promise<() => void | Promise<void>>((resolve, reject) => {
        // The browser releases this lock when its window closes or crashes.
        // A fresh store always gets a fresh UUID, including duplicated tabs.
        void locks
          .request(lockName(windowId), () => new Promise<void>(release => resolve(release)))
          .catch(reject)
      })
    },
    async takeOver(projectKey, { windowId, updatedAt }) {
      // Without locks nobody knows whether the window is open, so its copy stays.
      if (!locks) return null
      const release = await new Promise<(() => void) | null>(resolve => {
        void locks
          .request(lockName(windowId), { ifAvailable: true }, lock =>
            lock ? new Promise<void>(release => resolve(release)) : resolve(null)
          )
          .catch(() => resolve(null))
      })
      if (!release) return null
      try {
        const head = await transact('readonly', 'Could not read workspace recovery.', parts =>
          settled(
            parts.get([projectKey, windowId, 'head', ''] satisfies PartKey) as IDBRequest<
              Row | undefined
            >
          )
        )
        if (head?.value === updatedAt) return release
      } catch (cause) {
        release()
        throw cause
      }
      release()
      return null
    }
  }
}

const lockName = (windowId: string) => `salp-recovery-writer:${windowId}`
