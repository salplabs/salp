import { LSP_TRANSPORT_TIMEOUT_MS } from './lspPump'

/**
 * Tells when the language worker has owed an answer for too long, and when the next one arrives.
 * It computes on one thread, so any answer shows that it is free again. The timer runs on past
 * finished work, so a key costs a clock read.
 */
export class BusyWatch {
  /** Whoever waits for an answer. */
  readonly #waiting = new Set<object>()
  #since = 0
  #timer: ReturnType<typeof setTimeout> | undefined
  #isBusy = false

  constructor(private readonly onBusy: (isBusy: boolean) => void = () => {}) {}

  asked(who: object): void {
    if (!this.#waiting.size) this.#since = performance.now()
    this.#waiting.add(who)
    if (!this.#isBusy) this.#timer ??= setTimeout(this.#check, LSP_TRANSPORT_TIMEOUT_MS)
  }

  answered(who: object, isWaiting = false): void {
    if (!isWaiting) this.#waiting.delete(who)
    this.#since = performance.now()
    if (!this.#isBusy) return
    this.#isBusy = false
    this.onBusy(false)
    this.#check()
  }

  stop(): void {
    clearTimeout(this.#timer)
    this.#waiting.clear()
  }

  readonly #check = (): void => {
    this.#timer = undefined
    if (!this.#waiting.size) return
    const left = this.#since + LSP_TRANSPORT_TIMEOUT_MS - performance.now()
    if (left > 0) this.#timer = setTimeout(this.#check, left)
    else this.onBusy((this.#isBusy = true))
  }
}
