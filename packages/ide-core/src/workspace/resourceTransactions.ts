// Numeric chronology spans standalone resources; it retains no resource or workspace state.
let transactionOrder = 0

export type HistoryDirection = 'undo' | 'redo'

/** Identity shared by canonical history entries; it never stores source snapshots. */
export type ResourceTransaction = {
  readonly owner: ResourceTransactions
  readonly order: number
  label?: string
  readonly scope?: object
  readonly members: Set<TransactionResource>
  /** Members whose whole text the app wrote out again, so its layout is not the author's. */
  readonly rewrites: Set<TransactionResource>
  /** Synchronize a projection after all members move and before observers run. */
  onStage?: (direction: HistoryDirection) => void
  readonly restore: Set<(direction: HistoryDirection) => void | Promise<void>>
}

export interface TransactionResource {
  transactionEntries(direction: HistoryDirection): readonly ResourceTransaction[]
  canStageTransaction(transaction: ResourceTransaction, direction: HistoryDirection): boolean
  stageTransaction(transaction: ResourceTransaction, direction: HistoryDirection): void
  /** Keeps its part of the step as a step of its own, because it can't follow the other files. */
  separateTransaction(transaction: ResourceTransaction): void
  /** Forgets a step that it could redo, because another file of it has a newer edit instead. */
  dropTransaction(transaction: ResourceTransaction): void
  publishSource(): Promise<void>
  /** Reserves the existing mutation queue before later edits can be admitted. */
  reserveTransaction(): { ready: Promise<void>; release(): void }
}

/** What a file has of a shared step, as a step of its own. The other files go on without it. */
export function separateStep(
  step: ResourceTransaction,
  file: TransactionResource
): ResourceTransaction {
  const { owner, order, label, scope, members, rewrites } = step
  members.delete(file)
  return {
    owner,
    order,
    label,
    scope,
    members: new Set([file]),
    rewrites: new Set(rewrites.has(file) ? [file] : []),
    restore: new Set()
  }
}

type TransactionEvents = {
  /** A file no longer needs the others of a step. */
  left?(): void
  /** Undo or redo in one file left out these, which have newer edits. */
  leftOut?(files: readonly TransactionResource[], direction: HistoryDirection): void
}

/** One activation serializes transactions; resource histories own every transition and cursor. */
export class ResourceTransactions {
  private active = true
  private pending: Promise<unknown> | null = null

  constructor(private readonly events: TransactionEvents = {}) {}

  /**
   * A file no longer has this step. The others can still undo their part, but after a new edit in
   * one of them, redo would bring back only some of the files.
   */
  leave(transaction: ResourceTransaction, file: TransactionResource, direction: HistoryDirection) {
    const { members } = transaction
    members.delete(file)
    if (!members.size) return
    if (direction === 'redo') {
      const others = [...members]
      // Each of them leaves, too, and must not tell the rest again.
      members.clear()
      for (const other of others) other.dropTransaction(transaction)
    }
    if (this.active) this.events.left?.()
  }

  create(scope?: object): ResourceTransaction {
    if (!this.active) throw new Error('The workspace has closed.')
    return {
      owner: this,
      order: ++transactionOrder,
      scope,
      members: new Set(),
      rewrites: new Set(),
      restore: new Set()
    }
  }

  close(): void {
    this.active = false
  }

  canMove(transaction: ResourceTransaction, direction: HistoryDirection): boolean {
    return (
      this.active &&
      transaction.owner === this &&
      transaction.members.size > 0 &&
      [...transaction.members].every(resource =>
        resource.canStageTransaction(transaction, direction)
      )
    )
  }

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending ? this.pending.catch(() => undefined).then(work) : work()
    const tail = result.then(
      () => undefined,
      () => undefined
    )
    this.pending = tail
    void tail.then(() => {
      if (this.pending === tail) this.pending = null
    })
    return result
  }

  /** Undo or redo in one file. It also works there if other files of the step have newer edits. */
  moveResource(
    resource: TransactionResource,
    direction: HistoryDirection,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    return this.run(async () => {
      const reservation = resource.reserveTransaction()
      await reservation.ready
      const entries = resource.transactionEntries(direction)
      const transaction = direction === 'undo' ? entries.at(-1) : entries[0]
      if (!transaction) {
        reservation.release()
        return false
      }
      if (transaction.owner !== this) {
        reservation.release()
        return transaction.owner.moveResource(resource, direction, isCurrent)
      }
      return transaction.owner.replay(transaction, direction, isCurrent, { resource, reservation })
    })
  }

  move(
    transaction: ResourceTransaction,
    direction: HistoryDirection,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    return this.run(() => this.replay(transaction, direction, isCurrent))
  }

  private async replay(
    transaction: ResourceTransaction,
    direction: HistoryDirection,
    isCurrent: () => boolean,
    reserved?: {
      resource: TransactionResource
      reservation: ReturnType<TransactionResource['reserveTransaction']>
    }
  ): Promise<boolean> {
    const reservations = [...transaction.members].map(resource =>
      resource === reserved?.resource ? reserved.reservation : resource.reserveTransaction()
    )
    let publications: Promise<void>[] = []
    try {
      await Promise.all(reservations.map(reservation => reservation.ready))
      if (!isCurrent()) return false
      if (reserved) this.leaveOut(transaction, direction, reserved.resource)
      if (!this.canMove(transaction, direction)) return false
      const members = [...transaction.members]
      for (const resource of members) resource.stageTransaction(transaction, direction)
      transaction.onStage?.(direction)
      // Capture every publication while the complete batch is still reserved.
      publications = members.map(resource => resource.publishSource())
    } finally {
      for (const reservation of reservations) reservation.release()
    }
    const results = await Promise.allSettled(publications)
    const inverse = direction === 'undo' ? 'redo' : 'undo'
    if (isCurrent() && this.canMove(transaction, inverse)) {
      results.push(
        ...(await Promise.allSettled(
          [...transaction.restore].map(restore => Promise.resolve().then(() => restore(direction)))
        ))
      )
    }
    const failures = results
      .filter(result => result.status === 'rejected')
      .map(result => result.reason)
    if (failures.length) throw new AggregateError(failures, 'Could not publish transaction')
    return true
  }

  /** Separates the files that can't move the step together with `resource`. */
  private leaveOut(
    transaction: ResourceTransaction,
    direction: HistoryDirection,
    resource: TransactionResource
  ): void {
    if (!this.active || !resource.canStageTransaction(transaction, direction)) return
    const files = [...transaction.members].filter(
      file => !file.canStageTransaction(transaction, direction)
    )
    if (!files.length) return
    for (const file of files) file.separateTransaction(transaction)
    this.events.leftOut?.(files, direction)
  }
}

/** A chronological view over canonical histories, with no additional undo stack. */
export function resourceHistory(resources: () => readonly TransactionResource[], scope?: object) {
  const entries = (direction: HistoryDirection) =>
    [...new Set(resources().flatMap(resource => resource.transactionEntries(direction)))]
      .filter(transaction => !scope || transaction.scope === scope)
      .sort((left, right) =>
        direction === 'undo' ? right.order - left.order : left.order - right.order
      )
  const peek = (direction: HistoryDirection) => entries(direction)[0]
  const canMove = (direction: HistoryDirection) => {
    const transaction = peek(direction)
    return !!transaction?.owner.canMove(transaction, direction)
  }
  return {
    peek,
    get canUndo() {
      return canMove('undo')
    },
    get canRedo() {
      return canMove('redo')
    },
    get undoSize() {
      return entries('undo').length
    },
    get redoSize() {
      return entries('redo').length
    },
    async move(direction: HistoryDirection, isCurrent?: () => boolean) {
      const transaction = peek(direction)
      return transaction ? transaction.owner.move(transaction, direction, isCurrent) : false
    }
  }
}
