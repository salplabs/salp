export type PermissionBroker = {
  wait: (id: string, signal?: AbortSignal) => Promise<boolean>
  decide: (id: string, allow: boolean) => boolean
}

/** Holds Claude Code tool approvals until the sidebar answers, or denies them on abort. */
export function createPermissionBroker(timeoutMs = 120_000): PermissionBroker {
  const waiters = new Map<string, (allow: boolean) => void>()
  return {
    wait(id, signal) {
      return new Promise(resolve => {
        let settled = false
        const finish = (allow: boolean) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          waiters.delete(id)
          resolve(allow)
        }
        const onAbort = () => finish(false)
        const timer = setTimeout(() => finish(false), timeoutMs)
        waiters.set(id, finish)
        if (signal?.aborted) finish(false)
        else signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
    decide(id, allow) {
      const finish = waiters.get(id)
      if (!finish) return false
      finish(allow)
      return true
    }
  }
}
