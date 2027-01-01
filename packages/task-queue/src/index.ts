export { mapConcurrent } from './mapConcurrent'
export { CoalescingTask } from './coalescingTask'
export { untilAborted } from './untilAborted'
export { createLatestValueQueue, type LatestValueQueue } from './latestValueQueue'
export {
  IllegalPhaseTransition,
  assertPhase,
  phaseAllows,
  createGenerationGate,
  initialOwnership,
  beginOwnershipClose,
  finishOwnershipClose,
  ownershipAcceptsWork,
  type GenerationGate,
  type OwnershipState
} from './phase'

/** Serialize operations without retaining settled work or poisoning later calls. */
export class SerialQueue {
  private tail: Promise<unknown> | null = null

  constructor(private readonly options: { defer?: boolean } = {}) {}

  get pending(): Promise<unknown> | null {
    return this.tail
  }

  enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const previous = this.tail
    let result: Promise<T>
    if (previous || this.options.defer) {
      result = (previous ?? Promise.resolve()).then(operation, operation)
      this.tail = result
    } else {
      // Publish the tail before running user code, which can enqueue again.
      let resolve!: (value: T | PromiseLike<T>) => void
      let reject!: (cause: unknown) => void
      result = new Promise<T>((accept, fail) => {
        resolve = accept
        reject = fail
      })
      this.tail = result
      try {
        resolve(operation())
      } catch (cause) {
        reject(cause)
      }
    }
    const release = () => {
      if (this.tail === result) this.tail = null
    }
    void result.then(release, release)
    return result
  }

  async flush(): Promise<void> {
    while (this.tail) await this.tail
  }
}
