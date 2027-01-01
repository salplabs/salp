/** What reads the whole file waits until typing pauses, which is longer than between two keys. */
const TYPING_PAUSE_MS = 200

export type TypingPause = ReturnType<typeof createTypingPause>

/** Tells the project about edits and parses them once typing pauses. */
export function createTypingPause(work: { publishOverlay(): Promise<void>; parse(): void }) {
  let timer: ReturnType<typeof setTimeout> | null = null
  let running = 0
  let isOverlayOutdated = false
  /** Settles once no edit waits any more. */
  let waiting: ReturnType<typeof Promise.withResolvers<void>> | null = null

  function wait(): void {
    waiting ??= Promise.withResolvers<void>()
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(run, TYPING_PAUSE_MS)
  }

  async function run(): Promise<void> {
    timer = null
    running++
    try {
      if (isOverlayOutdated) {
        isOverlayOutdated = false
        // A failure stays visible as the error of the resource, and the file stays unsaved.
        await work.publishOverlay().catch(() => undefined)
      }
      if (timer === null) work.parse()
    } finally {
      running--
      // A newer edit can start another timer while an earlier overlay is still in flight.
      if (!running && timer === null) finish()
    }
  }

  function finish(): void {
    waiting?.resolve()
    waiting = null
  }

  return {
    /** An editor changed the text. */
    edited() {
      isOverlayOutdated = true
      wait()
    },
    /** The text changed, and whoever did that tells the project. It is only parsed here. */
    parseLater: wait,
    get waiting(): Promise<void> | undefined {
      return waiting?.promise
    },
    /** Does now what would happen after the pause. */
    async flush(): Promise<void> {
      while (waiting) {
        if (timer !== null) {
          clearTimeout(timer)
          await run()
        } else await waiting.promise
      }
    },
    dispose() {
      if (timer !== null) clearTimeout(timer)
      timer = null
      finish()
    }
  }
}
