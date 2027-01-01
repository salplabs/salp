import { errorMessage } from './debuggerSession'
import { createValues } from './debuggerValues'

export type WatchResult = { value: string; type?: string; reference?: number; error?: boolean }

/** Expressions that are evaluated at every pause. */
export function createWatches(options: {
  isPausedNow(): boolean
  /** Returns what evaluates expressions in the selected frame. */
  inFrame(): (expression: string) => Promise<WatchResult>
}) {
  const values = createValues({
    watches: [] as string[],
    watchResults: {} as Record<string, WatchResult>
  })
  let latest = 0
  let running: Promise<void> = Promise.resolve()

  async function evaluateAll() {
    if (!options.isPausedNow()) return
    const request = ++latest
    const evaluate = options.inFrame()
    const watchResults: Record<string, WatchResult> = {}
    for (const expression of values.now.watches) {
      if (request !== latest) return
      try {
        watchResults[expression] = await evaluate(expression)
      } catch (error) {
        watchResults[expression] = { value: errorMessage(error), error: true }
      }
    }
    if (request === latest) values.set({ watchResults })
  }

  /** Resolves early when another refresh takes over. {@link settled} waits for that one, too. */
  const refresh = () => (running = evaluateAll())

  function replace(watches: string[]) {
    values.set({ watches })
    latest++
    void refresh()
  }

  return {
    values,
    refresh,
    /** Drops the results that are still being read. */
    cancel: () => void latest++,
    clearResults() {
      latest++
      values.set({ watchResults: {} })
    },
    async settled() {
      for (let seen; seen !== running;) await (seen = running)
    },
    add(expression: string) {
      const value = expression.trim()
      const { watches } = values.now
      if (value && !watches.includes(value)) replace([...watches, value])
    },
    remove: (expression: string) =>
      replace(values.now.watches.filter(watch => watch !== expression)),
    replace: (watches: string[]) =>
      replace(watches.filter(watch => typeof watch === 'string').slice(0, 50))
  }
}
