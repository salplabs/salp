import { onCleanup } from '@solidjs/signals'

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
  const state: SidebarHostSnapshot = {
    get projectName() {
      return host.projectName
    },
    get projectKey() {
      return host.projectKey
    },
    get focusRequest() {
      return host.focusRequest ?? null
    },
    get hasProject() {
      return host.fs !== null
    }
  }
  return { state, services }
}
