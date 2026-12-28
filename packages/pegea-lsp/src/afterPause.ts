import type { Update } from '@salpland/pegea'
import type { Call } from './connection'
import type { OpenDocument } from './documents'

/**
 * Asks the server something about a file when it opens, and again when the user stops typing.
 * Only the last answer counts.
 */
export class AfterPause {
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly calls = new Set<Call<any>>()
  private readonly unsubscribe: () => void
  private isDisposed = false

  constructor(
    private readonly file: OpenDocument,
    private readonly delay: number,
    private readonly ask: () => void
  ) {
    this.unsubscribe = file.document.subscribe(this.updated)
    this.schedule(0)
  }

  /** The answer to a request, or undefined if it failed or came too late to be of use. */
  async latest<T>(call: Call<any> & { orUndefined(): Promise<T> }): Promise<T | undefined> {
    this.calls.add(call)
    const { version } = this.file.document
    const answer = await call.orUndefined()
    this.calls.delete(call)
    return this.isDisposed || this.file.document.version !== version ? undefined : answer
  }

  schedule(delay: number): void {
    for (const call of this.calls) call.cancel()
    clearTimeout(this.timer)
    this.timer = setTimeout(this.ask, delay)
  }

  dispose(): void {
    this.isDisposed = true
    clearTimeout(this.timer)
    for (const call of this.calls) call.cancel()
    this.unsubscribe()
  }

  private readonly updated = ({ changes }: Update): void => {
    if (changes.length) this.schedule(this.delay)
  }
}
