import type { AgentTurnRequest } from './protocol'

/** How long a provider waits for the next message before its process is closed. */
const IDLE_MS = 10 * 60_000
/** Each one is a process of its own, with a few hundred megabytes. */
const MAX_IDLE = 3

type Idle<T> = { key: string; sessionId: string | null; session: T; timer: NodeJS.Timeout }

/**
 * Provider processes between two messages of a conversation. Starting one loads the user's plugins
 * and connects their MCP servers, which takes longer than a short answer.
 */
export function createWarmSessions<T extends { close: () => void }>() {
  const idle = new Set<Idle<T>>()
  let starting = new Map<string, Promise<void>>()
  const nameOf = (key: string, sessionId: string | null) => `${sessionId ?? ''} ${key}`
  function remove(entry: Idle<T>): T {
    idle.delete(entry)
    clearTimeout(entry.timer)
    return entry.session
  }
  function drop(sessionId: string | null) {
    if (!sessionId) return
    for (const entry of [...idle]) if (entry.sessionId === sessionId) remove(entry).close()
  }
  function keep(key: string, sessionId: string | null, session: T) {
    drop(sessionId)
    const entry: Idle<T> = {
      key,
      sessionId,
      session,
      timer: setTimeout(() => remove(entry).close(), IDLE_MS)
    }
    entry.timer.unref()
    idle.add(entry)
    for (const oldest of idle) {
      if (idle.size <= MAX_IDLE) break
      remove(oldest).close()
    }
  }
  return {
    /** A turn may return or drop sessions only until the next login change. */
    captureLifetime() {
      const current = starting
      return () => current === starting
    },
    /** Start a process for a message that is still being written. */
    prepare(key: string, sessionId: string | null, start: () => Promise<T | null>): Promise<void> {
      const name = nameOf(key, sessionId)
      const pending = starting.get(name)
      if (pending) return pending
      if ([...idle].some(entry => entry.key === key && entry.sessionId === sessionId))
        return Promise.resolve()
      const pendingStarts = starting
      const job = start()
        .then(session => {
          if (!session) return
          if (pendingStarts === starting) keep(key, sessionId, session)
          else session.close()
        })
        .finally(() => pendingStarts.delete(name))
      starting.set(name, job)
      return job
    },
    /** The process that has this conversation, if it was started with the same settings. */
    async take(key: string, sessionId: string | null): Promise<T | null> {
      // One that is starting is ready before a second one would be.
      const pendingStarts = starting
      await pendingStarts.get(nameOf(key, sessionId))?.catch(() => {})
      if (pendingStarts !== starting) return null
      let found: T | null = null
      for (const entry of [...idle]) {
        if (!found && entry.key === key && entry.sessionId === sessionId) found = remove(entry)
        // The conversation goes on elsewhere, so what this process knows of it gets old.
        else if (sessionId && entry.sessionId === sessionId) remove(entry).close()
      }
      return found
    },
    /** What waits for this conversation is out of date. */
    drop,
    keep,
    closeAll() {
      starting = new Map()
      for (const entry of [...idle]) remove(entry).close()
    }
  }
}

/** Settings a provider process keeps from its start; a change needs a new one. */
export const sessionKey = (
  request: AgentTurnRequest,
  tools: readonly { name: string }[],
  own: readonly unknown[] = []
) => JSON.stringify([request.cwd, request.webSearch, tools.map(tool => tool.name), ...own])
