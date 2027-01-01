/**
 * The studio's edits of an entity's files (the entity itself, its controllers,
 * its textures) and their undo steps. An edit of an existing file is an
 * unsaved change of the file's shared resource, saved with the tab. A new file
 * is written at once, and undoing its step removes it again. A step only moves
 * while every file still holds what the studio left there, so an edit made
 * elsewhere since is never overwritten.
 */
import { createSignal } from 'solid-js'
import type {
  HistoryDirection,
  ResourceTransaction,
  TransactionResource
} from '@salplabs/ide-core/workspace'
import { cloneImageData } from '@salplabs/asset-source/imageData'
import type {
  CreatedContent,
  CreatedFile,
  CreatedFileIo,
  LinkedFiles
} from '~/workbench/editor/linkedFiles'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import { trackResourceWork } from '~/workbench/resources/resourcePendingWork'

export type StudioFileAccess = {
  /** The tab's shared resources of the files it edits. */
  files: LinkedFiles
  exists: (path: string) => Promise<boolean>
  /** A file as it is now, unsaved edits included. */
  readText: (path: string) => Promise<string>
  readBytes: (path: string) => Promise<Uint8Array>
  /** Write a new file at once. */
  createText: (path: string, text: string) => Promise<void>
  createBytes?: (path: string, bytes: Uint8Array) => Promise<void>
  /** Delete a file, so undoing a step that created it removes it again. */
  remove?: CreatedFileIo['remove']
  /** Wait until the project index has read the unsaved edits. */
  settle?: () => Promise<void>
}

/** What undo or redo did: ran the step, had none, or left it because a file changed since. */
type StudioFileStep = 'done' | 'empty' | { changed: string }
/** `before: null` is a file the step creates; any other file must still hold `before`. */
export type StudioFileChange =
  | { path: string; before: string; after: string }
  | { path: string; before: null; after: CreatedContent }

type Step = { created: CreatedFile[]; edited: ResourceTransaction | null }

/** Steps kept for undo; older ones are forgotten. */
const LIMIT = 100

const holds = (member: TransactionResource, edited: ResourceTransaction, side: HistoryDirection) =>
  member.transactionEntries(side).includes(edited)

/** A file of the step was reverted or read again from disk, which ends its undo history. */
const forgotten = ({ edited }: Step) =>
  !!edited &&
  [...edited.members].some(
    member => !holds(member, edited, 'undo') && !holds(member, edited, 'redo')
  )

export function createStudioFileHistory(access: () => StudioFileAccess | null) {
  const [undoStack, setUndoStack] = createSignal<Step[]>([])
  const [redoStack, setRedoStack] = createSignal<Step[]>([])
  // Steps run one at a time, so two quick undos never move the same step.
  let tail: Promise<unknown> = Promise.resolve()

  function enqueue<T>(work: (io: StudioFileAccess) => Promise<T>): Promise<T> {
    const io = access()
    if (!io) return Promise.reject(new Error('This preview cannot change project files.'))
    const run = tail.then(() => work(io))
    tail = run.catch(() => undefined)
    // The caller reports a failure; closing the tab only has to wait for the work.
    void trackResourceWork(io.files, tail)
    return run
  }

  function record(step: Step) {
    if (!step.created.length && !step.edited) return
    setUndoStack([...undoStack(), step].slice(-LIMIT))
    setRedoStack([])
  }

  const fileIo = (io: StudioFileAccess): CreatedFileIo => ({
    exists: io.exists,
    read: (path, text) => (text ? io.readText(path) : io.readBytes(path)),
    async write(path, content) {
      if (typeof content === 'string') return io.createText(path, content)
      if (!io.createBytes) throw new Error('This preview cannot write binary files.')
      return io.createBytes(path, content)
    },
    async remove(path, discarded) {
      if (!io.remove) throw new Error('This preview cannot delete files.')
      return io.remove(path, discarded)
    }
  })
  /** Create every file, or none: a failure removes those already written. */
  async function createAll(io: StudioFileAccess, created: readonly CreatedFile[]) {
    const written: CreatedFile[] = []
    try {
      for (const file of created) {
        await file.write(fileIo(io))
        written.push(file)
      }
    } catch (cause) {
      for (const file of written) await file.remove(fileIo(io)).catch(() => undefined)
      throw cause
    }
  }

  /** Remove every file, or none: a failure writes those already removed again. */
  async function removeAll(
    io: StudioFileAccess,
    created: readonly CreatedFile[],
    discarded: readonly DiscardedEdits[]
  ) {
    const removed: CreatedFile[] = []
    try {
      for (const [index, file] of created.entries()) {
        await file.remove(fileIo(io), discarded[index])
        removed.push(file)
      }
    } catch (cause) {
      for (const file of removed) await file.write(fileIo(io)).catch(() => undefined)
      throw cause
    }
  }

  /** Change one existing text file as one undo step. */
  const write = (path: string, text: string | ((source: string) => string)) =>
    enqueue(async io => {
      const edited = await io.files.edit([
        { path, update: typeof text === 'string' ? () => text : text }
      ])
      record({ created: [], edited })
      await io.settle?.()
    })

  /**
   * Change several files as one undo step, each only if it still holds its
   * `before` text (a `null` one must not exist yet); nothing changes when one
   * does not.
   */
  const writeAll = (changes: readonly StudioFileChange[]) =>
    enqueue(async io => {
      const created: CreatedFile[] = []
      const edits: { path: string; update: (source: string) => string }[] = []
      for (const change of changes) {
        const { path, before, after } = change
        if (before === null) {
          if (await io.exists(path)) throw new Error(`${path} already exists; nothing was changed.`)
          created.push(
            io.files.createdFile(
              path,
              typeof after === 'string' ? await io.files.formatText(path, after) : after
            )
          )
        } else
          edits.push({
            path,
            update: source => {
              if (source !== before)
                throw new Error(`${path} changed meanwhile; nothing was changed.`)
              return after
            }
          })
      }
      const edited = edits.length ? await io.files.edit(edits) : null
      try {
        await createAll(io, created)
      } catch (cause) {
        if (edited) await io.files.moveTransaction(edited, 'undo')
        throw cause
      }
      record({ created, edited })
      await io.settle?.()
    })

  async function loadTexture(io: StudioFileAccess, path: string) {
    if (isReadonlyResourcePath(path)) throw new Error(`${path} is read only.`)
    // Brings the layers and undo steps of the texture studio, which only an edit needs.
    const { acquireTextureResource } = await import('~/features/texture/textureEditorResource')
    const texture = io.files.link(path, acquireTextureResource)
    if (!(await texture.ensureLoaded())) throw new Error(`${path} could not be read.`)
    await texture.flush?.()
    const { value, conflict } = texture.snapshot()
    if (!value) throw new Error(`${path} could not be read.`)
    if (conflict)
      throw new Error(`${path} also changed on disk. Resolve the conflict before editing it.`)
    return { texture, value }
  }

  /** A copy of a texture's pixels as they are now. */
  const readTexture = (path: string): Promise<ImageData> =>
    enqueue(async io => cloneImageData((await loadTexture(io, path)).value.imageData))

  /**
   * Change a texture's pixels as one undo step: `change` gets a copy of them
   * and returns the new ones, or null to leave the texture.
   */
  const editTexture = (path: string, change: (image: ImageData) => ImageData | null) =>
    enqueue(async io => {
      const { texture, value } = await loadTexture(io, path)
      const imageData = change(cloneImageData(value.imageData))
      if (!imageData) return
      const top = () => texture.transactionEntries('undo').at(-1)
      const previous = top()
      if (!(await texture.commit({ ...value, imageData, contentRevision: undefined })))
        throw new Error(`${path} could not be changed.`)
      const edited = top()
      if (edited && edited !== previous) record({ created: [], edited })
    })

  const step = (direction: HistoryDirection): Promise<StudioFileStep> => {
    if (!access()) return Promise.resolve('empty')
    const back = direction === 'undo'
    const [from, setFrom, to, setTo] = back
      ? [undoStack, setUndoStack, redoStack, setRedoStack]
      : [redoStack, setRedoStack, undoStack, setUndoStack]
    return enqueue(async io => {
      await io.files.flush()
      for (;;) {
        const next = from().at(-1)
        if (!next) return 'empty'
        if (forgotten(next)) {
          setFrom(from().slice(0, -1))
          continue
        }
        const { created, edited } = next
        // The file's own editor may have stepped the edit already.
        const pending =
          !!edited && [...edited.members].some(member => holds(member, edited, direction))
        if (!pending && !created.length) {
          setFrom(from().slice(0, -1))
          setTo([...to(), next])
          continue
        }
        const discarded = created.map(file => file.captureEdits())
        // A file changed elsewhere since: the step stays, so it can run once the file is back.
        for (const file of created)
          if (await file.changed(direction, fileIo(io))) return { changed: file.path() }
        if (pending && edited) {
          const blocked = [...edited.members].find(
            member => !member.canStageTransaction(edited, direction)
          ) as { sourcePaths?: readonly string[] } | undefined
          if (blocked || !(await io.files.moveTransaction(edited, direction)))
            return { changed: blocked?.sourcePaths?.[0] ?? 'A file' }
        }
        try {
          if (back) await removeAll(io, created, discarded)
          else await createAll(io, created)
        } catch (cause) {
          if (pending && edited) await io.files.moveTransaction(edited, back ? 'redo' : 'undo')
          throw cause
        }
        setFrom(from().slice(0, -1))
        setTo([...to(), next])
        await io.settle?.()
        return 'done'
      }
    })
  }

  return {
    write,
    writeAll,
    readTexture,
    editTexture,
    canUndo: () => undoStack().some(step => !forgotten(step)),
    canRedo: () => redoStack().some(step => !forgotten(step)),
    /** Step the files the last step changed, unless one changed since (then it stays). */
    undo: () => step('undo'),
    redo: () => step('redo')
  }
}
