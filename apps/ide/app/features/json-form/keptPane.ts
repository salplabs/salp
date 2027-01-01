import type { JsonPane, JsonPaneOptions } from './jsonPane'

/** Forms of hidden tabs that stay. Each has the structure of its file and one screen of rows. */
const MOST_KEPT = 4
const kept: KeptPane[] = []

/** What the session of a tab has for its form. */
export interface JsonFormSession {
  readonly kept: KeptPane
  /** Every file of the project. */
  readonly listFiles?: () => Promise<string[]> | string[]
}

/** The form of a tab while nobody looks at it, so that it is there at once when they come back. */
export class KeptPane {
  private pane: JsonPane | null = null
  private isDisposed = false

  /** The form that was put here, which belongs to the caller now, unless it's one of another file. */
  take(options: JsonPaneOptions): JsonPane | null {
    const { pane } = this
    this.forget()
    if (!pane?.resume(options)) {
      pane?.dispose()
      return null
    }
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
    const { pane } = this
    this.forget()
    pane?.dispose()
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
