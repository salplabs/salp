import {
  addInverse,
  invertChanges,
  singleSelection,
  type Changes,
  type DocumentEdit,
  EditorDocument,
  type History,
  type LineEnding,
  type Selection,
  type Text
} from '@salplabs/pegea/document'
import type { ResourceTransaction } from '@salplabs/ide-core/workspace'
import type { HistorySelections, RedoItem, ReversibleHistory, UndoItem } from './history'
import { HistoryEntries } from './historyEntries'
import { SourceText } from './sourceText'

/** Typing pauses longer than this start a new undo step. */
const GROUP_MS = 500

/** An automatic edit that must survive undo and redo of independent transactions. */
export interface RetainedEdit {
  readonly key: string
  independent(transaction: ResourceTransaction, current: Text, other: () => Text): boolean
  restore(current: EditorDocument, target: EditorDocument): Changes
}

function applySteps(entry: Entry, text: Text): Text {
  for (let i = entry.steps.length - 1; i >= 0; i--) text = text.edit(entry.steps[i]!)
  return text
}

/** Compare the two sides before appending the automatic edit's inverse. */
function retain(entry: Entry | undefined, edit: RetainedEdit, text: Text): void {
  if (!entry?.transaction || entry.retained?.has(edit.key)) return
  if (edit.independent(entry.transaction, text, () => applySteps(entry, text)))
    (entry.retained ??= new Map()).set(edit.key, edit)
}

/** The one changed range. Text shares unchanged subtrees even after several edits. */
function difference(before: Text, after: Text): Changes {
  const { from, to, end } = new SourceText(after, '\n').changeSince(new SourceText(before, '\n'))!
  return from === to && from === end ? [] : [{ from, to, insert: after.cut(from, end) }]
}

type Entry = HistorySelections & {
  retained?: Map<string, RetainedEdit>
  /**
   * Changes that lead to the other side of this entry, the last one first. Undoing or redoing
   * replaces them with those that lead back.
   */
  steps: Changes[]
  /** The line ending on the other side. */
  ending: LineEnding
  transaction?: ResourceTransaction
}

interface RecordOptions extends HistorySelections {
  /** Edits of the same group extend the last entry. */
  readonly group?: DocumentEdit['group']
  readonly transaction?: ResourceTransaction
}

/** What the history needs to know of the resource that owns it. */
interface DocumentHistoryHost {
  readonly document: EditorDocument
  source(): SourceText
  createTransaction(): ResourceTransaction
  /** Moves over entries that other files take part in, which has to wait for them. */
  moveTransaction(direction: 'undo' | 'redo'): void
  /** Changes the text of the document in one or more steps that count as one. */
  write(ending: LineEnding, apply: () => void): void
  /** Runs after an editor undid or redid something by itself. */
  moved(selection: unknown): void
}

interface HistoryMove {
  /** The selection that was saved with the entry. */
  readonly selection: unknown
  /** Where the last change ends, for entries from editors without a selection. */
  readonly landing: number
}

/**
 * Undoes the edits of a text file. Editors record theirs while they happen, and everything else
 * goes through the resource. Entries hold only what changed, whatever the size of the file.
 */
export class DocumentHistory
  extends HistoryEntries<Entry>
  implements Omit<ReversibleHistory<string>, 'push' | 'mergeLast' | 'undo' | 'redo'>, History
{
  private group: DocumentEdit['group']
  private groupTime = 0

  constructor(
    private readonly host: DocumentHistoryHost,
    private readonly options: {
      limit?: number
      changed?(revision: number): void
      track?(): void
      trackMoves?(): void
    } = {}
  ) {
    super(options)
  }

  protected notifyChanged(revision: number): void {
    this.options.changed?.(revision)
  }

  /** Records what an editor is about to do. */
  record(document: EditorDocument, { changes, selection, group }: DocumentEdit): void {
    const now = performance.now()
    // A symbol stands for one gesture, which can take longer.
    if (typeof group !== 'symbol' && now - this.groupTime > GROUP_MS) this.close()
    this.add(document.text, changes, { group, selectionBefore: selection })
    this.groupTime = now
  }

  /** Adds an entry, or extends the last one. Runs before the text changes. */
  add(text: Text, changes: Changes, options: RecordOptions): void {
    const { group } = options
    const inverse = invertChanges(text, changes)
    const merged = group !== undefined && group === this.group ? this.mergeableEntry() : undefined
    if (merged) {
      addInverse(merged.steps, inverse)
      merged.selectionBefore ??= options.selectionBefore
      if (options.selectionAfter !== undefined) merged.selectionAfter = options.selectionAfter
      this.changed()
      return
    }
    this.group = group
    const transaction = options.transaction ?? this.host.createTransaction()
    this.recordEntry({
      steps: [inverse],
      ending: this.host.source().ending,
      transaction,
      selectionBefore: options.selectionBefore,
      selectionAfter: options.selectionAfter
    })
  }

  /**
   * Takes in changes without an entry of their own: the entries around them first go back to the
   * text that they know. Runs before the text changes.
   */
  absorb(text: Text, changes: Changes, edit?: RetainedEdit): void {
    const inverse = invertChanges(text, changes)
    const last = this.entries[this.cursor - 1]
    const next = this.entries[this.cursor]
    if (edit) {
      retain(last, edit, text)
      retain(next, edit, text)
    }
    if (last) addInverse(last.steps, inverse)
    next?.steps.push(inverse)
    this.close()
    this.changed()
  }

  /** Ends the entry that typing was extending. */
  close(): void {
    this.group = undefined
  }

  undo(_document: EditorDocument, selection: Selection): Selection | null {
    return this.moveWithSelection('undo', selection)
  }

  redo(_document: EditorDocument, selection: Selection): Selection | null {
    return this.moveWithSelection('redo', selection)
  }

  /** Editors need no frame without the result, so entries of a single file move right away. */
  private moveWithSelection(direction: 'undo' | 'redo', selection: Selection): Selection | null {
    const entry = this.entries[direction === 'undo' ? this.cursor - 1 : this.cursor]
    if (!entry || !this.host.document.canEdit()) return null
    const { transaction } = entry
    if (transaction && (transaction.members.size > 1 || transaction.restore.size)) {
      this.host.moveTransaction(direction)
      return null
    }
    if (direction === 'undo') entry.selectionAfter ??= selection
    const { selection: saved, landing } = this.move(direction)!
    this.host.moved(saved)
    return (saved as Selection | undefined) ?? singleSelection(landing)
  }

  /** Resolve the destination before publishing it so readers never see the intermediate text. */
  private destination(entry: Entry, adjacent?: Entry): Text {
    const { document } = this.host
    const text = applySteps(entry, document.text)
    if (!entry.retained) return text
    const target = new EditorDocument(text, document.language)
    for (const edit of entry.retained.values()) {
      target.edit({ changes: edit.restore(document, target), history: false })
      retain(adjacent, edit, text)
    }
    // The following step still expects the original destination.
    if (adjacent && target.text !== text) adjacent.steps.push(difference(target.text, text))
    return target.text
  }

  /** Changes the text to the other side of the next entry, if there is one. */
  move(direction: 'undo' | 'redo'): HistoryMove | null {
    const isUndo = direction === 'undo'
    const entry = this.entries[isUndo ? this.cursor - 1 : this.cursor]
    if (!entry) return null
    const { document } = this.host
    if (entry.retained) {
      const adjacent = this.entries[isUndo ? this.cursor - 2 : this.cursor + 1]
      entry.steps = [difference(document.text, this.destination(entry, adjacent))]
      entry.retained = undefined
    }
    const { steps, ending } = entry
    let landing = 0
    entry.steps = []
    entry.ending = this.host.source().ending
    this.cursor += isUndo ? -1 : 1
    this.close()
    this.changed()
    this.host.write(ending, () => {
      for (let step = steps.length - 1; step >= 0; step--) {
        const changes = steps[step]!
        entry.steps.push(invertChanges(document.text, changes))
        document.apply(changes)
        const [change] = changes
        if (change) landing = change.from + change.insert.length
      }
    })
    return { selection: isUndo ? entry.selectionBefore : entry.selectionAfter, landing }
  }

  peekUndo(): UndoItem<string> | undefined {
    return this.peek('undo') as UndoItem<string> | undefined
  }

  peekRedo(): RedoItem<string> | undefined {
    return this.peek('redo') as RedoItem<string> | undefined
  }

  private peek(direction: 'undo' | 'redo'): UndoItem<string> | RedoItem<string> | undefined {
    const entry = this.entries[direction === 'undo' ? this.cursor - 1 : this.cursor]
    if (!entry) return undefined
    const source = this.host.source()
    const other = () => new SourceText(this.destination(entry), entry.ending).toString()
    const { transaction, selectionBefore, selectionAfter } = entry
    // Most callers only ask for the transaction, so the text waits until it is needed.
    return {
      get before() {
        return direction === 'undo' ? other() : source.toString()
      },
      get after() {
        return direction === 'undo' ? source.toString() : other()
      },
      transaction,
      selectionBefore,
      selectionAfter,
      direction
    }
  }

  override markClean(): void {
    this.close()
    super.markClean()
  }
}
