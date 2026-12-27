import { HistoryEntries } from './historyEntries'
import type {
  HistorySelections,
  HistoryTransition,
  ReversibleHistory,
  UndoItem,
  RedoItem
} from './history'
import { diffStrings, applyStringPatch, type StringPatch } from './stringPatch'

type HistoryPatch = StringPatch & HistorySelections

/**
 * Document history that stores inverse patches instead of full before/after
 * copies. Peek and undo reconstruct adjacent states from the current text.
 */
export class CompactStringHistory
  extends HistoryEntries<HistoryPatch>
  implements ReversibleHistory<string>
{
  /** Document text at `this.cursor`, kept up-to-date in O(1) patch steps. */
  private currentText = ''

  constructor(
    private readonly options: {
      limit?: number
      changed?(revision: number): void
      track?(): void
    } = {}
  ) {
    super(options)
  }

  protected notifyChanged(revision: number): void {
    this.options.changed?.(revision)
  }

  peekUndo(): UndoItem<string> | undefined {
    if (this.cursor <= 0) return undefined
    const patch = this.entries[this.cursor - 1]
    const after = this.currentText
    const before = patch ? applyStringPatch(after, patch, 'reverse') : after
    return {
      before,
      after,
      label: patch?.label,
      transaction: patch?.transaction,
      selectionBefore: patch?.selectionBefore,
      selectionAfter: patch?.selectionAfter,
      direction: 'undo'
    }
  }

  peekRedo(): RedoItem<string> | undefined {
    if (this.cursor >= this.entries.length) return undefined
    const patch = this.entries[this.cursor]
    const before = this.currentText
    const after = patch ? applyStringPatch(before, patch, 'forward') : before
    return {
      before,
      after,
      label: patch?.label,
      transaction: patch?.transaction,
      selectionBefore: patch?.selectionBefore,
      selectionAfter: patch?.selectionAfter,
      direction: 'redo'
    }
  }

  push(transition: HistoryTransition<string>): boolean {
    return this.pushPatch(
      {
        ...diffStrings(transition.before, transition.after),
        transaction: transition.transaction,
        selectionBefore: transition.selectionBefore,
        selectionAfter: transition.selectionAfter
      },
      transition.before,
      transition.label,
      transition.after
    )
  }

  /** Record a known patch without re-diffing full documents. */
  pushEdit(before: string, patch: HistoryPatch): boolean {
    return this.pushPatch(patch, before, patch.label)
  }

  mergeLast(transition: HistoryTransition<string>): boolean {
    const current = this.mergeableEntry()
    if (!current) return false
    if (this.currentText !== transition.before || transition.before === transition.after)
      return false
    return this.mergePatch(
      current,
      diffStrings(transition.before, transition.after),
      transition.label,
      () => transition.after,
      transition
    )
  }

  /**
   * Replace the current text without a step of its own: undo and redo still
   * reach the texts around it. False when the history holds another text.
   */
  amend(before: string, after: string): boolean {
    if (this.currentText !== before || !this.dirty) return false
    const undone = this.peekUndo()?.before
    const redone = this.peekRedo()?.after
    if (undone !== undefined)
      Object.assign(this.entries[this.cursor - 1]!, diffStrings(undone, after))
    if (redone !== undefined) Object.assign(this.entries[this.cursor]!, diffStrings(after, redone))
    this.currentText = after
    this.changed()
    return true
  }

  /** Merge a known patch onto the last entry when it continues the same edit. */
  mergeLastEdit(before: string, patch: HistoryPatch): boolean {
    const current = this.mergeableEntry()
    if (!current || this.currentText !== before || (!patch.deleted && !patch.inserted)) return false
    return this.mergePatch(
      current,
      patch,
      patch.label,
      () => applyStringPatch(before, patch, 'forward'),
      patch
    )
  }

  private mergePatch(
    current: HistoryPatch,
    next: StringPatch,
    label: string | undefined,
    after: () => string,
    selections: HistorySelections
  ): boolean {
    // A merged group restores the selection from before its first edit and
    // after its latest one.
    current.selectionBefore ??= selections.selectionBefore
    if (selections.selectionAfter !== undefined) current.selectionAfter = selections.selectionAfter
    const nextAfter = after()
    if (!this.tryMergePatch(current, next)) {
      // Same contract as History.mergeLast: any continuous input burst can
      // extend the last entry when the tip matches, even if the edits are not
      // simple adjacent inserts/deletes (e.g. `{` → `{"value":2}`).
      const groupBefore = applyStringPatch(this.currentText, current, 'reverse')
      const combined = diffStrings(groupBefore, nextAfter)
      current.from = combined.from
      current.deleted = combined.deleted
      current.inserted = combined.inserted
    }
    this.currentText = nextAfter
    current.label = label
    this.changed()
    return true
  }

  private tryMergePatch(current: StringPatch, next: StringPatch): boolean {
    // Adjacent pure inserts (typing).
    if (
      next.deleted === '' &&
      current.deleted === '' &&
      next.from === current.from + current.inserted.length
    ) {
      current.inserted += next.inserted
      return true
    }
    // Adjacent pure deletions (backspace toward lower offsets).
    if (
      next.inserted === '' &&
      current.inserted === '' &&
      next.from + next.deleted.length === current.from
    ) {
      current.from = next.from
      current.deleted = next.deleted + current.deleted
      return true
    }
    // Forward delete / delete key continuing at the same point.
    if (next.inserted === '' && current.inserted === '' && next.from === current.from) {
      current.deleted += next.deleted
      return true
    }
    return false
  }

  private pushPatch(
    patch: HistoryPatch,
    before: string,
    label?: string,
    knownAfter?: string
  ): boolean {
    if (!patch.deleted && !patch.inserted) return false
    if (this.cursor !== 0 && this.currentText !== before) {
      // Diverged from reconstructed tip — re-anchor so patches stay consistent.
      this.entries = []
      this.cursor = 0
      this.dropRedoCheckpoint()
    }
    // Update the tip before record() notifies, so listeners read the new text.
    this.currentText = knownAfter ?? applyStringPatch(before, patch, 'forward')
    return this.record({
      from: patch.from,
      deleted: patch.deleted,
      inserted: patch.inserted,
      label,
      transaction: patch.transaction,
      selectionBefore: patch.selectionBefore,
      selectionAfter: patch.selectionAfter
    })
  }

  undo(): RedoItem<string> | undefined {
    const item = this.peekUndo()
    if (!item) return undefined
    this.cursor--
    this.currentText = item.before
    this.changed()
    return { ...item, direction: 'redo' }
  }

  redo(): UndoItem<string> | undefined {
    const item = this.peekRedo()
    if (!item) return undefined
    this.cursor++
    this.currentText = item.after
    this.changed()
    return { ...item, direction: 'undo' }
  }

  override reset(): void {
    this.currentText = ''
    super.reset()
  }
}
