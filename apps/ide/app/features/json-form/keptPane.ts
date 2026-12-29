import type { JsonPane } from './jsonPane'

/** Forms of hidden tabs that stay. Each has the structure of its file and one screen of rows. */
const MOST_KEPT = 4
const kept: KeptPane[] = []

/** The form of a tab while nobody looks at it, so that it is there at once when they come back. */
export class KeptPane {
  private pane: JsonPane | null = null
  private isDisposed = false

  /** The form that was put here, which belongs to the caller now. */
  take(): JsonPane | null {
    const { pane } = this
    this.forget()
    return pane
  }

  put(pane: JsonPane): void {
    if (this.isDisposed || this.pane) {
      pane.dispose()
      return
    }
    pane.pause()
    this.pane = pane
    kept.push(this)
    if (kept.length > MOST_KEPT) kept[0]!.drop()
  }

  private drop(): void {
    this.take()?.dispose()
  }

  private forget(): void {
    this.pane = null
    const at = kept.indexOf(this)
    if (at >= 0) kept.splice(at, 1)
  }

  /** The tab is closed. */
  dispose(): void {
    this.isDisposed = true
    this.drop()
  }
}
