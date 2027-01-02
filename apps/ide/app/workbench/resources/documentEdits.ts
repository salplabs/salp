import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import { singleSelection, type Changes } from '@salplabs/pegea/document'
import { ResourceTransactions, type ResourceTransaction } from '@salplabs/ide-core/workspace'
import type { DocumentHistory } from '~/workbench/editor/documentHistory'
import type { DocumentText } from './documentText'
import type { DocumentCommitOptions, DocumentResource } from './editorResourceTypes'
import type { FileSync } from './fileSync'
import type { ResourceLifecycle } from './resourceLifecycle'
import type { TypingPause } from './typingPause'

type Direction = 'undo' | 'redo'

function orderedChanges(changes: Changes): Changes {
  for (let i = 1; i < changes.length; i++) {
    const prev = changes[i - 1]!
    const next = changes[i]!
    if (prev.from > next.from || (prev.from === next.from && prev.to > next.to))
      return [...changes].sort((a, b) => a.from - b.from || a.to - b.to)
  }
  return changes
}

/**
 * The edits of a text file that don't come from a text editor, and undo and redo. They wait for
 * each other. Edits of several files at once are staged, which means that all of them are checked
 * first and then change their text in the same turn.
 */
export function createDocumentEdits(options: {
  text: DocumentText
  history: DocumentHistory
  lifecycle: ResourceLifecycle
  file: Pick<FileSync<string>, 'cancelReloads' | 'needsOverlay'>
  typing: TypingPause
  /** The resource that takes part in shared undo steps. */
  resource(): DocumentResource
  isReadonly(): boolean
  /** Whether a text would break the file. */
  isBroken(source: string): boolean
  publishOverlay(source: DraftSource, dirty: boolean): Promise<void>
  /** Shows the current text with this error. */
  show(error: string | null): void
}) {
  const { text, history, lifecycle, file, typing } = options
  const { enqueue } = lifecycle
  let transactionOwner = new ResourceTransactions()
  /** Changes when something newer replaces the edits that are still being prepared. */
  let intent = 0
  /** Where undo or redo put the selection, until the text changes again. */
  let restored: { revision: number; selection?: unknown; byEditor?: boolean } | null = null

  function supersede(): void {
    intent++
    file.cancelReloads()
  }

  function join(transaction: ResourceTransaction): ResourceTransaction {
    transaction.members.add(options.resource())
    return transaction
  }

  function write(next: string | Changes, commitOptions: DocumentCommitOptions): void {
    const {
      addHistory = true,
      amend,
      deferParse,
      historyGroup,
      selections,
      transaction
    } = commitOptions
    if (historyGroup === undefined) history.close()
    const record = (changes: Changes) => {
      const { text: before } = text.document
      if (!addHistory || (amend && history.dirty && history.position > 0))
        history.absorb(before, changes, commitOptions.retain)
      else
        history.add(before, changes, {
          ...selections,
          group: historyGroup,
          transaction: transaction && join(transaction)
        })
    }
    if (typeof next === 'string') text.replace(next, record)
    else {
      record(next)
      text.write(text.source.ending, () => text.document.apply(next))
    }
    if (!addHistory) history.close()
    if (deferParse) typing.parseLater()
    else text.parsed.refresh(typeof next === 'string' ? undefined : next)
    options.show(text.parsed.error)
  }

  async function commitNow(
    input: string | Changes,
    commitOptions: DocumentCommitOptions = {}
  ): Promise<boolean> {
    if (lifecycle.isDisposed() || options.isReadonly()) return false
    const { deferParse, allowInvalid, isCurrent } = commitOptions
    if (!deferParse && typing.waiting) await typing.flush()
    if (lifecycle.isDisposed()) return false
    const next = typeof input === 'string' ? input : orderedChanges(input)
    if (typeof next === 'string' && !deferParse && !allowInvalid && options.isBroken(next)) {
      options.show('This file is not valid JSON.')
      return false
    }
    if (lifecycle.isDisposed() || options.isReadonly() || isCurrent?.() === false) return false
    write(next, commitOptions)
    await options.publishOverlay(text.source, file.needsOverlay())
    return true
  }

  function commit(source: string, commitOptions: DocumentCommitOptions = {}): Promise<boolean> {
    if (lifecycle.canAdmit()) supersede()
    return enqueue(() => commitNow(source, commitOptions), false, true)
  }

  const edit: DocumentResource['edit'] = (collect, commitOptions = {}) => {
    if (lifecycle.canAdmit()) file.cancelReloads()
    const started = intent
    const isWanted = () =>
      !lifecycle.isDisposed() && intent === started && commitOptions.isCurrent?.() !== false
    return enqueue(
      async () => {
        if (!isWanted()) return false
        if (typing.waiting) await typing.flush()
        if (!isWanted()) return false
        const { revision } = text
        const isCurrent = () => isWanted() && text.revision === revision
        const changes = await lifecycle.prepare(() =>
          collect(text.document, () => text.parsed.forEdit())
        )
        if (changes === null || !isCurrent()) return false
        if (typeof changes === 'string' ? changes === text.source.toString() : !changes.length)
          return true
        return commitNow(changes, { ...commitOptions, isCurrent })
      },
      false,
      true
    )
  }

  const nextTransaction = (direction: Direction) =>
    (direction === 'undo' ? history.peekUndo() : history.peekRedo())?.transaction

  function move(
    direction: Direction,
    moveOptions?: Pick<DocumentCommitOptions, 'isCurrent'>
  ): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    supersede()
    const owner = nextTransaction(direction)?.owner ?? transactionOwner
    return owner.moveResource(options.resource(), direction, moveOptions?.isCurrent)
  }

  const canStageSource = (expectedRevision: number) =>
    !options.isReadonly() &&
    !lifecycle.isDisposed() &&
    (lifecycle.isOpen() || lifecycle.reserved) &&
    (!lifecycle.pendingMutation || lifecycle.reserved) &&
    !typing.waiting &&
    text.revision === expectedRevision

  const canStageTransaction = (transaction: ResourceTransaction, direction: Direction) =>
    nextTransaction(direction) === transaction && canStageSource(text.revision)

  return {
    /** Newer than every edit that is still being prepared, and than every reload. */
    supersede,
    /** A reload was requested, which cancels the older ones itself. */
    reloading: () => void intent++,
    write,
    createTransaction: () => join(transactionOwner.create()),
    move,
    /** An editor moved over a step by itself. */
    movedByEditor(selection: unknown) {
      restored = { revision: text.revision, selection, byEditor: true }
    },
    /** What the document resource offers of this. */
    members: {
      commit,
      edit,
      undo: (moveOptions?: Pick<DocumentCommitOptions, 'isCurrent'>) => move('undo', moveOptions),
      redo: (moveOptions?: Pick<DocumentCommitOptions, 'isCurrent'>) => move('redo', moveOptions),
      historyRestore: () =>
        restored?.revision === text.revision
          ? { selection: restored.selection, byEditor: restored.byEditor }
          : undefined,
      createTransaction: (scope?: object) => transactionOwner.create(scope),
      setTransactionOwner(owner: ResourceTransactions) {
        transactionOwner = owner
      },
      transactionEntries: (direction: Direction) => history.transactionEntries(direction),
      separateTransaction: transaction => history.separateTransaction(transaction),
      dropTransaction: transaction => history.dropTransaction(transaction),
      reserveTransaction: () => lifecycle.reserve(typing.flush),
      canStageTransaction,
      stageTransaction(transaction: ResourceTransaction, direction: Direction): void {
        const moved = canStageTransaction(transaction, direction) ? history.move(direction) : null
        if (!moved) throw new Error('Resource transaction staging invariant failed.')
        file.cancelReloads()
        restored = {
          revision: text.revision,
          selection: moved.selection ?? singleSelection(moved.landing)
        }
        typing.parseLater()
        options.show(null)
      },
      canStageSource,
      stageSource(
        next: string | Changes,
        expectedRevision: number,
        transaction?: ResourceTransaction
      ): boolean {
        if (!canStageSource(expectedRevision)) return false
        file.cancelReloads()
        write(next, { transaction, deferParse: true })
        return true
      },
      /** Tells the project about a staged edit. */
      publishSource(): Promise<void> {
        const { revision, source } = text
        return enqueue(
          async () => {
            if (revision === text.revision)
              await options.publishOverlay(source, file.needsOverlay())
          },
          undefined,
          false,
          lifecycle.reserved
        ).then(typing.flush, async cause => {
          await typing.flush()
          throw cause
        })
      }
    } satisfies Partial<DocumentResource>
  }
}
