import type { ConnectionSettings } from './connectionSettings'
import type { DebuggerSession } from './debuggerSession'
import { createValues } from './debuggerValues'

type BreakpointResult = {
  line: number
  boundLine?: number
  verified: boolean
  message?: string | null
}

/** The breakpoints of the project by file, and what Minecraft made of them. Lines count from 1. */
export function createBreakpoints(session: DebuggerSession, settings: ConnectionSettings) {
  const values = createValues({
    breakpoints: {} as Record<string, number[]>,
    verified: {} as Record<string, number[]>,
    breakpointMessages: {} as Record<string, Record<number, string>>
  })
  const { now } = values
  /** The last write of each file. Writes of one file run in order. */
  const writes = new Map<string, Promise<void>>()

  const linesOf = (path: string) => now.breakpoints[path] ?? []
  const activeLines = (path: string) =>
    settings.values.now.breakpointsActive ? [...linesOf(path)] : []

  async function write(path: string, epoch: number) {
    if (!session.configuredNow() || !session.isCurrent(epoch)) return
    const lines = activeLines(path)
    const result = (await session.command('setBreakpoints', { path, breakpoints: lines })) as {
      breakpoints?: BreakpointResult[]
    }
    if (!session.isCurrent(epoch) || lines.join() !== activeLines(path).join()) return
    const messages: Record<number, string> = {}
    const accepted: number[] = []
    const moved = new Map<number, number>()
    lines.forEach((line, i) => {
      const entry = result.breakpoints?.[i]
      const bound = entry?.boundLine ?? line
      if (bound !== line) moved.set(line, bound)
      if (entry?.verified) accepted.push(bound)
      else messages[bound] = entry?.message ?? 'Breakpoint is not mapped to the running script'
    })
    values.set({
      verified: { ...now.verified, [path]: accepted },
      breakpointMessages: { ...now.breakpointMessages, [path]: messages }
    })
    // Lines without code move to the next executable line, like other JS debuggers.
    if (moved.size)
      set(
        path,
        linesOf(path).map(line => moved.get(line) ?? line)
      )
  }

  async function sync(path: string) {
    const epoch = session.epoch()
    const previous = writes.get(path) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(() => write(path, epoch))
    writes.set(path, current)
    try {
      await current
    } finally {
      if (writes.get(path) === current) writes.delete(path)
    }
  }

  function set(path: string, lines: number[]) {
    const next = [...new Set(lines)].filter(line => line > 0).sort((a, b) => a - b)
    if (next.join() === linesOf(path).join()) return
    const { [path]: _, ...others } = now.breakpoints
    values.set({
      breakpoints: next.length ? { ...others, [path]: next } : others,
      verified: {
        ...now.verified,
        [path]: (now.verified[path] ?? []).filter(line => next.includes(line))
      }
    })
    const epoch = session.epoch()
    void sync(path).catch(error => session.fail(epoch, error))
  }

  return {
    values,
    set,
    toggle(path: string, line: number) {
      const lines = linesOf(path)
      set(path, lines.includes(line) ? lines.filter(l => l !== line) : [...lines, line])
    },
    clear() {
      for (const path of Object.keys(now.breakpoints)) set(path, [])
    },
    async syncAll() {
      const paths = new Set([...Object.keys(now.breakpoints), ...Object.keys(now.verified)])
      const epoch = session.epoch()
      for (const path of paths) {
        if (!session.isCurrent(epoch)) return
        await sync(path)
      }
    },
    /** Shows the breakpoints of another project. */
    restore: (breakpoints: Record<string, number[]>) => values.set({ breakpoints }),
    /** The scripts that the breakpoints were verified in are gone. */
    forgetVerified: () => values.set({ verified: {}, breakpointMessages: {} })
  }
}

export type Breakpoints = ReturnType<typeof createBreakpoints>
