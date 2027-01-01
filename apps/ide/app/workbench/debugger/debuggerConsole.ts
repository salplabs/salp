import { createValues } from './debuggerValues'

export type SourceLink = { text: string; path: string; line: number; column: number }
export type ConsoleLevel = 'debug' | 'log' | 'warn' | 'error' | 'input' | 'result' | 'system'
export type ConsoleEntry = {
  id: number
  level: ConsoleLevel
  text: string
  links?: SourceLink[]
  count: number
}

/** What scripts print, what the debugger says about the session, and what the user entered. */
export function createDebuggerConsole() {
  const values = createValues({ output: [] as ConsoleEntry[], history: [] as string[] })
  let lastId = 0

  function log(level: ConsoleLevel, text: string, links?: SourceLink[]) {
    const { output } = values.now
    const last = output.at(-1)
    // Collapse repeated output (tick loops) into one row with a counter.
    if (last?.level === level && last.text === text && level !== 'input' && level !== 'result')
      values.set({ output: [...output.slice(0, -1), { ...last, count: last.count + 1 }] })
    else
      values.set({
        output: [...output.slice(-499), { id: ++lastId, level, text, links, count: 1 }]
      })
  }

  return {
    values,
    log,
    clear: () => values.set({ output: [] }),
    /** Shows what the user entered, and keeps it for the arrow keys. */
    enter(text: string) {
      const earlier = values.now.history.filter(entry => entry !== text)
      values.set({ history: [...earlier.slice(-49), text] })
      log('input', text)
    }
  }
}

export type DebuggerConsole = ReturnType<typeof createDebuggerConsole>
