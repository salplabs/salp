import {
  separateStep,
  type ResourceTransaction,
  type TransactionResource
} from '@salplabs/ide-core/workspace'

/** Cursor and save checkpoint for a bounded list of reversible edits. */
export abstract class HistoryEntries<Entry extends { transaction?: ResourceTransaction }> {
  protected entries: Entry[] = []
  protected cursor = 0
  /** The file whose edits these are, which takes part in shared steps. */
  member?: TransactionResource
  private cleanPointer = 0
  /** The newest entry when the last save started. Later edits don't extend it. */
  private saved: Entry | undefined
  private readonly limit: number
  private version = 0
  readonly revision: { readonly value: number }

  private readonly trackMoves: (() => void) | undefined

  constructor(options: { limit?: number; track?(): void; trackMoves?(): void } = {}) {
    this.trackMoves = options.trackMoves ?? options.track
    this.limit = Math.max(1, Math.floor(options.limit ?? 100))
    const version = () => {
      options.track?.()
      return this.version
    }
    this.revision = {
      get value() {
        return version()
      }
    }
  }

  protected abstract notifyChanged(revision: number): void

  protected changed(): void {
    this.notifyChanged(++this.version)
  }

  transactionEntries(direction: 'undo' | 'redo'): ResourceTransaction[] {
    void this.revision.value
    const entries =
      direction === 'undo' ? this.entries.slice(0, this.cursor) : this.entries.slice(this.cursor)
    return entries.flatMap(entry => (entry.transaction ? [entry.transaction] : []))
  }

  get canUndo(): boolean {
    this.trackMoves?.()
    return (this.moves & 1) !== 0
  }

  get canRedo(): boolean {
    this.trackMoves?.()
    return (this.moves & 2) !== 0
  }

  /** Where the history can go: 1 for back, 2 for forward. It hardly ever changes while typing. */
  get moves(): number {
    return Number(this.cursor > 0) | (this.cursor < this.entries.length ? 2 : 0)
  }

  get dirty(): boolean {
    // A discarded checkpoint stays dirty until the next save.
    return this.position !== this.cleanPointer
  }

  get position(): number {
    void this.revision.value
    return this.cursor
  }

  get dirtyPointer(): number {
    void this.revision.value
    return this.cleanPointer
  }

  get undoSize(): number {
    return this.position
  }

  get redoSize(): number {
    const cursor = this.position
    return this.entries.length - cursor
  }

  protected mergeableEntry(): Entry | undefined {
    const last = this.entries[this.cursor - 1]
    if (
      this.cursor === this.entries.length &&
      this.cleanPointer !== this.cursor &&
      last !== this.saved
    )
      return last
  }

  protected recordEntry(entry: Entry): boolean {
    if (this.cursor < this.entries.length) {
      this.dropRedo(this.cursor)
    }
    this.entries.push(entry)
    this.cursor = this.entries.length
    this.trim()
    this.cursor = this.entries.length
    this.changed()
    return true
  }

  /** Every entry leaves through here, because other files can share its step. */
  private remove(from: number, count = this.entries.length): void {
    const undone = this.cursor - from
    this.entries.splice(from, count).forEach(({ transaction }, index) => {
      if (transaction && this.member)
        transaction.owner.leave(transaction, this.member, index < undone ? 'undo' : 'redo')
    })
  }

  private dropRedo(from: number): void {
    this.remove(from)
    if (this.cleanPointer > from) this.cleanPointer = -1
  }

  separateTransaction(transaction: ResourceTransaction): void {
    const entry = this.entries.find(entry => entry.transaction === transaction)
    if (!entry || !this.member) return
    entry.transaction = separateStep(transaction, this.member)
    this.changed()
  }

  dropTransaction(transaction: ResourceTransaction): void {
    const from = this.entries.findIndex(entry => entry.transaction === transaction)
    if (from < this.cursor) return
    this.dropRedo(from)
    this.changed()
  }

  /**
   * Combine `count` consecutive entries from `start` into one entry spanning
   * them, or return null when this storage cannot. Trimming uses it to keep
   * the saved checkpoint reachable instead of dropping it.
   */
  protected foldEntries(_start: number, _count: number): Entry | null {
    return null
  }

  protected excessEntries(): number {
    return this.entries.length > this.limit ? this.entries.length - this.limit : 0
  }

  /**
   * Remove the oldest entries over the limit. When that would drop the saved
   * checkpoint, the entries before it go and the ones after it fold into a
   * single step, so undo can still reach the saved state.
   */
  private trim(): void {
    const count = this.excessEntries()
    if (count <= 0) return
    const saved = this.cleanPointer
    const foldCount = count - saved + 1
    if (saved >= 0 && saved < count && saved + foldCount <= this.cursor) {
      const folded = this.foldEntries(saved, foldCount)
      if (folded) {
        this.entries.splice(saved, foldCount, folded)
        this.remove(0, saved)
        this.cursor -= count
        this.cleanPointer = 0
        return
      }
    }
    this.discardOldest(count)
  }

  /** Remove steps that cannot be replayed, even as a folded entry. */
  protected discardOldest(count: number): void {
    this.remove(0, count)
    this.cursor = Math.max(0, this.cursor - count)
    // A checkpoint that fell off stays unreachable (dirty) until the next save.
    if (this.cleanPointer >= 0) this.cleanPointer = Math.max(-1, this.cleanPointer - count)
  }

  reset(): void {
    this.remove(0)
    this.cursor = 0
    this.markClean()
  }

  markClean(): void {
    this.cleanPointer = this.cursor
    this.changed()
  }

  /**
   * Call this when a save starts, and the result once it is done. Undo back to what was saved is
   * then clean, even if there were edits during the save.
   */
  startSave(): () => void {
    const last = (this.saved = this.entries[this.cursor - 1])
    return () => {
      // Too many later edits can have removed the entry.
      this.cleanPointer = last ? this.entries.indexOf(last) + 1 || -1 : 0
      this.saved = undefined
      this.changed()
    }
  }
}
