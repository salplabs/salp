import { createMemo, onCleanup } from '@solidjs/signals'

import type { SidebarHost } from '~/shared/sidebarHost'
import {
  SIDEBAR_METHODS,
  type SidebarHostSnapshot,
  type SidebarServices
} from '../sidebar/contracts'

/** Project data is copied; service calls retain the admitted controller and its guards. */
export function useWorkbenchSidebar(host: SidebarHost) {
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const services = Object.fromEntries(
    SIDEBAR_METHODS.map(key => [
      key,
      (...args: unknown[]) => {
        if (disposed) return
        const method = host[key]
        if (typeof method !== 'function')
          throw new Error(`Sidebar operation ${key} is not available`)
        return Reflect.apply(method, host, args)
      }
    ])
  ) as SidebarServices
  services.getGit = () => (disposed ? null : host.git)
  const snapshot = createMemo<SidebarHostSnapshot>(() => ({
    projectName: host.projectName,
    projectKey: host.projectKey,
    focusRequest: host.focusRequest ? { ...host.focusRequest } : null,
    hasProject: host.fs !== null
  }))
  return { snapshot, services }
}
