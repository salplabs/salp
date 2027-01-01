import { createSignal } from '@solidjs/signals'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import type { Changes, EditorDocument } from '@salplabs/pegea/document'
import {
  hasUnsavedResourceChangesNow,
  resourceHistory,
  ResourceTransactions,
  type HistoryDirection,
  type ResourceTransaction,
  type TransactionResource
} from '@salplabs/ide-core/workspace'
import type {
  EditorSession,
  EditorSessionFactoryContext
} from '~/workbench/editor/editorDefinitions'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import type {
  DocumentResource,
  EditableEditorResource
} from '~/workbench/resources/editorResourceTypes'
import type {
  EditorResourceHandle,
  EditorResourceRegistry
} from '~/workbench/resources/editorResourceStore'
import {
  commitDocumentTransaction,
  createResourceCollection
} from '~/workbench/resources/resourceCollection'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { isReadonlyResourcePath, missingFileError } from '~/workbench/resources/resourceAccess'
import { isJsonDocumentPath } from '~/workbench/lsp/documentPathKinds'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { isNotFound } from '~/utils/notFound'

const LINKED_FILES = 'linked-files:'

type Document = DocumentResource
type Member = EditableEditorResource & TransactionResource

type Creation = TransactionResource & {
  path(): string
  exists(): boolean
  /** Throws if undo or redo would lose what the path holds now. */
  check(direction: HistoryDirection): Promise<void>
}

export type CreatedContent = string | Uint8Array
export type CreatedFileIo = {
  exists(path: string): Promise<boolean>
  /** The file as it is now, unsaved edits included. */
  read(path: string, text: boolean): Promise<CreatedContent>
  write(path: string, content: CreatedContent): Promise<void>
  /** Fails if the file has unsaved edits that aren't in `discarded`. */
  remove(path: string, discarded: DiscardedEdits): Promise<void>
}
export type CreatedFile = {
  path(): string
  remap(from: string, to: string): void
  /** Whether undo would lose, or redo overwrite, what the path holds now. */
  changed(direction: HistoryDirection, io: CreatedFileIo): Promise<boolean>
  write(io: CreatedFileIo): Promise<void>
  /** The unsaved edits that `remove` can drop. Take them before `changed`, to keep all later ones. */
  captureEdits(): DiscardedEdits
  remove(io: CreatedFileIo, discarded?: DiscardedEdits): Promise<void>
}

function sameContent(left: CreatedContent, right: CreatedContent): boolean {
  if (typeof left === 'string' || typeof right === 'string') return left === right
  return left.length === right.length && left.every((byte, index) => byte === right[index])
}

type LinkedTextEdit =
  | {
      path: string
      /** The new text for the file as it is now, unsaved edits included. */
      update: (source: string) => string
    }
  | {
      path: string
      /** Small text changes evaluated directly against the live document. */
      edit: (document: EditorDocument) => Changes | null
    }

/**
 * The project files a studio changes besides the one its tab shows. Each is
 * the shared resource of its path, so an edit stays unsaved until Save, joins
 * the edits of any other tab on that file, and is saved, reverted and closed
 * with this tab. `readsJson` is for a studio that shows their parsed values.
 */
export function acquireLinkedFiles(
  context: EditorSessionFactoryContext,
  { readsJson = false } = {}
) {
  const { acquire, sourceResource, readExternalText, services } = createSessionTools(context)
  const identity = `${LINKED_FILES}${context.tab.id}`
  return acquire(identity, () => {
    let linked: { path: string; handle: EditorResourceHandle<Member> }[] = []
    const [read, publish] = createSignal<readonly Member[]>([])
    const members = () => linked.map(entry => entry.handle.resource)
    const collection = createResourceCollection<null>(
      identity,
      members,
      () => {
        for (const { handle } of linked) handle.release()
        linked = []
      },
      read
    )

    const transactions = new ResourceTransactions()
    // Read back right after a change, before the graph settles; the signal only notifies.
    let creations: Creation[] = []
    const createdFiles: CreatedFile[] = []
    const [readCreations, notifyCreations] = createSignal(0)
    const creationsChanged = () => void notifyCreations(count => count + 1)
    const history = resourceHistory(() => {
      read()
      readCreations()
      return [...members(), ...creations]
    })

    /** How a file this tab creates reaches the project. */
    const createdIo = (text: boolean): CreatedFileIo => {
      const {
        readText = readExternalText,
        readBytes,
        readExternalBytes = readBytes,
        saveText,
        saveBytes,
        deleteFile
      } = services
      const bytesUnavailable = (path: string) => () =>
        Promise.reject(new Error(`Reading ${path} is not available.`))
      return {
        exists: path =>
          Promise.resolve(
            text ? readExternalText(path) : (readExternalBytes ?? bytesUnavailable(path))(path)
          ).then(
            content => content !== undefined,
            cause => {
              if (isNotFound(cause)) return false
              throw cause
            }
          ),
        read: async path =>
          text
            ? ((await readText(path)) ?? '')
            : (readBytes ?? readExternalBytes ?? bytesUnavailable(path))(path),
        write: async (path, content) => {
          if (!saveText || !saveBytes) throw new Error(`Could not create ${path}.`)
          if (typeof content !== 'string') return saveBytes({ path }, content)
          const file = {
            path,
            isExpected: (disk: string | null) => disk === null,
            snapshot: () => ({ source: content })
          }
          const result = await saveText(file, content)
          if (result.kind === 'conflict') throw new Error(`${path} already exists.`)
          await result.published
          // A buffer that still shows this text has nothing left to save.
          const open = context.resources.documentAt(path)
          if (open?.snapshot().source === content) open.markClean()
        },
        remove: async (path, discarded) => {
          if (!deleteFile) throw new Error(`Deleting ${path} is not available.`)
          await deleteFile(path, discarded)
        }
      }
    }

    /**
     * A file a studio creates at once, which undo removes and redo writes
     * again. It follows renames of its path.
     */
    function createdFile(path: string, content: CreatedContent): CreatedFile {
      const hasOtherDraft = () =>
        context.resources
          .forPath(path)
          .some(
            resource =>
              hasUnsavedResourceChangesNow(resource) &&
              !(
                resource.kind === 'document' && (resource as Document).snapshot().source === content
              )
          )
      const file: CreatedFile = {
        path: () => path,
        remap(from, to) {
          const suffix = documentPathSuffix(path, from)
          if (suffix !== null) path = `${to}${suffix}`
        },
        async changed(direction, io) {
          // A file deleted by another program can still have edits in an editor.
          if (!(await io.exists(path))) return direction === 'undo' && hasOtherDraft()
          return (
            direction === 'redo' ||
            !sameContent(await io.read(path, typeof content === 'string'), content)
          )
        },
        write: io => io.write(path, content),
        captureEdits: () => new DiscardedEdits(context.resources.forPath(path)),
        async remove(io, discarded = file.captureEdits()) {
          // Deleted elsewhere already: only the buffers are left.
          if (await io.exists(path)) await io.remove(path, discarded)
          // A buffer still open on it must not bring it back on Save, except with newer edits.
          for (const resource of context.resources.forPath(path))
            if (discarded.includes(resource)) {
              if (resource.kind === 'document') (resource as Document).markClean(null)
              else if (resource.kind === 'binary') (resource as EditableEditorResource).markClean()
            }
        }
      }
      createdFiles.push(file)
      return file
    }

    /** The text a new file is written with: formatted as the project asks. */
    const formatText = async (path: string, source: string) =>
      (await services.formatText?.(path, source)) ?? source

    /** A file this tab created, as a member of the undo step it was created in. */
    function creation(
      path: string,
      content: CreatedContent,
      transaction: ResourceTransaction
    ): Creation {
      const file = createdFile(path, content)
      let exists = true
      const setExists = (next: boolean) => {
        exists = next
        creationsChanged()
      }
      const resource: Creation = {
        path: file.path,
        exists: () => exists,
        transactionEntries: direction => (exists === (direction === 'undo') ? [transaction] : []),
        canStageTransaction: (_, direction) => exists === (direction === 'undo'),
        stageTransaction: (_, direction) => setExists(direction === 'redo'),
        async check(direction) {
          if (await file.changed(direction, createdIo(typeof content === 'string')))
            throw new Error(
              direction === 'redo'
                ? `${file.path()} already exists.`
                : `${file.path()} changed since; undo would delete it.`
            )
        },
        async publishSource() {
          const created = exists
          const io = createdIo(typeof content === 'string')
          const discarded = file.captureEdits()
          try {
            await resource.check(created ? 'redo' : 'undo')
            await (created ? file.write(io) : file.remove(io, discarded))
          } catch (cause) {
            setExists(!created)
            throw cause
          }
        },
        reserveTransaction: () => ({ ready: Promise.resolve(), release() {} })
      }
      transaction.members.add(resource)
      return resource
    }

    /** Write one new file, refusing one that exists. */
    async function write(path: string, content: CreatedContent) {
      const { createText, createBytes } = services
      if (isReadonlyResourcePath(path)) throw new Error(`${path} is read only.`)
      if (!(typeof content === 'string' ? createText : createBytes))
        throw new Error('Creating files is not available in this editor.')
      const key = normalizeDocumentPath(path)
      const undone = creations.find(
        entry => !entry.exists() && normalizeDocumentPath(entry.path()) === key
      )
      if (undone) {
        // The new file replaces the undone one, whose buffer would count as an open file.
        // Files made in the same step can no longer be redone with it, so theirs go too.
        const [step] = undone.transactionEntries('redo')
        const replaced = creations.filter(entry => entry === undone || step?.members.has(entry))
        const paths = new Set(replaced.map(entry => normalizeDocumentPath(entry.path())))
        creations = creations.filter(entry => !replaced.includes(entry))
        creationsChanged()
        const stale = linked.filter(({ handle }) =>
          handle.resource.sourcePaths?.some(source => paths.has(normalizeDocumentPath(source)))
        )
        linked = linked.filter(entry => !stale.includes(entry))
        publish(members())
        for (const { handle } of stale) handle.release()
      }
      if (typeof content === 'string') await createText!(path, content)
      else await createBytes!(path, content)
    }

    /** Write new files at once as one undo step, which removes them again. */
    async function createAll(
      files: readonly { path: string; content: CreatedContent }[],
      label?: string
    ) {
      const transaction = transactions.create()
      if (label) transaction.label = label
      for (const { path, content: given } of files) {
        // Undo compares the file with the text of its step, so that is what gets formatted.
        const content = typeof given === 'string' ? await formatText(path, given) : given
        await write(path, content)
        // Kept even when a later file is refused, so undo removes what was written.
        creations.push(creation(path, content, transaction))
        creationsChanged()
      }
    }
    const create = (path: string, content: CreatedContent, label?: string) =>
      createAll([{ path, content }], label)

    function hold<T extends Member>(
      path: string,
      kind: T['kind'],
      take: () => EditorResourceHandle<T>
    ): T {
      const key = normalizeDocumentPath(path)
      const known = linked.find(
        ({ path, handle: { resource } }) =>
          resource.kind === kind &&
          (resource.sourcePaths ?? [path]).some(source => normalizeDocumentPath(source) === key)
      )
      if (known) return known.handle.resource as T
      const handle = take()
      linked.push({ path, handle })
      publish(members())
      return handle.resource
    }

    /** The document of a linked file, kept until the tab closes. Saving creates a missing one. */
    function open(path: string): Document {
      return hold<Document>(path, 'document', () =>
        sourceResource(path, { readsJson: readsJson && isJsonDocumentPath(path) })
      )
    }

    /** The texture or structure of a linked file, kept until the tab closes. */
    function link<T extends Member & { kind: 'binary' }>(
      path: string,
      take: (path: string, resources: EditorResourceRegistry) => EditorResourceHandle<T>
    ): T {
      return hold<T>(path, 'binary', () => take(path, context.resources))
    }

    /**
     * Change several text files as one undo step; none changes when one
     * cannot. Returns the step, or null when nothing differed.
     */
    async function edit(
      edits: readonly LinkedTextEdit[],
      label?: string
    ): Promise<ResourceTransaction | null> {
      const readonly = edits.find(({ path }) => isReadonlyResourcePath(path))
      if (readonly) throw new Error(`${readonly.path} is read only.`)
      const targets = edits.map(entry => ({ entry, resource: open(entry.path) }))
      await Promise.all(targets.map(({ resource }) => resource.flush?.()))
      const changes: Array<{
        resource: Document
        source: string | Changes
        before?: string
        revision?: number
      }> = []
      for (const { entry, resource } of targets) {
        const snapshot = resource.snapshot()
        const { dirty, sourceConflict, editError, missing } = snapshot
        if (resource.observedDisk() === null && !dirty)
          throw new Error(
            missingFileError(resource, missing) ?? editError ?? `${entry.path} could not be read.`
          )
        if (sourceConflict)
          throw new Error(
            `${entry.path} also changed on disk. Resolve the conflict before editing it.`
          )
        if ('edit' in entry) {
          const next = entry.edit(resource.document)
          if (next && next.length)
            changes.push({ resource, revision: snapshot.revision, source: next })
        } else {
          const { source } = snapshot
          const next = entry.update(source)
          if (next !== source) changes.push({ resource, before: source, source: next })
        }
      }
      if (!changes.length) return null
      const transaction = changes[0]!.resource.createTransaction()
      if (label) transaction.label = label
      if (!(await commitDocumentTransaction(changes, transaction)))
        throw new Error('The files changed during this edit; nothing was changed.')
      return transaction
    }

    /** Move the newest step; a structure steps its own session along with its history. */
    async function step(direction: HistoryDirection): Promise<ResourceTransaction | null> {
      await collection.flush()
      const transaction = history.peek(direction)
      if (!transaction) return null
      const created = creations.filter(entry => transaction.members.has(entry))
      for (const entry of created) await entry.check(direction)
      try {
        return (await moveTransaction(transaction, direction)) ? transaction : null
      } catch (cause) {
        // One file couldn't be moved, so the others go back to where the step was before.
        const inverse = direction === 'undo' ? 'redo' : 'undo'
        for (const entry of created)
          if (entry.canStageTransaction(transaction, inverse)) {
            entry.stageTransaction(transaction, inverse)
            await entry.publishSource().catch(() => undefined)
          }
        throw cause instanceof AggregateError && cause.errors.length === 1 ? cause.errors[0] : cause
      }
    }

    return {
      ...collection,
      history,
      create,
      createAll,
      createdFile,
      formatText,
      remapPath: (from: string, to: string) => {
        for (const entry of createdFiles) entry.remap(from, to)
      },
      open,
      link,
      edit,
      moveTransaction,
      /** The linked documents, without textures and structures. */
      opened: heldWhileHidden(() =>
        read().filter((member): member is Document => member.kind === 'document')
      ),
      /** Changes with every edit, undo, save and revert of a linked file. */
      linkedRevision: heldWhileHidden(() =>
        read().reduce((total, member) => total + member.revision.value, 0)
      ),
      get heldPaths() {
        return [...new Set(members().flatMap(member => member.sourcePaths ?? []))]
      },
      // The tab's own file represents it; opening a linked file must not end up here.
      sourcePaths: [] as readonly string[],
      step,
      undo: async () => !!(await step('undo')),
      redo: async () => !!(await step('redo')),
      // Linked files without edits keep their contents and undo steps.
      async revert() {
        await collection.flush()
        let reverted = false
        for (const member of members())
          if (hasUnsavedResourceChangesNow(member) && (await member.revert())) reverted = true
        return reverted
      }
    }
  })
}

/** Undo or redo one step, through its resource when it has only one. */
function moveTransaction(
  transaction: ResourceTransaction,
  direction: HistoryDirection
): Promise<boolean> {
  const [only, ...others] = transaction.members as Set<
    TransactionResource & Partial<Record<HistoryDirection, () => Promise<boolean>>>
  >
  return !others.length && only?.[direction]
    ? only[direction]()
    : transaction.owner.move(transaction, direction)
}

export type LinkedFiles = ReturnType<typeof acquireLinkedFiles>['resource']

/** The linked files of a session that acquired them. */
export function linkedFilesOf(session: Pick<EditorSession, 'resources'>): LinkedFiles | null {
  return (
    (session.resources.find(resource => resource.identity.startsWith(LINKED_FILES)) as
      | LinkedFiles
      | undefined) ?? null
  )
}
