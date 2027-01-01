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
  /** One of the members dropped this step from its history, so no one can move it any more. */
  isForgotten?: boolean
  /** Synchronize a projection after all members move and before observers run. */
  onStage?: (direction: HistoryDirection) => void
  readonly restore: Set<(direction: HistoryDirection) => void | Promise<void>>
}

export interface TransactionResource {
  transactionEntries(direction: HistoryDirection): readonly ResourceTransaction[]
  canStageTransaction(transaction: ResourceTransaction, direction: HistoryDirection): boolean
  stageTransaction(transaction: ResourceTransaction, direction: HistoryDirection): void
  publishSource(): Promise<void>
  /** Reserves the existing mutation queue before later edits can be admitted. */
  reserveTransaction(): { ready: Promise<void>; release(): void }
}

/** One activation serializes transactions; resource histories own every transition and cursor. */
export class ResourceTransactions {
  private active = true
  private pending: Promise<unknown> | null = null

  /** `onForgotten` runs when the members of a shared step no longer need each other. */
  constructor(private readonly onForgotten?: () => void) {}

  /** A history dropped its entry of this step. */
  forget(transaction: ResourceTransaction): void {
    transaction.isForgotten = true
    if (this.active && transaction.members.size > 1) this.onForgotten?.()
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
    const members = [...transaction.members]
    const reservations = members.map(resource =>
      resource === reserved?.resource ? reserved.reservation : resource.reserveTransaction()
    )
    let publications: Promise<void>[] = []
    try {
      await Promise.all(reservations.map(reservation => reservation.ready))
      if (!isCurrent() || !this.canMove(transaction, direction)) return false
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
}

/** A chronological view over canonical histories, with no additional undo stack. */
export function resourceHistory(resources: () => readonly TransactionResource[], scope?: object) {
  const entries = (direction: HistoryDirection) => {
    // Files whose next steps can't be moved any more, which also blocks their steps behind those.
    const blocked = new Set<TransactionResource>()
    // The steps of the files that had to be asked, because one step can block many others.
    let steps: Map<TransactionResource, Set<ResourceTransaction>> | undefined
    const canReach = (transaction: ResourceTransaction) => {
      const { isForgotten, members } = transaction
      if (!isForgotten && !(blocked.size && [...members].some(member => blocked.has(member))))
        return true
      for (const member of members) {
        let own = steps?.get(member)
        if (!own) {
          own = new Set(member.transactionEntries(direction))
          steps ??= new Map()
          steps.set(member, own)
        }
        if (own.has(transaction)) blocked.add(member)
      }
      return false
    }
    return [...new Set(resources().flatMap(resource => resource.transactionEntries(direction)))]
      .sort((left, right) =>
        direction === 'undo' ? right.order - left.order : left.order - right.order
      )
      .filter(transaction => canReach(transaction) && (!scope || transaction.scope === scope))
  }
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
