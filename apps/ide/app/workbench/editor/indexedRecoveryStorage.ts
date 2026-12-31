import { STORAGE_AREAS } from '@salplabs/ide-runtime/protocol'
import { SourceText, type SourceChange } from './sourceText'
import type { WorkspaceRecoveryStorage } from './workspaceRecovery'

const DATABASE = STORAGE_AREAS.workspaceRecovery.path
const STORE = 'workspaces'
/** What drafts hold, apart from the records, which every checkpoint reads and writes. */
const CONTENTS = 'contents'
/** Shorter values stay in the record. */
const SMALL = 1024
/**
 * Texts are stored in pieces of about this many characters. An edit only writes those that it
 * touches, and no single one holds up a frame.
 */
const PIECE = 1 << 17
const CONTENT_FIELDS = ['source', 'bytes', 'baseline', 'value'] as const

type ContentField = (typeof CONTENT_FIELDS)[number]
type StoredDraft = Partial<Record<ContentField, unknown>> & {
  path?: string
  /** Where the fields are that this one lacks. A text has a list of pieces. */
  contents?: Partial<Record<ContentField, string | string[]>>
}

type StoredText = string | SourceText
interface Piece {
  readonly id: string
  readonly length: number
}
/** A text that this window has written, and where. */
interface WrittenText {
  readonly path: string | undefined
  readonly field: ContentField
  readonly text: StoredText
  readonly pieces: readonly Piece[]
}

export function uniqueRevision(): string {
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

/** The drafts of a record of either version, or none of one that others have to refuse. */
function draftsOf(record: unknown): StoredDraft[] {
  const { writers, drafts } = (record ?? {}) as { writers?: unknown; drafts?: unknown }
  if (Array.isArray(drafts)) return drafts
  if (!Array.isArray(writers)) return []
  return writers.flatMap(writer => {
    const held = (writer as { snapshot?: { drafts?: unknown } } | null)?.snapshot?.drafts
    return Array.isArray(held) ? held : []
  })
}

function contentIds(record: unknown): Set<string> {
  const ids = new Set<string>()
  for (const draft of draftsOf(record))
    if (draft?.contents) for (const id of Object.values(draft.contents).flat()) ids.add(id)
  return ids
}

/** Gives a record strings in place of texts, for a storage that takes it as a whole. */
export function joinTexts(record: unknown): void {
  for (const draft of draftsOf(record))
    if (draft.source instanceof SourceText) draft.source = draft.source.toString()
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
  known: WrittenText | undefined,
  contents: IDBObjectStore
): Promise<readonly Piece[]> {
  const length = text instanceof SourceText ? text.text.length : text.length
  const change = known && changeOf(text, known.text)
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
    const id = uniqueRevision()
    await settled(contents.put(text.slice(from, to), id))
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

/** Puts the contents back into the drafts of a record that was just read. */
async function attachContents(record: unknown, contents: IDBObjectStore): Promise<void> {
  await Promise.all(
    draftsOf(record).map(async draft => {
      if (!draft?.contents) return
      const read = async (id: string): Promise<unknown> => {
        const value: unknown = await settled(contents.get(id))
        if (value === undefined)
          throw new Error('This workspace recovery snapshot is incomplete. It has been retained.')
        return value
      }
      const fields = Object.entries(draft.contents) as [ContentField, string | string[]][]
      await Promise.all(
        fields.map(async ([field, stored]) => {
          draft[field] = Array.isArray(stored)
            ? (await Promise.all(stored.map(read))).join('')
            : await read(stored)
        })
      )
      delete draft.contents
    })
  )
}

/** A separate database keeps draft upgrades independent of project catalogs. */
export function createIndexedRecoveryStorage(): WorkspaceRecoveryStorage {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  /**
   * The texts of the last checkpoint, which the next one is compared with. They share their
   * characters with the editor. All other contents can change in place.
   */
  let written: Map<string | undefined, WrittenText[]> | undefined
  let cachedDb: Promise<IDBDatabase> | null = null
  function open(): Promise<IDBDatabase> {
    if (typeof indexedDB === 'undefined')
      return Promise.reject(new Error('Draft recovery storage is unavailable.'))
    if (cachedDb) return cachedDb
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      // Clients of version 1 put whole workspaces blindly, and those of version 2
      // would take drafts without contents for whole ones. Those of version 3 do not
      // know texts in pieces. The upgrade locks them out.
      const request = indexedDB.open(DATABASE, 4)
      let abandoned = false
      request.onupgradeneeded = () => {
        const names = request.result.objectStoreNames
        if (!names.contains(STORE))
          request.result.createObjectStore(STORE, { keyPath: 'projectKey' })
        if (!names.contains(CONTENTS)) request.result.createObjectStore(CONTENTS)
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
    work: (records: IDBObjectStore, contents: IDBObjectStore) => Promise<T>
  ): Promise<T> {
    const database = await open()
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction([STORE, CONTENTS], mode)
      let result: T
      let failure: unknown
      const fail = () => reject(failure ?? transaction.error ?? new Error(failed))
      transaction.oncomplete = () => (failure === undefined ? resolve(result) : fail())
      transaction.onerror = fail
      transaction.onabort = fail
      work(transaction.objectStore(STORE), transaction.objectStore(CONTENTS)).then(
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
  /** Writes the contents of drafts that are not stored yet and takes them out of the record. */
  async function detachContents(
    record: unknown,
    stored: ReadonlySet<string>,
    contents: IDBObjectStore
  ): Promise<{ record: unknown; held: WrittenText[] }> {
    const held: WrittenText[] = []
    const store = async (draft: StoredDraft, field: ContentField): Promise<string | string[]> => {
      const value = draft[field]
      const { path } = draft
      if (typeof value !== 'string' && !(value instanceof SourceText)) {
        const id = uniqueRevision()
        await settled(contents.put(value, id))
        return id
      }
      const known = written
        ?.get(path)
        ?.find(
          entry =>
            entry.field === field &&
            entry.pieces.every(piece => stored.has(piece.id)) &&
            changeOf(value, entry.text)
        )
      const pieces = await storeText(value, known, contents)
      held.push({ path, field, text: value, pieces })
      return pieces.map(piece => piece.id)
    }
    const detach = async (draft: StoredDraft): Promise<StoredDraft> => {
      if (draft.contents) return draft
      const next = { ...draft }
      for (const field of CONTENT_FIELDS) {
        if (isSmall(draft[field])) {
          if (draft[field] instanceof SourceText) next[field] = draft[field].toString()
          continue
        }
        next.contents = { ...next.contents, [field]: await store(draft, field) }
        delete next[field]
      }
      return next
    }
    const { writers } = record as { writers: { snapshot: { drafts: StoredDraft[] } }[] }
    const detached: unknown[] = []
    for (const writer of writers) {
      const drafts: StoredDraft[] = []
      for (const draft of writer.snapshot.drafts) drafts.push(await detach(draft))
      detached.push({ ...writer, snapshot: { ...writer.snapshot, drafts } })
    }
    return { record: { ...(record as object), writers: detached }, held }
  }
  return {
    read: projectKey =>
      transact('readonly', 'Could not read workspace recovery.', async (records, contents) => {
        const record: unknown = await settled(records.get(projectKey))
        await attachContents(record, contents)
        return record
      }),
    async update(projectKey, change, options) {
      const held = await transact(
        'readwrite',
        'Could not save workspace recovery.',
        async (records, contents) => {
          const record: unknown = await settled(records.get(projectKey))
          const stored = contentIds(record)
          if (options?.withContents) await attachContents(record, contents)
          const next = change(record)
          if (next === undefined) return undefined
          const detached = await detachContents(next, stored, contents)
          records.put(detached.record)
          const kept = contentIds(detached.record)
          for (const id of stored) if (!kept.has(id)) contents.delete(id)
          return detached.held
        }
      )
      if (held) written = Map.groupBy(held, entry => entry.path)
    },
    async retainWriter(writerId) {
      if (!locks) return () => {}
      return await new Promise<() => void | Promise<void>>((resolve, reject) => {
        // The browser releases this lock when its window closes or crashes.
        // A fresh store always gets a fresh UUID, including duplicated tabs.
        void locks
          .request(`salp-recovery-writer:${writerId}`, async () => {
            await new Promise<void>(release => {
              resolve(release)
            })
          })
          .catch(reject)
      })
    },
    async claimWriter(writerId, claim) {
      // Without a liveness primitive, preserving an old copy is safer than
      // claiming a journal that another window might still need.
      if (!locks) return false
      let acquired = false
      try {
        return await locks.request(
          `salp-recovery-writer:${writerId}`,
          { ifAvailable: true },
          async lock => {
            if (lock === null) return false
            acquired = true
            await claim()
            return true
          }
        )
      } catch (cause) {
        if (acquired) throw cause
        return false
      }
    }
  }
}
