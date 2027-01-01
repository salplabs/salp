import { createEffect } from '@solidjs/signals'
import {
  browserStorage,
  readStored,
  writeStored,
  type PersistentStorage
} from '~/shared/persistentStorage'
import type { ScriptDebugger } from './scriptDebugger'

const SETTINGS_KEY = 'salp-script-debugger-connection'
const breakpointsKey = (root: string) => `salp-script-debugger-breakpoints:${root}`

/**
 * Restores connection preferences and watches. Passcodes are never stored, nor that Minecraft runs
 * on another device: opening Performance would let the network connect without anyone asking.
 */
export function persistDebuggerSettings(
  session: ScriptDebugger,
  storage: PersistentStorage | null = browserStorage()
) {
  const value = readStored(storage, SETTINGS_KEY)
  if (value) {
    try {
      const saved = JSON.parse(value)
      const patch: Parameters<typeof session.configureSettings>[0] = {}
      if (saved.mode === 'listen' || saved.mode === 'attach') patch.mode = saved.mode
      if (typeof saved.host === 'string') patch.host = saved.host
      if (typeof saved.connectHost === 'string') patch.connectHost = saved.connectHost
      if (Number.isInteger(saved.port) && saved.port > 0 && saved.port <= 65535)
        patch.port = saved.port
      for (const key of ['buildFirst', 'pauseOnExceptions'] as const) {
        if (typeof saved[key] === 'boolean') patch[key] = saved[key]
      }
      session.configureSettings(patch)
      if (Array.isArray(saved.watches)) {
        session.setWatches(
          saved.watches.filter((watch: unknown) => typeof watch === 'string').slice(0, 50)
        )
      }
    } catch {
      /* Invalid stored settings use defaults. */
    }
  }
  createEffect(
    () => ({
      mode: session.mode(),
      host: session.host(),
      port: Number(session.port()),
      buildFirst: session.buildFirst(),
      connectHost: session.connectHost(),
      pauseOnExceptions: session.pauseOnExceptions(),
      watches: session.watches()
    }),
    value => writeStored(storage, SETTINGS_KEY, JSON.stringify(value))
  )
}
export function readBreakpoints(
  storage: PersistentStorage | null,
  root: string
): Record<string, number[]> {
  try {
    const parsed = JSON.parse(readStored(storage, breakpointsKey(root)) ?? '{}') as Record<
      string,
      unknown
    >
    return Object.fromEntries(
      Object.entries(parsed)
        .map(
          ([path, lines]) =>
            [
              path,
              Array.isArray(lines) ? lines.filter(line => Number.isInteger(line) && line > 0) : []
            ] as const
        )
        .filter(([, lines]) => lines.length)
    )
  } catch {
    return {}
  }
}

export function writeBreakpoints(
  storage: PersistentStorage | null,
  root: string,
  breakpoints: Record<string, number[]>
) {
  writeStored(storage, breakpointsKey(root), JSON.stringify(breakpoints))
}
